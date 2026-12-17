import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { z } from "zod";

import {
  createOtakuAiTools,
  createOtakuToolExecutors,
} from "@/application/ai/createOtakuAiTools.ts";
import { createOtakuVoiceToolKit } from "@/application/ai/otakuVoiceToolKit.ts";
import { AuthApplicationService } from "@/application/auth/authUseCases.ts";
import { CheckReadinessUseCase } from "@/application/health/checkReadiness.ts";
import { MarketDiscoveryApplicationService } from "@/application/market/marketUseCases.ts";
import { PortfolioApplicationService } from "@/application/portfolio/portfolioUseCases.ts";
import { ReferralApplicationService } from "@/application/referral/referralUseCases.ts";
import {
  isTriggerAuthRequiredError,
  TriggerOrderApplicationService,
} from "@/application/trigger/triggerUseCases.ts";
import { parseEnvironment } from "@/config/environment.ts";
import type { TokenIntelligenceGateway } from "@/domain/ai/ports.ts";
import {
  assistantTxProposalSchema,
  type AssistantTxProposal,
  type CardLoadingContract,
  type OtakuCardContract,
} from "@/domain/ai/schemas.ts";
import { EncryptedTriggerSessionStore } from "@/infrastructure/jupiter/jupiterTriggerSessionStore.ts";
import { HttpJupiterTriggerV2Gateway } from "@/infrastructure/jupiter/jupiterTriggerV2Client.ts";
import { StructuredJsonLogger } from "@/infrastructure/logging/structuredLogger.ts";
import { CoinGeckoAndJupiterMarketClient } from "@/infrastructure/market/coingeckoAndJupiterMarketClient.ts";
import { InMemoryAiMemoryRepository } from "@/infrastructure/memory/inMemoryAiStores.ts";
import {
  InMemoryAccessTokenRevocationStore,
  InMemoryChallengeNonceStore,
  InMemoryWalletAndReferralStore,
} from "@/infrastructure/memory/inMemoryAuthAndReferralRepositories.ts";
import {
  InMemoryIdempotencyStore,
  InMemoryKeyValueCache,
  InMemoryRateLimiter,
  ManualClock,
} from "@/infrastructure/memory/inMemoryStores.ts";
import { HeliusDasAndWebhookClient } from "@/infrastructure/solana/heliusDasAndWebhookClient.ts";
import { HttpSolanaRpcUpstream } from "@/infrastructure/solana/httpSolanaRpcUpstream.ts";
import { OnChainSnsDomainResolver } from "@/infrastructure/solana/snsDomainResolver.ts";
import { encodeBase58 } from "@/security/base58.ts";
import { WebCryptoEd25519Verifier } from "@/security/ed25519Verifier.ts";
import { JwtAccessService } from "@/security/jwtService.ts";
import { CryptoTokenMaterialGenerator } from "@/security/tokenGenerator.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok } from "@/shared/result.ts";
import { createApiServer } from "@/transport/http/createApiServer.ts";

const SOL_MINT = "So11111111111111111111111111111111111111112";

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const VALID_TX_BASE64 = Buffer.from(new Uint8Array(96).fill(9)).toString("base64");

const VALID_SIG_BASE58 = encodeBase58(new Uint8Array(64).fill(3));

function createSignedKeypair() {
  const kp = generateKeyPairSync("ed25519");
  const jwk = kp.publicKey.export({ format: "jwk" });
  const rawPub = Buffer.from(jwk.x ?? "", "base64url");

  return {
    publicKey: encodeBase58(new Uint8Array(rawPub)),
    signMessage(message: string): string {
      const sig = sign(null, Buffer.from(message, "utf8"), kp.privateKey);

      return encodeBase58(new Uint8Array(sig));
    },
  };
}

function makeFakePubkey(seed: number): string {
  const bytes = new Uint8Array(32);

  bytes[0] = (seed & 0x7f) + 1;
  bytes[31] = (seed >> 7) + 4;

  return encodeBase58(bytes);
}

const VAULT_PUBKEY = makeFakePubkey(77);

const authChallengeEnvelopeSchema = z.object({
  challenge: z.object({
    nonce: z.string(),
    message: z.string(),
  }),
});

const registerEnvelopeSchema = z.object({ accessToken: z.string() });

const sessionEnvelopeSchema = z.object({
  success: z.boolean(),
  data: z.object({
    connected: z.boolean(),
    vaultPubkey: z.string().nullable(),
  }),
});

const triggerChallengeEnvelopeSchema = z.object({
  success: z.boolean(),
  data: z.object({
    type: z.literal("message"),
    challenge: z.string(),
  }),
});

const triggerPrepareEnvelopeSchema = z.object({
  success: z.boolean(),
  data: z.object({
    depositRequestId: z.string(),
    transactionBase64: z.string(),
    receiverAddress: z.string(),
  }),
  proposal: assistantTxProposalSchema,
});

const triggerConfirmEnvelopeSchema = z.object({
  success: z.boolean(),
  data: z.object({
    id: z.string(),
    txSignature: z.string(),
  }),
});

const triggerOrdersEnvelopeSchema = z.object({
  success: z.boolean(),
  data: z.object({
    orders: z.array(z.object({ id: z.string() })),
  }),
});

const triggerCancelPrepareEnvelopeSchema = z.object({
  success: z.boolean(),
  data: z.object({
    orderId: z.string(),
    cancelRequestId: z.string(),
    transactionBase64: z.string(),
  }),
  proposal: assistantTxProposalSchema,
});

const triggerCancelConfirmEnvelopeSchema = z.object({
  success: z.boolean(),
  data: z.object({
    id: z.string(),
    txSignature: z.string(),
  }),
});

function createMockTriggerUpstream() {
  let currentAccessToken = "trig_jwt_access_v1_000000001";
  let currentRefreshToken = "trig_jwt_refresh_v1_000000001";
  let craftCalls = 0;
  let lastCraftBody = "";
  let lastCreatePriceBody = "";
  let refreshCount = 0;
  let vaultRegistered = false;

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;

      if (req.method === "POST" && path === "/trigger/v2/auth/challenge") {
        return Response.json({
          type: "message",
          challenge: "Sign in to Jupiter Trigger V2: nonce=trig_nonce_001",
        });
      }

      if (req.method === "POST" && path === "/trigger/v2/auth/verify") {
        return Response.json({
          authMode: "access_refresh",
          accessToken: currentAccessToken,
          refreshToken: currentRefreshToken,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          tokenType: "Bearer",
        });
      }

      if (req.method === "POST" && path === "/trigger/v2/auth/refresh") {
        refreshCount += 1;
        currentAccessToken = `trig_jwt_access_v2_${refreshCount}`;
        currentRefreshToken = `trig_jwt_refresh_v2_${refreshCount}`;

        return Response.json({
          authMode: "access_refresh",
          accessToken: currentAccessToken,
          refreshToken: currentRefreshToken,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          tokenType: "Bearer",
        });
      }

      const authHeader = req.headers.get("authorization") ?? "";

      if (authHeader !== `Bearer ${currentAccessToken}`) {
        return Response.json({ error: "Invalid trigger bearer token" }, { status: 401 });
      }

      if (req.method === "GET" && path === "/trigger/v2/vault") {
        if (!vaultRegistered) {
          return Response.json({ error: "Vault not registered" }, { status: 404 });
        }

        return Response.json({
          userPubkey: makeFakePubkey(9),
          vaultPubkey: VAULT_PUBKEY,
          privyVaultId: "privy_vault_123",
        });
      }

      if (req.method === "GET" && path === "/trigger/v2/vault/register") {
        vaultRegistered = true;

        return Response.json({
          userPubkey: makeFakePubkey(9),
          vaultPubkey: VAULT_PUBKEY,
          privyVaultId: "privy_vault_123",
        });
      }

      if (req.method === "POST" && path === "/trigger/v2/deposit/craft") {
        craftCalls += 1;
        lastCraftBody = await req.text();

        return Response.json({
          transaction: VALID_TX_BASE64,
          requestId: `req_dep_${craftCalls}`,
          receiverAddress: VAULT_PUBKEY,
          mint: USDC_MINT,
          amount: "25000000",
          tokenDecimals: 6,
        });
      }

      if (req.method === "POST" && path === "/trigger/v2/orders/price") {
        lastCreatePriceBody = await req.text();

        return Response.json({
          id: "order_price_001",
          txSignature: VALID_SIG_BASE58,
          depositConfirmed: true,
        });
      }

      if (req.method === "GET" && path === "/trigger/v2/orders/history") {
        return Response.json({
          orders: [
            {
              id: "order_price_001",
              orderType: "single",
              orderState: "active",
              inputMint: USDC_MINT,
              initialInputAmount: "25000000",
              remainingInputAmount: "25000000",
              outputMint: SOL_MINT,
              triggerMint: SOL_MINT,
              triggerCondition: "below",
              triggerPriceUsd: 120,
              slippageBps: 50,
              expiresAt: Date.now() + 86_400_000,
              createdAt: Date.now(),
              fillPercent: 0,
              trailingBps: null,
            },
          ],
        });
      }

      if (req.method === "POST" && path === "/trigger/v2/orders/price/cancel/order_price_001") {
        return Response.json({
          id: "order_price_001",
          transaction: VALID_TX_BASE64,
          requestId: "req_cancel_price_001",
        });
      }

      if (req.method === "POST" && path === "/trigger/v2/orders/price/confirm-cancel/order_price_001") {
        return Response.json({
          id: "order_price_001",
          txSignature: VALID_SIG_BASE58,
        });
      }

      if (req.method === "POST" && path === "/trigger/v2/orders/dca") {
        return Response.json({
          id: "order_dca_001",
          txSignature: VALID_SIG_BASE58,
        });
      }

      if (req.method === "GET" && path === "/trigger/v2/orders/history/dca") {
        return Response.json({
          orders: [
            {
              id: "order_dca_001",
              inputMint: USDC_MINT,
              outputMint: SOL_MINT,
              inputAmountInitial: "100000000",
              inputAmountRemaining: "80000000",
              amountPerRound: "20000000",
              numberOfRounds: 5,
              intervalSeconds: 86_400,
              roundsFilled: 1,
              orderType: "time_based",
              state: "active",
              displayState: "Active",
              fillPercent: 0.2,
              nextFillAt: new Date(Date.now() + 86_400_000).toISOString(),
              createdAt: Date.now(),
            },
          ],
        });
      }

      if (req.method === "POST" && path === "/trigger/v2/orders/dca/cancel/order_dca_001") {
        return Response.json({
          id: "order_dca_001",
          transaction: VALID_TX_BASE64,
          requestId: "req_cancel_dca_001",
          roundsRemaining: 4,
          refundAmount: "80000000",
        });
      }

      if (req.method === "POST" && path === "/trigger/v2/orders/dca/confirm-cancel/order_dca_001") {
        return Response.json({
          id: "order_dca_001",
          txSignature: VALID_SIG_BASE58,
        });
      }

      return Response.json({ error: `Unexpected route ${req.method} ${path}` }, { status: 404 });
    },
  });

  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    getCraftCalls: () => craftCalls,
    getLastCraftBody: () => lastCraftBody,
    getLastCreatePriceBody: () => lastCreatePriceBody,
    getRefreshCount: () => refreshCount,
    stop: () => server.stop(true),
  };
}

describe("Jupiter Trigger V2 Limit Orders & DCA", () => {
  test("EncryptedTriggerSessionStore encrypts tokens at rest and enforces single-use wallet-scoped drafts", async () => {
    const clock = new ManualClock();
    const cache = new InMemoryKeyValueCache(clock);

    const store = new EncryptedTriggerSessionStore(
      cache,
      "test-secret-material-with-at-least-thirty-two-bytes-length",
    );

    const pub = makeFakePubkey(11);

    await store.writeSession("w_trig_1", {
      accessToken: "super_secret_access_jwt_123456",
      refreshToken: "super_secret_refresh_jwt_654321",
      expiresAtMs: Date.now() + 600_000,
      vaultPubkey: VAULT_PUBKEY,
      publicKey: pub,
    });

    // Raw Redis value must not leak plaintext tokens
    const rawCiphertext = await cache.readString("trigger:v2:session:w_trig_1");

    expect(rawCiphertext.present).toBe(true);

    if (rawCiphertext.present) {
      expect(rawCiphertext.value).not.toContain("super_secret_access_jwt_123456");
      expect(rawCiphertext.value).not.toContain("super_secret_refresh_jwt_654321");
      expect(rawCiphertext.value).toContain("\"v\":1");
    }

    const loaded = await store.readSession("w_trig_1");

    expect(loaded.present).toBe(true);

    if (loaded.present) {
      expect(loaded.value.accessToken).toBe("super_secret_access_jwt_123456");
      expect(loaded.value.refreshToken).toBe("super_secret_refresh_jwt_654321");
      expect(loaded.value.vaultPubkey).toBe(VAULT_PUBKEY);
    }

    // Tampered ciphertext returns none() cleanly
    await cache.writeString({
      key: "trigger:v2:session:w_trig_corrupt",
      value: "{bad json",
      ttlSeconds: 60,
    });
    expect((await store.readSession("w_trig_corrupt")).present).toBe(false);

    // Single-use wallet-scoped drafts
    await store.savePendingOrderDraft({
      walletId: "w_trig_1",
      requestId: "req_1",
      draftJson: "{\"ok\":true}",
      ttlSeconds: 60,
    });

    const wrongWallet = await store.consumePendingOrderDraft("w_other", "req_1");

    expect(wrongWallet.present).toBe(false);

    const firstConsume = await store.consumePendingOrderDraft("w_trig_1", "req_1");

    expect(firstConsume.present).toBe(true);

    const replayConsume = await store.consumePendingOrderDraft("w_trig_1", "req_1");

    expect(replayConsume.present).toBe(false);
  });

  test("TriggerOrderApplicationService handles auth, refresh, price/DCA prepare+confirm+list+cancel and HTTP routes", async () => {
    const upstream = createMockTriggerUpstream();

    try {
      const clock = new ManualClock();
      const logger = new StructuredJsonLogger(() => {});
      const cache = new InMemoryKeyValueCache(clock);
      const rateLimiter = new InMemoryRateLimiter(clock);
      const idempotencyStore = new InMemoryIdempotencyStore(clock);

      const sessionStore = new EncryptedTriggerSessionStore(
        cache,
        "trigger-test-encryption-secret-min-32-bytes-seed",
      );

      const envResult = parseEnvironment({
        DATABASE_URL: "postgres://postgres:postgres@127.0.0.1:5432/otaku_test",
        REDIS_CACHE_URL: "redis://127.0.0.1:6379",
        REDIS_QUEUE_URL: "redis://127.0.0.1:6379",
        JUPITER_API_BASE_URL: upstream.baseUrl,
        JUPITER_API_KEY: "jup_test_key",
        JWT_ACCESS_SECRET: "test_jwt_access_secret_min_32_bytes_seed",
        RPC_TOKEN_SECRET: "test_rpc_token_secret_min_32_bytes_seed",
        SOLANA_WEBHOOK_SECRET: "test_solana_webhook_secret_32_bytes",
      });

      expect(envResult.ok).toBe(true);

      if (!envResult.ok) {
        return;
      }

      const gateway = new HttpJupiterTriggerV2Gateway(envResult.value.jupiter, logger);

      const triggerService = new TriggerOrderApplicationService({
        gateway,
        sessionStore,
        clock,
      });

      // Full HTTP API wiring
      const walletStore = new InMemoryWalletAndReferralStore();
      const revocationStore = new InMemoryAccessTokenRevocationStore(clock);

      const accessTokenService = new JwtAccessService(
        {
          secret: envResult.value.jwtAccessSecret,
          issuer: envResult.value.jwtIssuer,
          audience: envResult.value.jwtAudience,
          ttlSeconds: 900,
        },
        clock,
      );

      const authService = new AuthApplicationService({
        policy: {
          siwsDomain: envResult.value.siwsDomain,
          publicBaseUrl: envResult.value.publicBaseUrl,
          challengeTtlSeconds: 300,
          refreshTokenTtlSeconds: 2_592_000,
        },
        clock,
        nonceStore: new InMemoryChallengeNonceStore(clock),
        revocationStore,
        walletRepository: walletStore,
        signatureVerifier: new WebCryptoEd25519Verifier(),
        accessTokenService,
        tokenMaterial: new CryptoTokenMaterialGenerator(),
        auditSink: { onAuthFailure() {}, onRefreshTokenReuseDetected() {} },
      });

      const referralService = new ReferralApplicationService({
        referralRepository: walletStore,
        cache,
      });

      const rpcUpstream = new HttpSolanaRpcUpstream(envResult.value.solanaRpc, logger);

      const heliusClient = new HeliusDasAndWebhookClient(
        envResult.value.solanaRpc,
        envResult.value.heliusWebhook,
        logger,
      );

      const marketClient = new CoinGeckoAndJupiterMarketClient(
        envResult.value.coingecko,
        envResult.value.jupiter,
        logger,
      );

      const portfolioService = new PortfolioApplicationService({
        holdingsGateway: heliusClient,
        priceGateway: marketClient,
        nftCollectionGateway: marketClient,
        historyGateway: heliusClient,
        domainResolver: new OnChainSnsDomainResolver(rpcUpstream, logger),
        snapshotRepository: walletStore,
        webhookRegistry: walletStore,
        cache,
        clock,
        logger,
        profileRepository: walletStore,
      });

      const tokenIntelligence: TokenIntelligenceGateway = {
        async fetchTokenDetails() {
          return err(AppError.notFound("offline stub"));
        },
        async searchTokens() {
          return ok([]);
        },
        async checkTokenSafety(mint) {
          return ok({
            mint,
            audit: "pass",
            mintAuthorityRevoked: true,
            freezeAuthorityRevoked: true,
            top10HoldersPct: 12,
            warnings: [],
          });
        },
      };

      const marketService = new MarketDiscoveryApplicationService({
        gateway: marketClient,
        cache,
        logger,
      });

      const server = createApiServer({
        config: envResult.value,
        logger,
        checkReadiness: new CheckReadinessUseCase([]),
        phase1: {
          authService,
          referralService,
          accessTokenService,
          revocationStore,
          rateLimiter,
          idempotencyStore,
        },
        trading: {
          portfolioService,
          marketService,
          triggerService,
        },
      });

      const base = `http://127.0.0.1:${server.port}`;

      try {
        // 1. Auth guard (401 without JWT)
        const unauthRes = await fetch(`${base}/api/v1/trigger/session`);

        expect(unauthRes.status).toBe(401);

        // Register wallet user
        const kp = createSignedKeypair();

        const challengeRes = await fetch(`${base}/api/v1/auth/challenge`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ publicKey: kp.publicKey }),
        });

        const parsedChallenge = authChallengeEnvelopeSchema.parse(await challengeRes.json());

        const regRes = await fetch(`${base}/api/v1/wallet/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            publicKey: kp.publicKey,
            nonce: parsedChallenge.challenge.nonce,
            signature: kp.signMessage(parsedChallenge.challenge.message),
          }),
        });

        const { accessToken } = registerEnvelopeSchema.parse(await regRes.json());

        const authHeaders = {
          "content-type": "application/json",
          authorization: `Bearer ${accessToken}`,
        };

        // 2. Validation check before session: TP <= SL rejected
        const badTpSl = await triggerService.prepareCreateLimitOrder({
          walletId: "w_validation",
          publicKey: kp.publicKey,
          orderKind: "oco",
          inputMint: SOL_MINT,
          outputMint: USDC_MINT,
          inputAmountBaseUnits: "1000000000",
          triggerMint: SOL_MINT,
          tpPriceUsd: 100,
          slPriceUsd: 150,
        });

        expect(badTpSl.ok).toBe(false);

        // 3. Path traversal / bad orderId rejected
        const badOrderId = await triggerService.prepareCancelLimitOrder({
          walletId: "w_validation",
          publicKey: kp.publicKey,
          orderId: "../escape",
        });

        expect(badOrderId.ok).toBe(false);

        // 4. Disconnected prepare returns TRIGGER_AUTH_REQUIRED 401
        const unconnPrepare = await fetch(`${base}/api/v1/trigger/orders/price/prepare`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            orderKind: "single",
            inputMint: USDC_MINT,
            outputMint: SOL_MINT,
            inputAmountBaseUnits: "25000000",
            triggerMint: SOL_MINT,
            triggerCondition: "below",
            triggerPriceUsd: 120,
          }),
        });

        expect(unconnPrepare.status).toBe(401);

        // 5. Connect Trigger V2 session via HTTP challenge + verify (exercises /vault 404 -> /vault/register)
        const s0 = sessionEnvelopeSchema.parse(
          await (await fetch(`${base}/api/v1/trigger/session`, { headers: authHeaders })).json(),
        );

        expect(s0.data.connected).toBe(false);

        const tChall = triggerChallengeEnvelopeSchema.parse(
          await (
            await fetch(`${base}/api/v1/trigger/auth/challenge`, {
              method: "POST",
              headers: authHeaders,
            })
          ).json(),
        );

        expect(tChall.data.type).toBe("message");

        const tVer = sessionEnvelopeSchema.parse(
          await (
            await fetch(`${base}/api/v1/trigger/auth/verify`, {
              method: "POST",
              headers: authHeaders,
              body: JSON.stringify({
                signature: kp.signMessage(tChall.data.challenge),
              }),
            })
          ).json(),
        );

        expect(tVer.data.connected).toBe(true);
        expect(tVer.data.vaultPubkey).toBe(VAULT_PUBKEY);

        // 6. Prepare + Confirm Price Order (and check orderSubType was sent on /deposit/craft)
        const prepPriceRes = await fetch(`${base}/api/v1/trigger/orders/price/prepare`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            orderKind: "single",
            inputMint: USDC_MINT,
            outputMint: SOL_MINT,
            inputAmountBaseUnits: "25000000",
            triggerMint: SOL_MINT,
            triggerCondition: "below",
            triggerPriceUsd: 120,
          }),
        });

        expect(prepPriceRes.status).toBe(200);
        const prepPrice = triggerPrepareEnvelopeSchema.parse(await prepPriceRes.json());

        expect(prepPrice.proposal.kind).toBe("limit_order_create");
        expect(prepPrice.proposal.submitMode).toBe("jupiter_trigger_create_price");
        expect(upstream.getLastCraftBody()).toContain("\"orderSubType\":\"single\"");

        const confirmPriceBody = JSON.stringify({
          depositRequestId: prepPrice.data.depositRequestId,
          depositSignedTx: VALID_TX_BASE64,
        });

        const confPriceRes = await fetch(`${base}/api/v1/trigger/orders/price/confirm`, {
          method: "POST",
          headers: { ...authHeaders, "Idempotency-Key": "idem-price-1" },
          body: confirmPriceBody,
        });

        expect(confPriceRes.status).toBe(200);
        const confPrice = triggerConfirmEnvelopeSchema.parse(await confPriceRes.json());

        expect(confPrice.data.id).toBe("order_price_001");
        expect(upstream.getLastCreatePriceBody()).toContain("\"triggerCondition\":\"below\"");
        expect(upstream.getLastCreatePriceBody()).not.toContain("tpSlippageBps");
        expect(upstream.getLastCreatePriceBody()).not.toContain("slSlippageBps");

        // Verify OCO order shape omits triggerCondition and sends tpSlippageBps/slSlippageBps
        const prepOcoRes = await fetch(`${base}/api/v1/trigger/orders/price/prepare`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            orderKind: "oco",
            inputMint: SOL_MINT,
            outputMint: USDC_MINT,
            inputAmountBaseUnits: "1000000000",
            triggerMint: SOL_MINT,
            tpPriceUsd: 240,
            slPriceUsd: 110,
          }),
        });

        expect(prepOcoRes.status).toBe(200);
        const prepOco = triggerPrepareEnvelopeSchema.parse(await prepOcoRes.json());

        expect(upstream.getLastCraftBody()).toContain("\"orderSubType\":\"oco\"");

        const confOcoRes = await fetch(`${base}/api/v1/trigger/orders/price/confirm`, {
          method: "POST",
          headers: { ...authHeaders, "Idempotency-Key": "idem-oco-1" },
          body: JSON.stringify({
            depositRequestId: prepOco.data.depositRequestId,
            depositSignedTx: VALID_TX_BASE64,
          }),
        });

        expect(confOcoRes.status).toBe(200);
        expect(upstream.getLastCreatePriceBody()).not.toContain("triggerCondition");
        expect(upstream.getLastCreatePriceBody()).toContain("\"tpPriceUsd\":240");
        expect(upstream.getLastCreatePriceBody()).toContain("\"slPriceUsd\":110");
        expect(upstream.getLastCreatePriceBody()).toContain("\"tpSlippageBps\":100");
        expect(upstream.getLastCreatePriceBody()).toContain("\"slSlippageBps\":100");

        // Mismatched Idempotency-Key replay returns 409 CONFLICT
        const conflictRes = await fetch(`${base}/api/v1/trigger/orders/price/confirm`, {
          method: "POST",
          headers: { ...authHeaders, "Idempotency-Key": "idem-price-1" },
          body: JSON.stringify({
            depositRequestId: "different_req_id",
            depositSignedTx: VALID_TX_BASE64,
          }),
        });

        expect(conflictRes.status).toBe(409);

        // List limit orders + 2-step cancel
        const listPrice = triggerOrdersEnvelopeSchema.parse(
          await (await fetch(`${base}/api/v1/trigger/orders/price`, { headers: authHeaders })).json(),
        );

        expect(listPrice.data.orders.length).toBe(1);

        const cancelPricePrep = triggerCancelPrepareEnvelopeSchema.parse(
          await (
            await fetch(`${base}/api/v1/trigger/orders/price/order_price_001/cancel`, {
              method: "POST",
              headers: authHeaders,
            })
          ).json(),
        );

        expect(cancelPricePrep.proposal.submitMode).toBe("jupiter_trigger_cancel_price");

        const cancelPriceConf = triggerCancelConfirmEnvelopeSchema.parse(
          await (
            await fetch(`${base}/api/v1/trigger/orders/price/order_price_001/confirm-cancel`, {
              method: "POST",
              headers: { ...authHeaders, "Idempotency-Key": "idem-cancel-price-1" },
              body: JSON.stringify({
                cancelRequestId: cancelPricePrep.data.cancelRequestId,
                signedTransaction: VALID_TX_BASE64,
              }),
            })
          ).json(),
        );

        expect(cancelPriceConf.data.txSignature).toBe(VALID_SIG_BASE58);

        const cancelPriceConflict = await fetch(
          `${base}/api/v1/trigger/orders/price/order_price_001/confirm-cancel`,
          {
            method: "POST",
            headers: { ...authHeaders, "Idempotency-Key": "idem-cancel-price-1" },
            body: JSON.stringify({
              cancelRequestId: "different_cancel_req",
              signedTransaction: VALID_TX_BASE64,
            }),
          },
        );

        expect(cancelPriceConflict.status).toBe(409);

        // 7. Prepare + Confirm DCA Order (verify orderSubType OMITTED on /deposit/craft)
        const prepDcaRes = await fetch(`${base}/api/v1/trigger/orders/dca/prepare`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            inputMint: USDC_MINT,
            outputMint: SOL_MINT,
            inputAmountBaseUnits: "100000000",
            orderCount: 5,
            intervalSeconds: 86_400,
            dcaMode: "time_based",
          }),
        });

        expect(prepDcaRes.status).toBe(200);
        const prepDca = triggerPrepareEnvelopeSchema.parse(await prepDcaRes.json());

        expect(prepDca.proposal.kind).toBe("dca_order_create");
        expect(prepDca.proposal.submitMode).toBe("jupiter_trigger_create_dca");
        expect(upstream.getLastCraftBody()).toContain("\"orderType\":\"dca\"");
        expect(upstream.getLastCraftBody()).not.toContain("orderSubType");

        const confDca = triggerConfirmEnvelopeSchema.parse(
          await (
            await fetch(`${base}/api/v1/trigger/orders/dca/confirm`, {
              method: "POST",
              headers: { ...authHeaders, "Idempotency-Key": "idem-dca-1" },
              body: JSON.stringify({
                depositRequestId: prepDca.data.depositRequestId,
                depositSignedTx: VALID_TX_BASE64,
              }),
            })
          ).json(),
        );

        expect(confDca.data.id).toBe("order_dca_001");

        const listDca = triggerOrdersEnvelopeSchema.parse(
          await (await fetch(`${base}/api/v1/trigger/orders/dca`, { headers: authHeaders })).json(),
        );

        expect(listDca.data.orders.length).toBe(1);

        const cancelDcaPrep = triggerCancelPrepareEnvelopeSchema.parse(
          await (
            await fetch(`${base}/api/v1/trigger/orders/dca/order_dca_001/cancel`, {
              method: "POST",
              headers: authHeaders,
            })
          ).json(),
        );

        expect(cancelDcaPrep.proposal.submitMode).toBe("jupiter_trigger_cancel_dca");

        const cancelDcaConf = triggerCancelConfirmEnvelopeSchema.parse(
          await (
            await fetch(`${base}/api/v1/trigger/orders/dca/order_dca_001/confirm-cancel`, {
              method: "POST",
              headers: { ...authHeaders, "Idempotency-Key": "idem-cancel-dca-1" },
              body: JSON.stringify({
                cancelRequestId: cancelDcaPrep.data.cancelRequestId,
                signedTransaction: VALID_TX_BASE64,
              }),
            })
          ).json(),
        );

        expect(cancelDcaConf.data.txSignature).toBe(VALID_SIG_BASE58);

        const cancelDcaConflict = await fetch(
          `${base}/api/v1/trigger/orders/dca/order_dca_001/confirm-cancel`,
          {
            method: "POST",
            headers: { ...authHeaders, "Idempotency-Key": "idem-cancel-dca-1" },
            body: JSON.stringify({
              cancelRequestId: "different_dca_cancel_req",
              signedTransaction: VALID_TX_BASE64,
            }),
          },
        );

        expect(cancelDcaConflict.status).toBe(409);

        // 8. Verify token auto-refresh when accessToken is near expiry
        await sessionStore.writeSession("w_refresh_test", {
          accessToken: "expired_access_token_value",
          refreshToken: "valid_refresh_token_value",
          expiresAtMs: clock.nowMs() - 10_000,
          vaultPubkey: VAULT_PUBKEY,
          publicKey: kp.publicKey,
        });

        const afterRefresh = await triggerService.listLimitOrders({
          walletId: "w_refresh_test",
          publicKey: kp.publicKey,
        });

        expect(afterRefresh.ok).toBe(true);
        expect(upstream.getRefreshCount()).toBeGreaterThanOrEqual(1);

        // 9. Chat & Voice 42-tool integration
        const cards: OtakuCardContract[] = [];
        const proposals: AssistantTxProposal[] = [];
        const loadingEvents: CardLoadingContract[] = [];

        // Unauthenticated tool call emits requiresTriggerAuth=true card cleanly
        const unauthTools = createOtakuToolExecutors({
          walletId: "w_ai_unauth",
          publicKey: kp.publicKey,
          memoryRepository: new InMemoryAiMemoryRepository(),
          portfolioService,
          marketService,
          tokenIntelligence,
          triggerService,
          onCardLoading: (ev) => loadingEvents.push(ev),
          onPreliminaryCard: (c) => cards.push(c),
          onTransactionProposal: (p) => proposals.push(p),
          clock,
          logger,
        });

        const unauthToolRes = await unauthTools.prepareCreateLimitOrder({
          orderKind: "single",
          inputToken: "USDC",
          outputToken: "SOL",
          amount: "25",
          triggerPriceUsd: 120,
          tpPriceUsd: null,
          slPriceUsd: null,
          triggerCondition: "below",
          trailingBps: null,
          slippageBps: 50,
          expiresInDays: 7,
        });

        expect(unauthToolRes.ok).toBe(true);
        expect(cards.some((c) => c.type === "limit_order" && c.requiresTriggerAuth === true)).toBe(true);

        // Authenticated Trigger session for AI tools
        await sessionStore.writeSession("w_ai_auth", {
          accessToken: "trig_jwt_access_v2_1",
          refreshToken: "trig_jwt_refresh_v2_1",
          expiresAtMs: clock.nowMs() + 3_600_000,
          vaultPubkey: VAULT_PUBKEY,
          publicKey: kp.publicKey,
        });

        const authAiDeps = {
          walletId: "w_ai_auth",
          publicKey: kp.publicKey,
          memoryRepository: new InMemoryAiMemoryRepository(),
          portfolioService,
          marketService,
          tokenIntelligence,
          triggerService,
          onCardLoading: (ev: CardLoadingContract) => loadingEvents.push(ev),
          onPreliminaryCard: (c: OtakuCardContract) => cards.push(c),
          onTransactionProposal: (p: AssistantTxProposal) => proposals.push(p),
          clock,
          logger,
        };

        const authTools = createOtakuToolExecutors(authAiDeps);

        expect(Object.keys(authTools).length).toBe(42);
        expect(Object.keys(createOtakuAiTools(authAiDeps)).length).toBe(42);

        const aiCreateLimit = await authTools.prepareCreateLimitOrder({
          orderKind: "single",
          inputToken: "USDC",
          outputToken: "SOL",
          amount: "25",
          triggerPriceUsd: 120,
          tpPriceUsd: null,
          slPriceUsd: null,
          triggerCondition: "below",
          trailingBps: null,
          slippageBps: 50,
          expiresInDays: 7,
        });

        expect(aiCreateLimit.ok).toBe(true);
        expect(
          proposals.some(
            (p) =>
              assistantTxProposalSchema.safeParse(p).success &&
              p.kind === "limit_order_create" &&
              p.submitMode === "jupiter_trigger_create_price" &&
              p.triggerMeta?.requestId.startsWith("req_dep_") === true,
          ),
        ).toBe(true);

        const aiListLimits = await authTools.getOpenLimitOrders({
          state: "active",
          mint: null,
          limit: 10,
        });

        expect(aiListLimits.ok).toBe(true);
        expect(cards.some((c) => c.type === "limit_orders_list" && c.openCount === 1)).toBe(true);

        const aiCancelLimit = await authTools.prepareCancelLimitOrder({
          orderId: "order_price_001",
          marketLabel: "USDC → SOL",
        });

        expect(aiCancelLimit.ok).toBe(true);
        expect(
          proposals.some(
            (p) =>
              p.kind === "limit_order_cancel" &&
              p.submitMode === "jupiter_trigger_cancel_price" &&
              p.triggerMeta?.orderId === "order_price_001",
          ),
        ).toBe(true);

        const aiCreateDca = await authTools.prepareCreateDcaOrder({
          inputToken: "USDC",
          outputToken: "SOL",
          totalAmount: "100",
          orderCount: 5,
          intervalSeconds: 86_400,
          dcaMode: "time_based",
          minPriceUsd: null,
          maxPriceUsd: null,
        });

        expect(aiCreateDca.ok).toBe(true);
        expect(
          proposals.some(
            (p) =>
              p.kind === "dca_order_create" && p.submitMode === "jupiter_trigger_create_dca",
          ),
        ).toBe(true);

        const aiListDcas = await authTools.getActiveDcaOrders({
          state: "active",
          mint: null,
          limit: 10,
        });

        expect(aiListDcas.ok).toBe(true);
        expect(cards.some((c) => c.type === "dca_orders_list" && c.activeCount === 1)).toBe(true);

        const aiCancelDca = await authTools.prepareCancelDcaOrder({
          orderId: "order_dca_001",
          pairLabel: "USDC → SOL",
        });

        expect(aiCancelDca.ok).toBe(true);
        expect(
          proposals.some(
            (p) =>
              p.kind === "dca_order_cancel" &&
              p.submitMode === "jupiter_trigger_cancel_dca" &&
              p.triggerMeta?.orderId === "order_dca_001",
          ),
        ).toBe(true);

        // Live Voice ToolKit parity (42 tools + captures proposal without leaking raw base64)
        const voiceKit = createOtakuVoiceToolKit(authAiDeps);

        expect(voiceKit.definitions.length).toBe(42);

        const vLimit = await voiceKit.execute(
          "prepareCreateLimitOrder",
          JSON.stringify({
            orderKind: "single",
            inputToken: "USDC",
            outputToken: "SOL",
            amount: "25",
            triggerPriceUsd: 120,
          }),
        );

        expect(vLimit.ok).toBe(true);
        expect(vLimit.txProposal?.kind).toBe("limit_order_create");
        expect(vLimit.txProposal?.submitMode).toBe("jupiter_trigger_create_price");
        expect(vLimit.outputJson).not.toContain(VALID_TX_BASE64);

        const vDca = await voiceKit.execute(
          "prepareCreateDcaOrder",
          JSON.stringify({
            inputToken: "USDC",
            outputToken: "SOL",
            totalAmount: "100",
            orderCount: 5,
            intervalSeconds: 86_400,
          }),
        );

        expect(vDca.ok).toBe(true);
        expect(vDca.txProposal?.kind).toBe("dca_order_create");
        expect(vDca.txProposal?.submitMode).toBe("jupiter_trigger_create_dca");

        const vList = await voiceKit.execute("getActiveDcaOrders", JSON.stringify({}));

        expect(vList.ok).toBe(true);
        expect(vList.outputJson).toContain("order_dca_001");

        expect(isTriggerAuthRequiredError).toBeDefined();
      } finally {
        server.stop(true);
      }
    } finally {
      upstream.stop();
    }
  });
});
