import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { AuthApplicationService } from "@/application/auth/authUseCases.ts";
import { CheckReadinessUseCase } from "@/application/health/checkReadiness.ts";
import { PerpsApplicationService } from "@/application/perps/perpsUseCases.ts";
import { PredictionMarketApplicationService } from "@/application/prediction/predictionUseCases.ts";
import { ReferralApplicationService } from "@/application/referral/referralUseCases.ts";
import { SwapApplicationService } from "@/application/swap/swapUseCases.ts";
import { parseEnvironment } from "@/config/environment.ts";
import { HttpJupiterPredictionGateway } from "@/infrastructure/jupiter/jupiterPredictionClient.ts";
import { HttpJupiterSwapGateway } from "@/infrastructure/jupiter/jupiterSwapClient.ts";
import { StructuredJsonLogger } from "@/infrastructure/logging/structuredLogger.ts";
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
import { HttpPhoenixPerpsGateway } from "@/infrastructure/phoenix/phoenixPerpsClient.ts";
import { encodeBase58 } from "@/security/base58.ts";
import { WebCryptoEd25519Verifier } from "@/security/ed25519Verifier.ts";
import { JwtAccessService } from "@/security/jwtService.ts";
import { CryptoTokenMaterialGenerator } from "@/security/tokenGenerator.ts";
import { ok } from "@/shared/result.ts";
import { createApiServer } from "@/transport/http/createApiServer.ts";

const SOL_MINT = "So11111111111111111111111111111111111111112";

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const authEnvelopeSchema = z.object({
  success: z.literal(true),
  accessToken: z.string(),
  wallet: z.object({ id: z.string(), publicKey: z.string() }),
});

const challengeSchema = z.object({
  success: z.literal(true),
  challenge: z.object({ nonce: z.string(), message: z.string() }),
});

async function registerWallet(baseUrl: URL) {
  const keyPair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);

  if (!("publicKey" in keyPair)) {
    throw new Error("Expected Ed25519 key pair");
  }

  const publicKey = encodeBase58(new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey)));

  const challengeRes = await fetch(new URL("/api/v1/auth/challenge", baseUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ publicKey }),
  });

  const challenge = challengeSchema.parse(await challengeRes.json()).challenge;

  const sigBytes = new Uint8Array(
    await crypto.subtle.sign({ name: "Ed25519" }, keyPair.privateKey, new TextEncoder().encode(challenge.message)),
  );

  const registerRes = await fetch(new URL("/api/v1/wallet/register", baseUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ publicKey, signature: encodeBase58(sigBytes), nonce: challenge.nonce }),
  });

  return authEnvelopeSchema.parse(await registerRes.json());
}

function startTradingHarness() {
  const capturedJupiterRequests: { readonly path: string; readonly search: string; readonly body: string }[] = [];
  const capturedPhoenixRequests: { readonly path: string; readonly search: string; readonly body: string }[] = [];
  const publishedEvents: string[] = [];

  const mockJupiter = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      const body = request.method === "GET" ? "" : await request.text();

      capturedJupiterRequests.push({ path: url.pathname, search: url.search, body });

      if (url.pathname === "/swap/v2/order") {
        const taker = url.searchParams.get("taker");

        return Response.json({
          inputMint: url.searchParams.get("inputMint"),
          outputMint: url.searchParams.get("outputMint"),
          inAmount: url.searchParams.get("amount"),
          outAmount: "185400000",
          priceImpactPct: "0.02",
          slippageBps: 50,
          requestId: "jup_req_001",
          transaction: taker === null ? null : "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        });
      }

      if (url.pathname === "/swap/v2/execute") {
        return Response.json({ status: "Success", signature: "5SwapSigVerified111111111111111111111111" });
      }

      if (url.pathname === "/prediction/v1/events") {
        return Response.json({ data: [{ eventId: "evt_btc_100k", title: "BTC > $100k?" }] });
      }

      if (url.pathname === "/prediction/v1/events/mkt_direct_1") {
        return new Response("not found", { status: 404 });
      }

      if (url.pathname === "/prediction/v1/markets/mkt_direct_1") {
        return Response.json({ marketId: "mkt_direct_1", yesPrice: "0.62" });
      }

      if (url.pathname === "/prediction/v1/positions") {
        return Response.json([{ positionPubkey: SOL_MINT, owner: url.searchParams.get("ownerPubkey") }]);
      }

      if (url.pathname === "/prediction/v1/orders") {
        return Response.json({
          orderId: "pred_ord_1",
          transaction: "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
          execution: { context: { orderRef: "ctx_1" } },
        });
      }

      if (url.pathname === "/prediction/v1/execute") {
        return Response.json({ signature: "5PredSigVerified111111111111111111111111", status: "confirmed" });
      }

      if (url.pathname.startsWith("/prediction/v1/positions/")) {
        return Response.json({ transaction: "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" });
      }

      return new Response("not found", { status: 404 });
    },
  });

  const mockPhoenix = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      const body = request.method === "GET" ? "" : await request.text();

      capturedPhoenixRequests.push({ path: url.pathname, search: url.search, body });

      if (url.pathname === "/v1/view/exchange/markets") {
        return Response.json([{ symbol: "SOL-USD", status: "active" }]);
      }

      if (url.pathname === "/v1/market/stats/latest") {
        return Response.json([{ symbol: "SOL-USD", markPrice: "190.50" }]);
      }

      if (url.pathname.startsWith("/v1/view/orderbook/")) {
        return Response.json({ bids: [["190.40", "10"]], asks: [["190.60", "8"]] });
      }

      if (url.pathname.startsWith("/v1/candles_v2/")) {
        return Response.json({
          symbol: "SOL",
          timeframe: url.searchParams.get("timeframe") ?? "15m",
          bars: [
            {
              time: 1700000000000,
              open: 189.0,
              high: 192.0,
              low: 188.5,
              close: 190.5,
              isFinal: true,
            },
          ],
          page: { hasMore: false },
        });
      }

      if (url.pathname.startsWith("/v1/funding/overview/")) {
        return Response.json({ symbol: "SOL-USD", fundingRate: "0.0001" });
      }

      if (url.pathname.startsWith("/v1/trader/state/")) {
        return Response.json({ equityUsdc: "1250.00", positions: [] });
      }

      if (url.pathname.startsWith("/v1/users/")) {
        return Response.json({ data: [], hasMore: false });
      }

      if (url.pathname === "/v1/exchange/send-register-ixs") {
        return Response.json({ signature: "5PhoenixRegSig11111111111111111111111111" });
      }

      return Response.json({ transaction: "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" });
    },
  });

  const configResult = parseEnvironment({
    APP_ENV: "test",
    PORT: "0",
    HOST: "127.0.0.1",
    PUBLIC_BASE_URL: "http://127.0.0.1:3000",
    JUPITER_API_BASE_URL: mockJupiter.url.href,
    JUPITER_API_KEY: "test_jup_key",
    PHOENIX_API_BASE_URL: mockPhoenix.url.href,
    JWT_ACCESS_SECRET: "trading_jwt_secret_minimum_32_characters_long_key",
    RPC_TOKEN_SECRET: "trading_rpc_secret_minimum_32_characters_long_key",
    SOLANA_WEBHOOK_SECRET: "trading_sol_secret_minimum_32_characters_long_key",
  });

  if (!configResult.ok) {
    throw configResult.error;
  }

  const config = configResult.value;
  const clock = new ManualClock();
  const cache = new InMemoryKeyValueCache(clock);
  const store = new InMemoryWalletAndReferralStore();
  const revocationStore = new InMemoryAccessTokenRevocationStore(clock);

  const accessTokenService = new JwtAccessService(
    {
      secret: config.jwtAccessSecret,
      issuer: config.jwtIssuer,
      audience: config.jwtAudience,
      ttlSeconds: config.accessTokenTtlSeconds,
    },
    clock,
  );

  const eventPublisher = {
    publishPortfolioInvalidation(walletId: string, signature: string, eventType: string) {
      publishedEvents.push(`${walletId}:${eventType}:${signature}`);
    },
  };

  const authService = new AuthApplicationService({
    policy: {
      siwsDomain: config.siwsDomain,
      publicBaseUrl: config.publicBaseUrl,
      challengeTtlSeconds: config.challengeTtlSeconds,
      refreshTokenTtlSeconds: config.refreshTokenTtlSeconds,
    },
    clock,
    nonceStore: new InMemoryChallengeNonceStore(clock),
    revocationStore,
    walletRepository: store,
    signatureVerifier: new WebCryptoEd25519Verifier(),
    accessTokenService,
    tokenMaterial: new CryptoTokenMaterialGenerator(),
    auditSink: { onAuthFailure() {}, onRefreshTokenReuseDetected() {} },
  });

  const server = createApiServer({
    config,
    logger: new StructuredJsonLogger(() => {}),
    checkReadiness: new CheckReadinessUseCase([]),
    phase1: {
      authService,
      referralService: new ReferralApplicationService({ referralRepository: store, cache }),
      accessTokenService,
      revocationStore,
      rateLimiter: new InMemoryRateLimiter(clock),
      idempotencyStore: new InMemoryIdempotencyStore(clock),
    },
    trading: {
      swapService: new SwapApplicationService({
        jupiterGateway: new HttpJupiterSwapGateway(config.jupiter),
        transactionBroadcaster: {
          async broadcastSignedTransaction() {
            return ok("5DirectTransferSig11111111111111111111111");
          },
        },
        cache,
        eventPublisher,
      }),
      predictionService: new PredictionMarketApplicationService({
        gateway: new HttpJupiterPredictionGateway(config.jupiter),
        cache,
        eventPublisher,
      }),
      perpsService: new PerpsApplicationService({
        gateway: new HttpPhoenixPerpsGateway(config.phoenix),
        cache,
        eventPublisher,
      }),
    },
  });

  return {
    server,
    capturedJupiterRequests,
    capturedPhoenixRequests,
    publishedEvents,
    async stopAll() {
      await server.stop(true);
      await mockJupiter.stop(true);
      await mockPhoenix.stop(true);
    },
  };
}

describe("Jupiter Swap v2, Jupiter Prediction v1 & Phoenix Trade Perpetuals E2E", () => {
  test("quotes, builds with JWT taker, and executes Jupiter v2 swaps & direct transfers idempotently", async () => {
    const harness = startTradingHarness();

    try {
      const user = await registerWallet(harness.server.url);

      const quoteRes = await fetch(new URL("/api/v1/token/quote", harness.server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${user.accessToken}` },
        body: JSON.stringify({ inputMint: SOL_MINT, outputMint: USDC_MINT, amount: 1_000_000_000 }),
      });

      expect(quoteRes.status).toBe(200);

      const quoteBody = z
        .object({
          success: z.literal(true),
          data: z.object({
            outAmount: z.number(),
            quoteResponse: z.object({ inputMint: z.string(), outputMint: z.string(), inAmount: z.string() }),
          }),
        })
        .parse(await quoteRes.json());

      expect(quoteBody.data.outAmount).toBe(185_400_000);

      const swapBuildRes = await fetch(new URL("/api/v1/token/swap", harness.server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${user.accessToken}` },
        body: JSON.stringify({ quoteResponse: quoteBody.data.quoteResponse, gasless: false }),
      });

      expect(swapBuildRes.status).toBe(200);

      const built = z
        .object({ swapTransaction: z.string(), jupiterRequestId: z.string() })
        .parse(await swapBuildRes.json());

      expect(
        harness.capturedJupiterRequests.some(
          (req) => req.path === "/swap/v2/order" && req.search.includes(`taker=${user.wallet.publicKey}`),
        ),
      ).toBe(true);

      const submitHeaders = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${user.accessToken}`,
        "Idempotency-Key": "idem_swap_submit_0001",
      };

      const submit1 = await fetch(new URL("/api/v1/token/submit-transaction", harness.server.url), {
        method: "POST",
        headers: submitHeaders,
        body: JSON.stringify({
          signedTransaction: built.swapTransaction,
          jupiterRequestId: built.jupiterRequestId,
        }),
      });

      expect(submit1.status).toBe(200);

      const submitReplay = await fetch(new URL("/api/v1/token/submit-transaction", harness.server.url), {
        method: "POST",
        headers: submitHeaders,
        body: JSON.stringify({
          signedTransaction: built.swapTransaction,
          jupiterRequestId: built.jupiterRequestId,
        }),
      });

      expect(submitReplay.headers.get("x-idempotent-replay")).toBe("true");

      const directTx = await fetch(new URL("/api/v1/token/submit-transaction", harness.server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${user.accessToken}` },
        body: JSON.stringify({ signedTransaction: built.swapTransaction }),
      });

      expect(directTx.status).toBe(200);
      expect(harness.publishedEvents.length).toBe(2);
    } finally {
      await harness.stopAll();
    }
  });

  test("lists prediction markets, enforces JWT ownerPubkey on positions/orders, executes, closes, and claims", async () => {
    const harness = startTradingHarness();

    try {
      const user = await registerWallet(harness.server.url);
      const authHeader = { Authorization: `Bearer ${user.accessToken}` };

      const listRes = await fetch(new URL("/api/v1/prediction-markets?filter=live", harness.server.url), {
        headers: authHeader,
      });

      expect(listRes.status).toBe(200);

      const marketRes = await fetch(new URL("/api/v1/prediction-markets/mkt_direct_1", harness.server.url), {
        headers: authHeader,
      });

      expect(marketRes.status).toBe(200);

      const posRes = await fetch(
        new URL("/api/v1/prediction-markets/positions?wallet=SpoofedOtherWallet111111111111111111111", harness.server.url),
        { headers: authHeader },
      );

      expect(posRes.status).toBe(200);
      expect(
        harness.capturedJupiterRequests.some(
          (req) =>
            req.path === "/prediction/v1/positions" &&
            req.search.includes(`ownerPubkey=${user.wallet.publicKey}`),
        ),
      ).toBe(true);

      const orderRes = await fetch(new URL("/api/v1/prediction-markets/orders", harness.server.url), {
        method: "POST",
        headers: { ...authHeader, "Content-Type": "application/json" },
        body: JSON.stringify({
          marketId: "mkt_direct_1",
          isYes: true,
          isBuy: true,
          depositAmount: "5000000",
        }),
      });

      expect(orderRes.status).toBe(200);

      // Mobile quote -> build flow + cross-wallet quoteId IDOR guard (OWASP A01)
      const quoteRes = await fetch(
        new URL("/api/v1/prediction-markets/orders/quote", harness.server.url),
        {
          method: "POST",
          headers: { ...authHeader, "Content-Type": "application/json" },
          body: JSON.stringify({
            marketId: "mkt_direct_1",
            side: "yes",
            amountUsdc: "10.5",
          }),
        },
      );

      expect(quoteRes.status).toBe(200);

      const quotedBody = z
        .object({
          success: z.literal(true),
          data: z.object({ quoteId: z.string(), marketId: z.literal("mkt_direct_1"), side: z.literal("yes") }),
        })
        .parse(await quoteRes.json());

      const buildRes = await fetch(
        new URL("/api/v1/prediction-markets/orders/build", harness.server.url),
        {
          method: "POST",
          headers: { ...authHeader, "Content-Type": "application/json" },
          body: JSON.stringify({ quoteId: quotedBody.data.quoteId, maxSlippageBps: 100 }),
        },
      );

      expect(buildRes.status).toBe(200);

      const builtBody = z
        .object({
          success: z.literal(true),
          data: z.object({
            orderId: z.string(),
            quoteId: z.literal(quotedBody.data.quoteId),
            wallet: z.literal(user.wallet.publicKey),
            transaction: z.string(),
          }),
        })
        .parse(await buildRes.json());

      expect(builtBody.data.transaction.length).toBeGreaterThan(8);

      const otherUser = await registerWallet(harness.server.url);

      const idorBuildRes = await fetch(
        new URL("/api/v1/prediction-markets/orders/build", harness.server.url),
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${otherUser.accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ quoteId: quotedBody.data.quoteId }),
        },
      );

      expect(idorBuildRes.status).toBe(404);

      const execRes = await fetch(new URL("/api/v1/prediction-markets/orders/submit", harness.server.url), {
        method: "POST",
        headers: { ...authHeader, "Content-Type": "application/json", "Idempotency-Key": "idem_pred_exec_01" },
        body: JSON.stringify({
          signedTransaction: "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
          executionContext: { orderRef: "ctx_1" },
        }),
      });

      expect(execRes.status).toBe(200);

      const closeRes = await fetch(
        new URL(`/api/v1/prediction-markets/positions/${SOL_MINT}/close`, harness.server.url),
        { method: "POST", headers: authHeader },
      );

      const claimRes = await fetch(
        new URL(`/api/v1/prediction-markets/positions/${SOL_MINT}/claim`, harness.server.url),
        { method: "POST", headers: authHeader },
      );

      expect(closeRes.status).toBe(200);
      expect(claimRes.status).toBe(200);
    } finally {
      await harness.stopAll();
    }
  });

  test("serves Phoenix perpetual markets, orderbooks, candles, funding, trader state, onboarding, and order builders", async () => {
    const harness = startTradingHarness();

    try {
      const user = await registerWallet(harness.server.url);
      const headers = { Authorization: `Bearer ${user.accessToken}`, "Content-Type": "application/json" };

      expect((await fetch(new URL("/api/v1/perps/markets", harness.server.url), { headers })).status).toBe(200);
      expect(
        (await fetch(new URL("/api/v1/perps/markets/SOL-USD/orderbook", harness.server.url), { headers })).status,
      ).toBe(200);
      expect(
        (await fetch(new URL("/api/v1/perps/markets/SOL-USD/candles?timeframe=15m&limit=50", harness.server.url), { headers })).status,
      ).toBe(200);

      const candleReq = harness.capturedPhoenixRequests.find((req) =>
        req.path.startsWith("/v1/candles_v2/"),
      );

      const candleSearch = new URLSearchParams(candleReq?.search ?? "");

      expect(candleSearch.get("timeframe")).toBe("15m");
      expect(candleSearch.get("limit")).toBe("50");
      expect(candleSearch.get("includePartial")).toBe("true");
      expect(Number(candleSearch.get("from"))).toBeGreaterThan(0);
      expect(Number(candleSearch.get("to"))).toBeGreaterThan(Number(candleSearch.get("from")));
      expect(
        (await fetch(new URL("/api/v1/perps/markets/SOL-USD/funding", harness.server.url), { headers })).status,
      ).toBe(200);
      expect((await fetch(new URL("/api/v1/perps/trader/state", harness.server.url), { headers })).status).toBe(200);
      expect((await fetch(new URL("/api/v1/perps/trader/orders", harness.server.url), { headers })).status).toBe(200);

      const regBuild = await fetch(new URL("/api/v1/perps/register/build", harness.server.url), {
        method: "POST",
        headers,
        body: JSON.stringify({ maxPositions: 8 }),
      });

      const regSubmit = await fetch(new URL("/api/v1/perps/register/submit", harness.server.url), {
        method: "POST",
        headers: { ...headers, "Idempotency-Key": "idem_phoenix_reg_01" },
        body: JSON.stringify({ transaction: "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }),
      });

      expect(regBuild.status).toBe(200);
      expect(regSubmit.status).toBe(200);

      const mktOrder = await fetch(new URL("/api/v1/perps/orders/market", harness.server.url), {
        method: "POST",
        headers: { ...headers, "Idempotency-Key": "idem_phoenix_mkt_01" },
        body: JSON.stringify({ symbol: "SOL-USD", side: "bid", size: "1.5", leverage: 5 }),
      });

      const lmtOrder = await fetch(new URL("/api/v1/perps/orders/limit", harness.server.url), {
        method: "POST",
        headers: { ...headers, "Idempotency-Key": "idem_phoenix_lmt_01" },
        body: JSON.stringify({ symbol: "SOL-USD", side: "ask", price: "210.00", size: "1.5", postOnly: true }),
      });

      const slOrder = await fetch(new URL("/api/v1/perps/orders/stop-loss", harness.server.url), {
        method: "POST",
        headers: { ...headers, "Idempotency-Key": "idem_phoenix_sl_01" },
        body: JSON.stringify({ symbol: "SOL-USD", side: "ask", triggerPrice: "175.00", size: "1.5" }),
      });

      const cancelOrder = await fetch(new URL("/api/v1/perps/orders/cancel", harness.server.url), {
        method: "POST",
        headers: { ...headers, "Idempotency-Key": "idem_phoenix_can_01" },
        body: JSON.stringify({ symbol: "SOL-USD", orderId: "cond_123" }),
      });

      expect(mktOrder.status).toBe(200);
      expect(lmtOrder.status).toBe(200);
      expect(slOrder.status).toBe(200);
      expect(cancelOrder.status).toBe(200);

      const marketBuildReq = harness.capturedPhoenixRequests.find(
        (req) => req.path === "/v1/ix/place-isolated-market-order",
      );

      expect(marketBuildReq?.body.includes(user.wallet.publicKey)).toBe(true);
    } finally {
      await harness.stopAll();
    }
  });
});
