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
import { YieldApplicationService } from "@/application/yield/yieldUseCases.ts";
import { parseEnvironment } from "@/config/environment.ts";
import type { TokenIntelligenceGateway } from "@/domain/ai/ports.ts";
import type {
  AssistantTxProposal,
  CardLoadingContract,
  OtakuCardContract,
} from "@/domain/ai/schemas.ts";
import type { WalletEventPublisher } from "@/domain/swap/ports.ts";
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
import {
  HttpYieldXyzGateway,
  normalizeSolanaUnsignedTxToBase64,
  type YieldFetchFn,
} from "@/infrastructure/yield/yieldXyzClient.ts";
import { encodeBase58 } from "@/security/base58.ts";
import { WebCryptoEd25519Verifier } from "@/security/ed25519Verifier.ts";
import { JwtAccessService } from "@/security/jwtService.ts";
import { CryptoTokenMaterialGenerator } from "@/security/tokenGenerator.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok } from "@/shared/result.ts";
import { createApiServer } from "@/transport/http/createApiServer.ts";

const SOL_MINT = "So11111111111111111111111111111111111111112";

const RAW_TX_BYTES_A = new Uint8Array(96).fill(5);

const RAW_TX_BYTES_B = new Uint8Array(96).fill(7);

const VALID_TX_BASE64_A = Buffer.from(RAW_TX_BYTES_A).toString("base64");

const VALID_TX_HEX_B = Buffer.from(RAW_TX_BYTES_B).toString("hex");

const VALID_TX_BASE64_B = Buffer.from(RAW_TX_BYTES_B).toString("base64");

const VALID_SIG_BASE58 = encodeBase58(new Uint8Array(64).fill(9));

function makeFakePubkey(seed: number): string {
  const bytes = new Uint8Array(32);
  bytes[0] = (seed & 0x7f) + 1;
  bytes[31] = (seed >> 7) + 4;

  return encodeBase58(bytes);
}

const VALIDATOR_VOTE_A = makeFakePubkey(11);

const VALIDATOR_VOTE_B = makeFakePubkey(22);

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

const authChallengeEnvelopeSchema = z.object({
  challenge: z.object({
    nonce: z.string(),
    message: z.string(),
  }),
});

const registerEnvelopeSchema = z.object({ accessToken: z.string() });

const opportunitiesEnvelopeSchema = z.object({
  success: z.boolean(),
  data: z.array(
    z.object({
      id: z.string(),
      apyPct: z.number(),
      requiresValidatorSelection: z.boolean(),
    }),
  ),
});

const validatorsEnvelopeSchema = z.object({
  success: z.boolean(),
  data: z.array(
    z.object({
      address: z.string(),
      preferred: z.boolean(),
    }),
  ),
});

const positionsEnvelopeSchema = z.object({
  success: z.boolean(),
  data: z.array(
    z.object({
      yieldId: z.string(),
      yieldName: z.string(),
      balanceType: z.string(),
      pendingActions: z.array(
        z.object({
          type: z.string(),
          passthrough: z.string(),
        }),
      ),
    }),
  ),
});

const actionEnvelopeSchema = z.object({
  success: z.boolean(),
  data: z.object({
    actionId: z.string(),
    yieldId: z.string(),
    transactions: z.array(
      z.object({
        id: z.string(),
        stepIndex: z.number(),
        unsignedTransactionBase64: z.string(),
      }),
    ),
  }),
});

const submitHashEnvelopeSchema = z.object({
  success: z.boolean(),
  data: z.object({
    transactionId: z.string(),
    status: z.string(),
    hash: z.string(),
  }),
});

function createTestTokenIntelligence(): TokenIntelligenceGateway {
  return {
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
}

describe("Yield.xyz Earn & Solana Staking E2E", () => {
  test("normalizeSolanaUnsignedTxToBase64 converts hex and preserves base64 within security bounds", () => {
    const hexNormalized = normalizeSolanaUnsignedTxToBase64(VALID_TX_HEX_B);
    expect(hexNormalized.ok).toBe(true);

    if (hexNormalized.ok) {
      expect(hexNormalized.value).toBe(VALID_TX_BASE64_B);
    }

    const base64Normalized = normalizeSolanaUnsignedTxToBase64(VALID_TX_BASE64_A);
    expect(base64Normalized.ok).toBe(true);

    if (base64Normalized.ok) {
      expect(base64Normalized.value).toBe(VALID_TX_BASE64_A);
    }

    const tooSmall = normalizeSolanaUnsignedTxToBase64("deadbeef");
    expect(tooSmall.ok).toBe(false);

    const oversized = normalizeSolanaUnsignedTxToBase64(
      Buffer.from(new Uint8Array(12_289).fill(1)).toString("base64"),
    );

    expect(oversized.ok).toBe(false);
  });

  test("HttpYieldXyzGateway fails closed when API key is missing and normalizes multi-step Solana transactions", async () => {
    const logger = new StructuredJsonLogger();

    const unconfigured = new HttpYieldXyzGateway(
      { apiBaseUrl: "https://api.yield.xyz", apiKey: "" },
      logger,
    );

    const failClosed = await unconfigured.listSolanaYields({});
    expect(failClosed.ok).toBe(false);

    let capturedHeaderKey = "";
    let capturedEnterBody = "";

    const resolveFetchUrl = (input: string | URL | Request): string => {
      if (input instanceof Request) {
        return input.url;
      }

      return input instanceof URL ? input.toString() : input;
    };

    const readBodyText = (body: RequestInit["body"] | undefined): string => {
      const parsed = z.string().safeParse(body);

      return parsed.success ? parsed.data : "";
    };

    const mockFetch: YieldFetchFn = async (input, init) => {
      const url = resolveFetchUrl(input);

      const hdrs = new Headers(init?.headers);
      capturedHeaderKey = hdrs.get("x-api-key") ?? "";

      if (url.includes("/v1/actions/enter")) {
        capturedEnterBody = readBodyText(init?.body);

        return Response.json(
          {
            id: "act_enter_1",
            type: "ENTER",
            yieldId: "solana-sol-native-multivalidator-staking",
            address: VALIDATOR_VOTE_A,
            amount: "1.5",
            amountUsd: "250.5",
            transactions: [
              {
                id: "tx_skipped",
                title: "Skipped Approve",
                status: "SKIPPED",
                type: "APPROVAL",
                stepIndex: 0,
                unsignedTransaction: null,
              },
              {
                id: "tx_step_2",
                title: "Delegate Stake",
                status: "WAITING_FOR_SIGNATURE",
                type: "DELEGATE",
                stepIndex: 2,
                unsignedTransaction: VALID_TX_HEX_B,
              },
              {
                id: "tx_step_1",
                title: "Create Stake Account",
                status: "WAITING_FOR_SIGNATURE",
                type: "STAKE",
                stepIndex: 1,
                unsignedTransaction: VALID_TX_BASE64_A,
              },
            ],
          },
          { status: 201 },
        );
      }

      return Response.json({ items: [] });
    };

    const gateway = new HttpYieldXyzGateway(
      { apiBaseUrl: "https://api.yield.xyz", apiKey: "test-yield-secret-key" },
      logger,
      mockFetch,
    );

    const enterRes = await gateway.enterYield({
      yieldId: "solana-sol-native-multivalidator-staking",
      address: VALIDATOR_VOTE_A,
      amount: "1.5",
      validatorAddress: VALIDATOR_VOTE_B,
    });

    expect(capturedHeaderKey).toBe("test-yield-secret-key");
    expect(capturedEnterBody).toContain('"amount":"1.5"');
    expect(capturedEnterBody).toContain(`"validatorAddress":"${VALIDATOR_VOTE_B}"`);
    expect(enterRes.ok).toBe(true);

    if (enterRes.ok) {
      expect(enterRes.value.transactions.length).toBe(2);
      expect(enterRes.value.transactions[0]?.id).toBe("tx_step_1");
      expect(enterRes.value.transactions[0]?.unsignedTransactionBase64).toBe(VALID_TX_BASE64_A);
      expect(enterRes.value.transactions[1]?.id).toBe("tx_step_2");
      expect(enterRes.value.transactions[1]?.unsignedTransactionBase64).toBe(VALID_TX_BASE64_B);
    }
  });

  test("Full E2E: HTTP /api/v1/yield/* routes, auto-validator selection, idempotency, and 48 shared Chat & Voice AI tools", async () => {
    const logger = new StructuredJsonLogger();
    const clock = new ManualClock(1_760_000_000_000);
    const cache = new InMemoryKeyValueCache(clock);
    const rateLimiter = new InMemoryRateLimiter(clock);
    const idempotencyStore = new InMemoryIdempotencyStore(clock);
    const authStore = new InMemoryWalletAndReferralStore();

    const envResult = parseEnvironment({
      APP_ENV: "test",
      PORT: "0",
      PUBLIC_BASE_URL: "https://api.otakufinance.trade",
      JWT_ACCESS_SECRET: "test_jwt_secret_minimum_32_characters_yield_01",
      RPC_TOKEN_SECRET: "test_rpc_secret_minimum_32_characters_yield_01",
      SOLANA_WEBHOOK_SECRET: "test_webhook_secret_min_32_chars_yield_01",
      YIELD_XYZ_API_BASE_URL: "https://api.yield.xyz",
      YIELD_XYZ_API_KEY: "test-yield-api-key-123",
    });

    expect(envResult.ok).toBe(true);

    if (!envResult.ok) {
      return;
    }

    const config = envResult.value;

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
      nonceStore: new InMemoryChallengeNonceStore(clock),
      revocationStore: new InMemoryAccessTokenRevocationStore(clock),
      walletRepository: authStore,
      signatureVerifier: new WebCryptoEd25519Verifier(),
      accessTokenService,
      tokenMaterial: new CryptoTokenMaterialGenerator(),
      auditSink: {
        onAuthFailure() {},
        onRefreshTokenReuseDetected() {},
      },
    });

    const referralService = new ReferralApplicationService({
      referralRepository: authStore,
      cache,
    });

    let yieldGetCalls = 0;
    let lastYieldsQueryUrl = "";
    let lastEnterValidator = "";
    let lastExitBody = "";
    const publishedPortfolioEvents: string[] = [];

    const mockWalletEvents: WalletEventPublisher = {
      publishPortfolioInvalidation(walletId, signature, eventType) {
        publishedPortfolioEvents.push(`${walletId}:${signature}:${eventType}`);
      },
    };

    const resolveMockUrl = (input: string | URL | Request): string => {
      if (input instanceof Request) {
        return input.url;
      }

      return input instanceof URL ? input.toString() : input;
    };

    const readMockBody = (body: RequestInit["body"] | undefined): string => {
      const parsed = z.string().safeParse(body);

      return parsed.success ? parsed.data : "{}";
    };

    const mockYieldFetch: YieldFetchFn = async (input, init) => {
      const url = resolveMockUrl(input);

      if (url.includes("/v1/yields/solana-sol-native-multivalidator-staking/validators")) {
        return Response.json({
          items: [
            {
              address: VALIDATOR_VOTE_A,
              name: "Helius Validator",
              rewardRate: { total: 0.078, rateType: "APY" },
              commission: 0,
              tvlUsd: "420000000",
              preferred: true,
            },
            {
              address: VALIDATOR_VOTE_B,
              name: "Jupiter Validator",
              rewardRate: { total: 0.075, rateType: "APY" },
              commission: 0.05,
              tvlUsd: "310000000",
              preferred: false,
            },
          ],
        });
      }

      if (url.endsWith("/v1/yields/solana-sol-native-multivalidator-staking")) {
        return Response.json({
          id: "solana-sol-native-multivalidator-staking",
          network: "solana",
          providerId: "solana-native",
          rewardRate: { total: 0.076, rateType: "APY" },
          statistics: { tvlUsd: "1250000000" },
          status: { enter: true, exit: true },
          metadata: { name: "Solana Native Staking", logoURI: "https://yield.xyz/sol.png" },
          mechanics: {
            type: "staking",
            requiresValidatorSelection: true,
            rewardSchedule: "epoch",
            rewardClaiming: "auto",
            cooldownPeriod: { seconds: 172_800 },
          },
          inputTokens: [
            {
              symbol: "SOL",
              name: "Solana",
              address: SOL_MINT,
              decimals: 9,
              network: "solana",
              logoURI: "https://yield.xyz/sol-token.png",
            },
          ],
        });
      }

      if (url.includes("/v1/yields/balances")) {
        return Response.json({
          items: [
            {
              yieldId: "solana-sol-native-multivalidator-staking",
              rewardRate: { total: 0.076, rateType: "APY" },
              balances: [
                {
                  type: "active",
                  amount: "2.5",
                  amountUsd: "450.25",
                  isEarning: true,
                  token: {
                    symbol: "SOL",
                    name: "Solana",
                    address: SOL_MINT,
                    decimals: 9,
                    network: "solana",
                  },
                  validator: { address: VALIDATOR_VOTE_A, name: "Helius Validator" },
                  pendingActions: [
                    {
                      intent: "claim",
                      type: "CLAIM_REWARDS",
                      passthrough: "cursor_claim_123",
                      amount: "0.042",
                    },
                  ],
                },
              ],
            },
          ],
        });
      }

      if (url.includes("/v1/yields?")) {
        yieldGetCalls += 1;
        lastYieldsQueryUrl = url;

        return Response.json({
          items: [
            {
              id: "solana-sol-native-multivalidator-staking",
              network: "solana",
              providerId: "solana-native",
              rewardRate: { total: 0.076, rateType: "APY" },
              statistics: { tvlUsd: "1250000000" },
              status: { enter: true, exit: true },
              metadata: { name: "Solana Native Staking", logoURI: "https://yield.xyz/sol.png" },
              mechanics: {
                type: "staking",
                requiresValidatorSelection: true,
                rewardSchedule: "epoch",
                rewardClaiming: "auto",
                cooldownPeriod: { seconds: 172_800 },
              },
              inputTokens: [
                {
                  symbol: "SOL",
                  name: "Solana",
                  address: SOL_MINT,
                  decimals: 9,
                  network: "solana",
                  logoURI: "https://yield.xyz/sol-token.png",
                },
              ],
            },
            {
              id: "solana-sol-marinade-liquid-staking",
              network: "solana",
              providerId: "marinade",
              rewardRate: { total: 0.081, rateType: "APY" },
              statistics: { tvlUsd: "640000000" },
              status: { enter: true, exit: true },
              metadata: { name: "Marinade Liquid Staking (mSOL)", logoURI: "https://yield.xyz/msol.png" },
              mechanics: {
                type: "liquid-staking",
                requiresValidatorSelection: false,
                rewardSchedule: "epoch",
                rewardClaiming: "auto",
              },
              inputTokens: [
                {
                  symbol: "SOL",
                  name: "Solana",
                  address: SOL_MINT,
                  decimals: 9,
                  network: "solana",
                },
              ],
            },
          ],
        });
      }

      if (url.includes("/v1/actions/enter")) {
        const parsedBody = z
          .object({ arguments: z.object({ validatorAddress: z.string().optional() }).optional() })
          .safeParse(JSON.parse(readMockBody(init?.body)));

        lastEnterValidator = parsedBody.success ? (parsedBody.data.arguments?.validatorAddress ?? "") : "";

        return Response.json(
          {
            id: "act_enter_stake",
            type: "ENTER",
            yieldId: "solana-sol-native-multivalidator-staking",
            amount: "1.25",
            transactions: [
              {
                id: "tx_enter_0",
                title: "Create Stake Account",
                status: "WAITING_FOR_SIGNATURE",
                type: "STAKE",
                stepIndex: 0,
                unsignedTransaction: VALID_TX_BASE64_A,
              },
              {
                id: "tx_enter_1",
                title: "Delegate Stake",
                status: "WAITING_FOR_SIGNATURE",
                type: "DELEGATE",
                stepIndex: 1,
                unsignedTransaction: VALID_TX_HEX_B,
              },
            ],
          },
          { status: 201 },
        );
      }

      if (url.includes("/v1/actions/exit")) {
        lastExitBody = readMockBody(init?.body);

        return Response.json(
          {
            id: "act_exit_stake",
            type: "EXIT",
            yieldId: "solana-sol-native-multivalidator-staking",
            amount: "1.0",
            transactions: [
              {
                id: "tx_exit_0",
                title: "Deactivate Stake",
                status: "WAITING_FOR_SIGNATURE",
                type: "UNSTAKE",
                stepIndex: 0,
                unsignedTransaction: VALID_TX_HEX_B,
              },
            ],
          },
          { status: 201 },
        );
      }

      if (url.includes("/v1/actions/manage")) {
        return Response.json(
          {
            id: "act_manage_claim",
            type: "MANAGE",
            yieldId: "solana-sol-native-multivalidator-staking",
            transactions: [
              {
                id: "tx_manage_0",
                title: "Claim Staking Rewards",
                status: "WAITING_FOR_SIGNATURE",
                type: "CLAIM_REWARDS",
                stepIndex: 0,
                unsignedTransaction: VALID_TX_BASE64_A,
              },
            ],
          },
          { status: 201 },
        );
      }

      if (url.includes("/v1/transactions/tx_enter_0/submit-hash")) {
        return Response.json({
          id: "tx_enter_0",
          status: "CONFIRMED",
          hash: VALID_SIG_BASE58,
        });
      }

      return Response.json({ error: "Not mocked" }, { status: 404 });
    };

    const gateway = new HttpYieldXyzGateway(config.yieldXyz, logger, mockYieldFetch);

    const yieldService = new YieldApplicationService({
      gateway,
      cache,
      walletEvents: mockWalletEvents,
      logger,
    });

    const solanaRpc = new HttpSolanaRpcUpstream(config.solanaRpc, logger);
    const heliusClient = new HeliusDasAndWebhookClient(config.solanaRpc, config.heliusWebhook, logger);
    const marketClient = new CoinGeckoAndJupiterMarketClient(config.coingecko, config.jupiter, logger);

    const portfolioService = new PortfolioApplicationService({
      holdingsGateway: heliusClient,
      priceGateway: marketClient,
      nftCollectionGateway: marketClient,
      historyGateway: heliusClient,
      domainResolver: new OnChainSnsDomainResolver(solanaRpc, logger),
      snapshotRepository: authStore,
      webhookRegistry: authStore,
      cache,
      clock,
      logger,
      profileRepository: authStore,
    });

    const marketService = new MarketDiscoveryApplicationService({
      gateway: marketClient,
      cache,
      logger,
    });

    const server = createApiServer({
      config,
      logger,
      checkReadiness: new CheckReadinessUseCase([]),
      phase1: {
        authService,
        referralService,
        accessTokenService,
        revocationStore: new InMemoryAccessTokenRevocationStore(clock),
        rateLimiter,
        idempotencyStore,
      },
      trading: {
        yieldService,
      },
    });

    try {
      const base = server.url.origin;
      const kp = createSignedKeypair();

      const chRes = await fetch(`${base}/api/v1/auth/challenge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ publicKey: kp.publicKey }),
      });

      const chBody = authChallengeEnvelopeSchema.parse(await chRes.json());

      const regRes = await fetch(`${base}/api/v1/wallet/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          publicKey: kp.publicKey,
          nonce: chBody.challenge.nonce,
          signature: kp.signMessage(chBody.challenge.message),
          username: "yieldtrader1",
        }),
      });

      const regBody = registerEnvelopeSchema.parse(await regRes.json());
      const jwt = regBody.accessToken;

      const authHeaders = {
        authorization: `Bearer ${jwt}`,
        "content-type": "application/json",
      };

      // Unauthenticated requests are denied (A01)
      const unauthRes = await fetch(`${base}/api/v1/yield/opportunities`);
      expect(unauthRes.status).toBe(401);

      // List opportunities (and verify caching on 2nd call)
      const oppsRes1 = await fetch(`${base}/api/v1/yield/opportunities?limit=10`, { headers: authHeaders });
      expect(oppsRes1.status).toBe(200);
      const oppsBody = opportunitiesEnvelopeSchema.parse(await oppsRes1.json());
      expect(oppsBody.data.length).toBe(2);
      expect(oppsBody.data[0]?.apyPct).toBe(7.6);
      expect(yieldGetCalls).toBe(1);

      const oppsRes2 = await fetch(`${base}/api/v1/yield/opportunities?limit=10`, { headers: authHeaders });
      expect(oppsRes2.status).toBe(200);
      expect(yieldGetCalls).toBe(1);

      // Validators
      const valRes = await fetch(
        `${base}/api/v1/yield/opportunities/solana-sol-native-multivalidator-staking/validators`,
        { headers: authHeaders },
      );

      expect(valRes.status).toBe(200);
      const valBody = validatorsEnvelopeSchema.parse(await valRes.json());
      expect(valBody.data[0]?.address).toBe(VALIDATOR_VOTE_A);

      // Positions
      const posRes = await fetch(`${base}/api/v1/yield/positions`, { headers: authHeaders });
      expect(posRes.status).toBe(200);
      const posBody = positionsEnvelopeSchema.parse(await posRes.json());
      expect(posBody.data.length).toBe(1);
      expect(posBody.data[0]?.yieldName).toBe("Solana Native Staking");
      expect(posBody.data[0]?.pendingActions[0]?.type).toBe("CLAIM_REWARDS");

      // Enter without validatorAddress auto-selects top preferred validator
      const enterRes = await fetch(`${base}/api/v1/yield/actions/enter`, {
        method: "POST",
        headers: { ...authHeaders, "idempotency-key": "yield-enter-key-01" },
        body: JSON.stringify({
          yieldId: "solana-sol-native-multivalidator-staking",
          amount: "1.25",
        }),
      });

      expect(enterRes.status).toBe(200);
      const enterBody = actionEnvelopeSchema.parse(await enterRes.json());
      expect(lastEnterValidator).toBe(VALIDATOR_VOTE_A);
      expect(enterBody.data.transactions.length).toBe(2);
      expect(enterBody.data.transactions[1]?.unsignedTransactionBase64).toBe(VALID_TX_BASE64_B);

      // Idempotency payload mismatch returns 409 (A06)
      const conflictRes = await fetch(`${base}/api/v1/yield/actions/enter`, {
        method: "POST",
        headers: { ...authHeaders, "idempotency-key": "yield-enter-key-01" },
        body: JSON.stringify({
          yieldId: "solana-sol-native-multivalidator-staking",
          amount: "9.99",
        }),
      });

      expect(conflictRes.status).toBe(409);

      // Exit without amount/validatorAddress auto-resolves active position + forwards useInstantExecution
      const exitRes = await fetch(`${base}/api/v1/yield/actions/exit`, {
        method: "POST",
        headers: { ...authHeaders, "idempotency-key": "yield-exit-key-01" },
        body: JSON.stringify({
          yieldId: "solana-sol-native-multivalidator-staking",
          useInstantExecution: true,
        }),
      });

      expect(exitRes.status).toBe(200);
      const exitBody = actionEnvelopeSchema.parse(await exitRes.json());
      expect(exitBody.data.transactions[0]?.unsignedTransactionBase64).toBe(VALID_TX_BASE64_B);
      expect(lastExitBody).toContain('"amount":"2.5"');
      expect(lastExitBody).toContain(`"validatorAddress":"${VALIDATOR_VOTE_A}"`);
      expect(lastExitBody).toContain('"useInstantExecution":true');

      // liquid-staking normalizes to upstream official type=liquid_staking
      const liqRes = await fetch(`${base}/api/v1/yield/opportunities?type=liquid-staking&limit=5`, {
        headers: authHeaders,
      });

      expect(liqRes.status).toBe(200);
      expect(lastYieldsQueryUrl).toContain("type=liquid_staking");

      const manageRes = await fetch(`${base}/api/v1/yield/actions/manage`, {
        method: "POST",
        headers: { ...authHeaders, "idempotency-key": "yield-manage-key-01" },
        body: JSON.stringify({
          yieldId: "solana-sol-native-multivalidator-staking",
          action: "CLAIM_REWARDS",
          passthrough: "cursor_claim_123",
        }),
      });

      expect(manageRes.status).toBe(200);

      // Submit signature hash & verify portfolio event
      const hashRes = await fetch(`${base}/api/v1/yield/transactions/tx_enter_0/submit-hash`, {
        method: "PUT",
        headers: { ...authHeaders, "idempotency-key": "yield-hash-key-01" },
        body: JSON.stringify({ hash: VALID_SIG_BASE58 }),
      });

      expect(hashRes.status).toBe(200);
      const hashBody = submitHashEnvelopeSchema.parse(await hashRes.json());
      expect(hashBody.data.status).toBe("CONFIRMED");
      expect(publishedPortfolioEvents.length).toBe(1);

      // Shared 48 AI Tools & Live Voice ToolKit Parity
      const preliminaryCards: OtakuCardContract[] = [];
      const loadingEvents: CardLoadingContract[] = [];
      const proposals: AssistantTxProposal[] = [];

      const aiDeps = {
        walletId: "wal_yield_1",
        publicKey: kp.publicKey,
        memoryRepository: new InMemoryAiMemoryRepository(),
        portfolioService,
        marketService,
        tokenIntelligence: createTestTokenIntelligence(),
        yieldService,
        rateLimiter,
        onCardLoading: (loading: CardLoadingContract) => loadingEvents.push(loading),
        onPreliminaryCard: (card: OtakuCardContract) => preliminaryCards.push(card),
        onTransactionProposal: (proposal: AssistantTxProposal) => proposals.push(proposal),
        clock,
        logger,
      };

      const tools = createOtakuAiTools(aiDeps);
      expect(Object.keys(tools).length).toBe(48);

      const executors = createOtakuToolExecutors(aiDeps);
      const oppsToolRes = await executors.getSolanaYields({ type: null, token: null, limit: 5 });
      expect(oppsToolRes.ok).toBe(true);
      expect(preliminaryCards.some((card) => card.type === "yield_opportunities")).toBe(true);

      const posToolRes = await executors.getMyYieldPositions({ yieldId: null });
      expect(posToolRes.ok).toBe(true);
      expect(preliminaryCards.some((card) => card.type === "yield_positions")).toBe(true);

      const enterToolRes = await executors.prepareEnterYield({
        yieldId: "solana-sol-native-multivalidator-staking",
        amount: "1.25",
        validatorAddress: null,
      });

      expect(enterToolRes.ok).toBe(true);
      expect(proposals.length).toBe(2);
      expect(proposals[0]?.submitMode).toBe("yield_xyz_rpc");
      expect(proposals[0]?.yieldMeta?.stepIndex).toBe(0);
      expect(proposals[0]?.yieldMeta?.totalSteps).toBe(2);
      expect(proposals[1]?.yieldMeta?.stepIndex).toBe(1);
      expect(proposals[1]?.transactionBase64).toBe(VALID_TX_BASE64_B);

      const voiceKit = createOtakuVoiceToolKit(aiDeps);
      expect(voiceKit.definitions.length).toBe(48);

      const voiceEnter = await voiceKit.execute(
        "prepareEnterYield",
        JSON.stringify({
          yieldId: "solana-sol-native-multivalidator-staking",
          amount: "0.75",
        }),
      );

      expect(voiceEnter.ok).toBe(true);
      expect(voiceEnter.outputJson).not.toContain(VALID_TX_BASE64_A);
      expect(voiceEnter.txProposals?.length).toBe(2);
      expect(voiceEnter.txProposals?.[0]?.yieldMeta?.transactionId).toBe("tx_enter_0");
      expect(voiceEnter.txProposals?.[1]?.yieldMeta?.transactionId).toBe("tx_enter_1");
      expect(loadingEvents.length).toBeGreaterThan(0);
    } finally {
      await server.stop();
    }
  });
});
