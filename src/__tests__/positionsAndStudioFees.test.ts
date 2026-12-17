import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { createOtakuToolExecutors } from "@/application/ai/createOtakuAiTools.ts";
import { createOtakuVoiceToolKit } from "@/application/ai/otakuVoiceToolKit.ts";
import { AuthApplicationService } from "@/application/auth/authUseCases.ts";
import { CheckReadinessUseCase } from "@/application/health/checkReadiness.ts";
import { MarketDiscoveryApplicationService } from "@/application/market/marketUseCases.ts";
import { PerpsApplicationService } from "@/application/perps/perpsUseCases.ts";
import { PortfolioApplicationService } from "@/application/portfolio/portfolioUseCases.ts";
import { PredictionMarketApplicationService } from "@/application/prediction/predictionUseCases.ts";
import { ReferralApplicationService } from "@/application/referral/referralUseCases.ts";
import { StudioApplicationService } from "@/application/studio/studioUseCases.ts";
import { parseEnvironment } from "@/config/environment.ts";
import {
  assistantTxProposalSchema,
  type AssistantTxProposal,
  type CardLoadingContract,
  type OtakuCardContract,
} from "@/domain/ai/schemas.ts";
import type {
  PhoenixIsolatedMarketOrderRequest,
  PhoenixPerpsGateway,
} from "@/domain/perps/ports.ts";
import type { JupiterPredictionGateway } from "@/domain/prediction/ports.ts";
import type {
  ClaimStudioCreatorFeeInput,
  JupiterStudioGateway,
} from "@/domain/studio/ports.ts";
import { CoinGeckoHeliusTokenIntelligenceClient } from "@/infrastructure/ai/coingeckoHeliusTokenIntelligenceClient.ts";
import { HttpJupiterStudioGateway } from "@/infrastructure/jupiter/jupiterStudioClient.ts";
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
import type { JsonObject } from "@/shared/json.ts";
import { err, ok } from "@/shared/result.ts";
import { createApiServer } from "@/transport/http/createApiServer.ts";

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
  bytes[31] = (seed >> 7) + 2;

  return encodeBase58(bytes);
}

const VALID_TX_BASE64 = Buffer.from(new Uint8Array(96).fill(7)).toString("base64");

const authChallengeEnvelopeSchema = z.object({
  challenge: z.object({
    nonce: z.string(),
    message: z.string(),
  }),
});

const registerEnvelopeSchema = z.object({ accessToken: z.string() });

const studioFeesEnvelopeSchema = z.object({
  success: z.boolean(),
  data: z.object({
    mintAddress: z.string().nullable(),
    poolAddress: z.string(),
    unclaimedRaw: z.string(),
    totalRaw: z.string(),
    unclaimedUi: z.number(),
    totalUi: z.number(),
    quoteSymbol: z.string(),
    canClaim: z.boolean(),
  }),
  card: z.object({
    type: z.literal("studio_fees"),
    status: z.enum(["view", "ready"]),
  }),
});

const studioClaimEnvelopeSchema = z.object({
  success: z.boolean(),
  proposal: assistantTxProposalSchema,
  card: z.object({
    type: z.literal("studio_fees"),
    status: z.literal("ready"),
  }),
});

const STUDIO_MINT = makeFakePubkey(301);

const DBC_POOL = makeFakePubkey(302);

const ZERO_POOL = makeFakePubkey(303);

const PRED_POS_OPEN = makeFakePubkey(311);

const PRED_POS_WON = makeFakePubkey(312);

describe("Position Management & Jupiter Studio Creator Fees (E2E)", () => {
  test("HttpJupiterStudioGateway queries /studio/v1/dbc/fee and /studio/v1/dbc/fee/create-tx and handles 403", async () => {
    const owner = createSignedKeypair();
    const seenBodies: Array<{ readonly path: string; readonly body: JsonObject }> = [];

    const mockStudioUpstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        const url = new URL(request.url);

        if (url.pathname === `/studio/v1/dbc-pool/addresses/${STUDIO_MINT}`) {
          return Response.json({
            success: true,
            data: {
              dbcPoolAddress: DBC_POOL,
              configKey: makeFakePubkey(304),
              dammV2PoolAddress: null,
            },
          });
        }

        if (url.pathname === "/studio/v1/dbc/fee") {
          const parsedBody = z.object({ poolAddress: z.string() }).parse(await request.json());

          seenBodies.push({ path: url.pathname, body: parsedBody });

          if (parsedBody.poolAddress === ZERO_POOL) {
            return Response.json({ unclaimed: "0", total: "12000000" });
          }

          return Response.json({ unclaimed: "5000000", total: "25000000" });
        }

        if (url.pathname === "/studio/v1/dbc/fee/create-tx") {
          const parsedBody = z
            .object({
              ownerWallet: z.string(),
              poolAddress: z.string(),
              maxQuoteAmount: z.number(),
            })
            .parse(await request.json());

          seenBodies.push({ path: url.pathname, body: parsedBody });

          if (parsedBody.ownerWallet !== owner.publicKey) {
            return Response.json({ error: "You are not the owner of this pool" }, { status: 403 });
          }

          return Response.json({ transaction: VALID_TX_BASE64 });
        }

        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const envRes = parseEnvironment({
        DATABASE_URL: "postgres://otaku:test@127.0.0.1:5432/otaku",
        REDIS_CACHE_URL: "redis://127.0.0.1:6379",
        REDIS_QUEUE_URL: "redis://127.0.0.1:6379",
        JWT_ACCESS_SECRET: "secret_key_for_tests_at_least_32_characters_long",
        RPC_TOKEN_SECRET: "rpc_secret_key_for_tests_at_least_32_chars",
        SOLANA_WEBHOOK_SECRET: "webhook_secret_key_for_tests_at_least_32_chars",
        JUPITER_API_BASE_URL: `http://127.0.0.1:${mockStudioUpstream.port}`,
        JUPITER_API_KEY: "test_jup_key",
      });

      expect(envRes.ok).toBe(true);

      if (!envRes.ok) {
        return;
      }

      const logger = new StructuredJsonLogger(() => {});
      const gateway = new HttpJupiterStudioGateway(envRes.value.jupiter, logger);
      const studioService = new StudioApplicationService({ gateway });

      // 1. Auto-resolves DBC pool address by mint & parses USDC fees
      const summary = await studioService.getCreatorFees({ mint: STUDIO_MINT });

      expect(summary.ok).toBe(true);

      if (summary.ok) {
        expect(summary.value.poolAddress).toBe(DBC_POOL);
        expect(summary.value.unclaimedRaw).toBe("5000000");
        expect(summary.value.totalRaw).toBe("25000000");
        expect(summary.value.unclaimedUi).toBe(5);
        expect(summary.value.totalUi).toBe(25);
        expect(summary.value.canClaim).toBe(true);
      }

      // 2. Zero-balance pool fails closed without calling upstream create-tx
      const emptyClaim = await studioService.prepareClaimCreatorFees({
        ownerPublicKey: owner.publicKey,
        poolAddress: ZERO_POOL,
      });

      expect(emptyClaim.ok).toBe(false);

      // 3. Non-creator gets 403 forbidden error
      const nonOwnerClaim = await studioService.prepareClaimCreatorFees({
        ownerPublicKey: makeFakePubkey(399),
        mint: STUDIO_MINT,
      });

      expect(nonOwnerClaim.ok).toBe(false);

      if (!nonOwnerClaim.ok) {
        expect(nonOwnerClaim.error.httpStatus).toBe(403);
      }

      // 4. Valid creator receives unsigned tx bound to ownerPublicKey
      const validClaim = await studioService.prepareClaimCreatorFees({
        ownerPublicKey: owner.publicKey,
        mint: STUDIO_MINT,
      });

      expect(validClaim.ok).toBe(true);

      if (validClaim.ok) {
        expect(validClaim.value.transactionBase64).toBe(VALID_TX_BASE64);
        expect(validClaim.value.maxQuoteAmount).toBe(5_000_000);
      }

      const claimPost = seenBodies.find(
        (b) => b.path === "/studio/v1/dbc/fee/create-tx" && b.body["ownerWallet"] === owner.publicKey,
      );

      expect(claimPost?.body["poolAddress"]).toBe(DBC_POOL);
      expect(claimPost?.body["maxQuoteAmount"]).toBe(5_000_000);
    } finally {
      await mockStudioUpstream.stop(true);
    }
  });

  test("Studio HTTP routes, Prediction & Perps position tools, and Voice parity work E2E with IDOR protection", async () => {
    const wallet = createSignedKeypair();

    const envRes = parseEnvironment({
      DATABASE_URL: "postgres://otaku:test@127.0.0.1:5432/otaku",
      REDIS_CACHE_URL: "redis://127.0.0.1:6379",
      REDIS_QUEUE_URL: "redis://127.0.0.1:6379",
      JWT_ACCESS_SECRET: "secret_key_for_tests_at_least_32_characters_long",
      RPC_TOKEN_SECRET: "rpc_secret_key_for_tests_at_least_32_chars",
      SOLANA_WEBHOOK_SECRET: "webhook_secret_key_for_tests_at_least_32_chars",
    });

    expect(envRes.ok).toBe(true);

    if (!envRes.ok) {
      return;
    }

    const config = envRes.value;
    const logger = new StructuredJsonLogger(() => {});
    const clock = new ManualClock();
    const cache = new InMemoryKeyValueCache(clock);
    const rateLimiter = new InMemoryRateLimiter(clock);
    const idempotencyStore = new InMemoryIdempotencyStore(clock);
    const revocationStore = new InMemoryAccessTokenRevocationStore(clock);
    const challengeStore = new InMemoryChallengeNonceStore(clock);
    const walletStore = new InMemoryWalletAndReferralStore();

    const accessTokenService = new JwtAccessService(
      {
        secret: config.jwtAccessSecret,
        issuer: config.jwtIssuer,
        audience: config.jwtAudience,
        ttlSeconds: config.accessTokenTtlSeconds,
      },
      clock,
    );

    const authService = new AuthApplicationService({
      policy: {
        siwsDomain: config.siwsDomain,
        publicBaseUrl: config.publicBaseUrl,
        challengeTtlSeconds: config.challengeTtlSeconds,
        refreshTokenTtlSeconds: config.refreshTokenTtlSeconds,
      },
      clock,
      nonceStore: challengeStore,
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

    const seenClaims: ClaimStudioCreatorFeeInput[] = [];
    const seenPerpOrders: PhoenixIsolatedMarketOrderRequest[] = [];
    const seenPredCalls: Array<{ readonly action: "close" | "claim"; readonly owner: string; readonly pos: string }> = [];

    const studioGateway: JupiterStudioGateway = {
      async prepareTokenLaunch() {
        return err(AppError.upstream("unused"));
      },
      async submitSignedTokenLaunch() {
        return err(AppError.upstream("unused"));
      },
      async getPoolAddressesByMint(mint) {
        if (mint !== STUDIO_MINT) {
          return err(AppError.notFound("Pool addresses not found"));
        }

        return ok({ dbcPoolAddress: DBC_POOL, configKey: null, dammV2PoolAddress: null });
      },
      async getCreatorFees(poolAddress) {
        return ok({
          poolAddress,
          unclaimedRaw: "3500000",
          totalRaw: "14000000",
        });
      },
      async prepareClaimCreatorFees(input) {
        seenClaims.push(input);

        return ok({
          transactionBase64: VALID_TX_BASE64,
          poolAddress: input.poolAddress,
          maxQuoteAmount: input.maxQuoteAmount,
        });
      },
    };

    const predictionGateway: JupiterPredictionGateway = {
      async listEvents() {
        return ok({ data: [] });
      },
      async getEventOrMarket() {
        return ok({});
      },
      async getPositions() {
        return ok({
          data: [
            {
              pubkey: PRED_POS_OPEN,
              marketId: "SOL-250-DEC",
              eventId: "evt_sol_250",
              marketTitle: "Will SOL hit $250?",
              isYes: true,
              contracts: "25000000",
              valueUsd: "18500000",
              pnlUsd: "3200000",
              phase: "primary",
              claimable: false,
              claimed: false,
            },
            {
              pubkey: PRED_POS_WON,
              marketId: "BTC-100K-WIN",
              eventId: "evt_btc_100k",
              marketTitle: "BTC above $100k?",
              isYes: true,
              contracts: "50000000",
              valueUsd: "50000000",
              pnlUsd: "22500000",
              phase: "resolved",
              claimable: true,
              claimed: false,
            },
          ],
        });
      },
      async createOrder() {
        return err(AppError.upstream("unused"));
      },
      async executeOrder() {
        return err(AppError.upstream("unused"));
      },
      async closePosition(ownerPubkey, positionPubkey) {
        seenPredCalls.push({ action: "close", owner: ownerPubkey, pos: positionPubkey });

        return ok({
          transaction: VALID_TX_BASE64,
          executionContext: { relayId: "pred_close_ctx_1" },
          raw: { transaction: VALID_TX_BASE64 },
        });
      },
      async claimPosition(ownerPubkey, positionPubkey) {
        seenPredCalls.push({ action: "claim", owner: ownerPubkey, pos: positionPubkey });

        return ok({
          transaction: VALID_TX_BASE64,
          executionContext: { relayId: "pred_claim_ctx_2" },
          raw: { transaction: VALID_TX_BASE64 },
        });
      },
    };

    const perpsGateway: PhoenixPerpsGateway = {
      async listMarkets() {
        return ok([]);
      },
      async getLatestMarketStats() {
        return ok([]);
      },
      async getOrderbook() {
        return ok({});
      },
      async getCandles() {
        return ok([]);
      },
      async getFundingOverview() {
        return ok({});
      },
      async getTraderState() {
        return ok({
          positions: [
            {
              symbol: "SOL-PERP",
              side: "long",
              size: 4.5,
              entryPrice: 170,
              markPrice: 184,
              notionalUsd: 828,
              unrealizedPnlUsd: 63,
              leverage: 5,
            },
            {
              symbol: "ETH-PERP",
              side: "short",
              size: 1.2,
              entryPrice: 3400,
              markPrice: 3320,
              notionalUsd: 3984,
              unrealizedPnlUsd: 96,
              leverage: 3,
            },
          ],
        });
      },
      async getOrderHistory() {
        return ok([]);
      },
      async buildRegisterTraderIxs() {
        return ok({});
      },
      async submitRegisterTraderTx() {
        return ok({});
      },
      async buildIsolatedMarketOrder(request) {
        seenPerpOrders.push(request);

        return ok({ transaction: VALID_TX_BASE64 });
      },
      async buildIsolatedLimitOrder() {
        return ok({});
      },
      async buildStopLossOrder() {
        return ok({});
      },
      async buildCancelConditionalOrder() {
        return ok({});
      },
    };

    const studioService = new StudioApplicationService({ gateway: studioGateway });
    const predictionService = new PredictionMarketApplicationService({ gateway: predictionGateway, cache });
    const perpsService = new PerpsApplicationService({ gateway: perpsGateway, cache });

    const apiServer = createApiServer({
      config,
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
        studioService,
        predictionService,
        perpsService,
      },
    });

    try {
      // Unauthenticated HTTP calls fail closed
      const unauthFeesRes = await fetch(
        new URL(`/api/v1/studio/fees?mint=${STUDIO_MINT}`, apiServer.url),
      );

      expect(unauthFeesRes.status).toBe(401);

      const challengeRes = await fetch(new URL("/api/v1/auth/challenge", apiServer.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ publicKey: wallet.publicKey }),
      });

      const { challenge } = authChallengeEnvelopeSchema.parse(await challengeRes.json());

      const regRes = await fetch(new URL("/api/v1/wallet/register", apiServer.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          publicKey: wallet.publicKey,
          signature: wallet.signMessage(challenge.message),
          nonce: challenge.nonce,
        }),
      });

      const { accessToken } = registerEnvelopeSchema.parse(await regRes.json());

      // 1. GET /api/v1/studio/fees
      const feesRes = await fetch(
        new URL(`/api/v1/studio/fees?mint=${STUDIO_MINT}`, apiServer.url),
        { headers: { Authorization: `Bearer ${accessToken}` } },
      );

      expect(feesRes.status).toBe(200);
      const feesJson = studioFeesEnvelopeSchema.parse(await feesRes.json());

      expect(feesJson.data.unclaimedUi).toBe(3.5);
      expect(feesJson.data.totalUi).toBe(14);
      expect(feesJson.card.type).toBe("studio_fees");
      expect(feesJson.card.status).toBe("view");

      // 2. POST /api/v1/studio/fees/claim derives owner strictly from JWT & enforces idempotency conflict on mismatch
      const claimRes = await fetch(new URL("/api/v1/studio/fees/claim", apiServer.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
          "Idempotency-Key": "idem-claim-1",
        },
        body: JSON.stringify({ mint: STUDIO_MINT, ownerWallet: makeFakePubkey(999) }),
      });

      expect(claimRes.status).toBe(200);
      const claimJson = studioClaimEnvelopeSchema.parse(await claimRes.json());

      expect(claimJson.proposal.kind).toBe("studio_claim_fee");
      expect(seenClaims[0]?.ownerPublicKey).toBe(wallet.publicKey);

      const conflictRes = await fetch(new URL("/api/v1/studio/fees/claim", apiServer.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
          "Idempotency-Key": "idem-claim-1",
        },
        body: JSON.stringify({ poolAddress: DBC_POOL }),
      });

      expect(conflictRes.status).toBe(409);

      // 3. Shared AI Tool Executors (Chat + Voice)
      const rpcUpstream = new HttpSolanaRpcUpstream(config.solanaRpc, logger);
      const heliusClient = new HeliusDasAndWebhookClient(config.solanaRpc, config.heliusWebhook, logger);
      const marketClient = new CoinGeckoAndJupiterMarketClient(config.coingecko, config.jupiter, logger);

      const tokenIntelligence = new CoinGeckoHeliusTokenIntelligenceClient(
        config.coingecko,
        config.jupiter,
        rpcUpstream,
        logger,
        "http://127.0.0.1",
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

      const marketService = new MarketDiscoveryApplicationService({
        gateway: marketClient,
        cache,
        logger,
        fxRateResolver: portfolioService,
      });

      const cards: OtakuCardContract[] = [];
      const loadingEvents: CardLoadingContract[] = [];
      const proposals: AssistantTxProposal[] = [];

      const executors = createOtakuToolExecutors({
        walletId: "w_positions",
        publicKey: wallet.publicKey,
        memoryRepository: new InMemoryAiMemoryRepository(),
        portfolioService,
        marketService,
        tokenIntelligence,
        studioService,
        predictionService,
        perpsService,
        rateLimiter,
        onCardLoading: (ev) => loadingEvents.push(ev),
        onPreliminaryCard: (c) => cards.push(c),
        onTransactionProposal: (p) => proposals.push(p),
        clock,
        logger,
      });

      expect(Object.keys(executors).length).toBe(42);

      // Prediction positions + close + claim
      const predList = await executors.getMyPredictionPositions();

      expect(predList.ok).toBe(true);
      expect(loadingEvents.some((e) => e.cardType === "prediction_positions")).toBe(true);
      expect(cards.some((c) => c.type === "prediction_positions" && c.openCount === 2 && c.claimableCount === 1)).toBe(true);

      const predClose = await executors.prepareClosePredictionPosition({
        positionPubkey: PRED_POS_OPEN,
        marketTitle: "Will SOL hit $250?",
      });

      expect(predClose.ok).toBe(true);
      expect(proposals.at(-1)?.kind).toBe("predict_close");
      expect(proposals.at(-1)?.submitMode).toBe("jupiter_prediction");
      expect(proposals.at(-1)?.predictionMeta?.executionContext).toEqual({
        relayId: "pred_close_ctx_1",
      });

      const predClaim = await executors.prepareClaimPredictionWinnings({
        positionPubkey: PRED_POS_WON,
        marketTitle: "BTC above $100k?",
      });

      expect(predClaim.ok).toBe(true);
      expect(proposals.at(-1)?.kind).toBe("predict_claim");
      expect(seenPredCalls.length).toBe(2);
      expect(seenPredCalls[0]?.owner).toBe(wallet.publicKey);
      expect(seenPredCalls[1]?.owner).toBe(wallet.publicKey);

      // Perp positions + reduceOnly auto-inverted close
      const perpList = await executors.getMyPerpPositions();

      expect(perpList.ok).toBe(true);
      expect(cards.some((c) => c.type === "perp_positions" && c.openCount === 2)).toBe(true);

      // Closing SOL long -> auto-selects side "sell" with reduceOnly=true
      const solClose = await executors.prepareClosePerpPosition({ symbol: "SOL-PERP" });

      expect(solClose.ok).toBe(true);
      expect(seenPerpOrders[0]?.side).toBe("sell");
      expect(seenPerpOrders[0]?.size).toBe("4.5");
      expect(seenPerpOrders[0]?.reduceOnly).toBe(true);
      expect(proposals.at(-1)?.kind).toBe("perp_close");

      // Partial close 50% of ETH short -> auto-selects side "buy" for size 0.6 with reduceOnly=true
      const ethPartial = await executors.prepareClosePerpPosition({
        symbol: "ETH",
        closePct: 50,
      });

      expect(ethPartial.ok).toBe(true);
      expect(seenPerpOrders[1]?.side).toBe("buy");
      expect(seenPerpOrders[1]?.size).toBe("0.6");
      expect(seenPerpOrders[1]?.reduceOnly).toBe(true);

      // Non-existent perp position fails closed
      const missingPerp = await executors.prepareClosePerpPosition({ symbol: "DOGE-PERP" });

      expect(missingPerp.ok).toBe(false);

      // Studio fees check + prepare claim
      const studioFeeTool = await executors.getStudioCreatorFees({ mint: STUDIO_MINT });

      expect(studioFeeTool.ok).toBe(true);
      expect(cards.some((c) => c.type === "studio_fees" && c.status === "view")).toBe(true);

      const studioClaimTool = await executors.prepareClaimStudioFees({ mint: STUDIO_MINT });

      expect(studioClaimTool.ok).toBe(true);
      expect(proposals.at(-1)?.kind).toBe("studio_claim_fee");
      expect(cards.some((c) => c.type === "studio_fees" && c.status === "ready")).toBe(true);

      // 4. Live Voice Tool Kit Parity (42 declarations + captures proposals without exposing base64)
      const voiceKit = createOtakuVoiceToolKit({
        walletId: "w_positions_voice",
        publicKey: wallet.publicKey,
        memoryRepository: new InMemoryAiMemoryRepository(),
        portfolioService,
        marketService,
        tokenIntelligence,
        studioService,
        predictionService,
        perpsService,
        rateLimiter,
        clock,
        logger,
      });

      expect(voiceKit.definitions.length).toBe(42);

      const vPerpClose = await voiceKit.execute(
        "prepareClosePerpPosition",
        JSON.stringify({ symbol: "SOL-PERP" }),
      );

      expect(vPerpClose.ok).toBe(true);
      expect(vPerpClose.txProposal?.kind).toBe("perp_close");
      expect(vPerpClose.outputJson).not.toContain(VALID_TX_BASE64);

      const vPredClaim = await voiceKit.execute(
        "prepareClaimPredictionWinnings",
        JSON.stringify({ positionPubkey: PRED_POS_WON }),
      );

      expect(vPredClaim.ok).toBe(true);
      expect(vPredClaim.txProposal?.kind).toBe("predict_claim");
      expect(vPredClaim.txProposal?.submitMode).toBe("jupiter_prediction");

      const vStudioClaim = await voiceKit.execute(
        "prepareClaimStudioFees",
        JSON.stringify({ mint: STUDIO_MINT }),
      );

      expect(vStudioClaim.ok).toBe(true);
      expect(vStudioClaim.txProposal?.kind).toBe("studio_claim_fee");
    } finally {
      await apiServer.stop(true);
    }
  });
});
