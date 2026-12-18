import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { createAutonomousAgentTools } from "@/application/agents/createAutonomousAgentTools.ts";
import { MarketDiscoveryApplicationService } from "@/application/market/marketUseCases.ts";
import { PerpsApplicationService } from "@/application/perps/perpsUseCases.ts";
import { PortfolioApplicationService } from "@/application/portfolio/portfolioUseCases.ts";
import { PredictionMarketApplicationService } from "@/application/prediction/predictionUseCases.ts";
import { SwapApplicationService } from "@/application/swap/swapUseCases.ts";
import { parseEnvironment } from "@/config/environment.ts";
import type { AutonomousAgent } from "@/domain/agents/ports.ts";
import { CoinGeckoHeliusTokenIntelligenceClient } from "@/infrastructure/ai/coingeckoHeliusTokenIntelligenceClient.ts";
import { HttpDeepSeekWebResearchClient } from "@/infrastructure/ai/deepSeekWebResearchClient.ts";
import { HttpJupiterPredictionGateway } from "@/infrastructure/jupiter/jupiterPredictionClient.ts";
import { HttpJupiterSwapGateway } from "@/infrastructure/jupiter/jupiterSwapClient.ts";
import { StructuredJsonLogger } from "@/infrastructure/logging/structuredLogger.ts";
import { CoinGeckoAndJupiterMarketClient } from "@/infrastructure/market/coingeckoAndJupiterMarketClient.ts";
import {
  FakeAgentWalletGateway,
  InMemoryAgentRepository,
  InMemoryAgentSignalQueue,
} from "@/infrastructure/memory/inMemoryAgentStores.ts";
import { InMemoryWalletAndReferralStore } from "@/infrastructure/memory/inMemoryAuthAndReferralRepositories.ts";
import { InMemoryPushNotificationQueue } from "@/infrastructure/memory/inMemoryDappAndPushStores.ts";
import { InMemoryKeyValueCache, ManualClock } from "@/infrastructure/memory/inMemoryStores.ts";
import { HttpPhoenixPerpsGateway } from "@/infrastructure/phoenix/phoenixPerpsClient.ts";
import { HeliusDasAndWebhookClient } from "@/infrastructure/solana/heliusDasAndWebhookClient.ts";
import { HttpSolanaRpcUpstream } from "@/infrastructure/solana/httpSolanaRpcUpstream.ts";
import { OnChainSnsDomainResolver } from "@/infrastructure/solana/snsDomainResolver.ts";
import { encodeBase58 } from "@/security/base58.ts";
import { ok } from "@/shared/result.ts";

const SAMPLE_TX_BASE64 = Buffer.from(new Uint8Array(96).fill(7)).toString("base64");

const OWNER_PUBKEY = encodeBase58(new Uint8Array(32).fill(11));

const AGENT_CDP_PUBKEY = encodeBase58(new Uint8Array(32).fill(22));

const PREDICTION_POSITION_PUBKEY = encodeBase58(new Uint8Array(32).fill(33));

function createMockUpstreamServer() {
  let deepSeekSearchCalls = 0;
  let deepSeekFetchCalls = 0;
  let phoenixRegistered = false;
  let phoenixRegisterSubmits = 0;
  let phoenixMarketOrders = 0;
  let phoenixStopLosses = 0;
  let phoenixLimitOrders = 0;
  let phoenixCancels = 0;
  let predictionOrders = 0;
  let predictionExecutes = 0;
  let predictionClaims = 0;

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);

      if (request.method === "POST" && url.pathname === "/v1/tools/search") {
        const auth = request.headers.get("authorization");

        if (auth !== "Bearer ds_live_test_key_001") {
          return Response.json({ error: { message: "Unauthorized" } }, { status: 401 });
        }

        deepSeekSearchCalls += 1;

        return Response.json({
          results: [
            {
              rerank_score: 2.6,
              title: "Spot Bitcoin ETF Inflows Surge Past $600M",
              url: "https://example.com/btc-etf-inflows",
              snippet: "Institutional Bitcoin ETF inflows accelerated sharply today.",
              summary: "US spot BTC ETFs logged $600M net inflows led by IBIT.",
              content: "Full article content about BTC ETF flows.",
              site_name: "Macro Wire",
              site_icon: null,
              date: "2026-12-18T12:00:00Z",
              authority: 4,
            },
          ],
        });
      }

      if (request.method === "POST" && url.pathname === "/v1/tools/fetch") {
        const auth = request.headers.get("authorization");

        if (auth !== "Bearer ds_live_test_key_001") {
          return Response.json({ error: { message: "Unauthorized" } }, { status: 401 });
        }

        deepSeekFetchCalls += 1;

        return Response.json({
          title: "Spot Bitcoin ETF Inflows Surge Past $600M",
          content: "# BTC ETF Inflows\n\nInstitutional demand pushed BTC above $100,000.",
        });
      }

      if (request.method === "GET" && url.pathname === "/v1/view/orderbook/BTC") {
        return Response.json({
          symbol: "BTC",
          markPrice: 100_000,
          bids: [[99_990, 5]],
          asks: [[100_010, 5]],
        });
      }

      if (request.method === "GET" && url.pathname === "/v1/funding/overview/BTC") {
        return Response.json({ symbol: "BTC", fundingRate: 0.0001 });
      }

      if (request.method === "GET" && url.pathname === "/v1/candles_v2/BTC") {
        return Response.json({ candles: [{ open: 99_000, high: 100_500, low: 98_800, close: 100_000 }] });
      }

      if (request.method === "GET" && url.pathname.startsWith("/v1/trader/state/")) {
        return Response.json({
          registered: phoenixRegistered,
          traderState: phoenixRegistered ? { equityUsd: 500 } : null,
        });
      }

      if (request.method === "GET" && url.pathname.includes("/orders_v2")) {
        return Response.json({ orders: [] });
      }

      if (request.method === "POST" && url.pathname === "/v1/exchange/build-register-ixs") {
        return Response.json({ transaction: SAMPLE_TX_BASE64 });
      }

      if (request.method === "POST" && url.pathname === "/v1/exchange/send-register-ixs") {
        phoenixRegistered = true;
        phoenixRegisterSubmits += 1;

        return Response.json({ signature: encodeBase58(new Uint8Array(64).fill(41)) });
      }

      if (request.method === "POST" && url.pathname === "/v1/ix/place-isolated-market-order") {
        phoenixMarketOrders += 1;

        return Response.json({ transaction: SAMPLE_TX_BASE64 });
      }

      if (request.method === "POST" && url.pathname === "/v1/ix/place-stop-loss-order") {
        phoenixStopLosses += 1;

        return Response.json({ transaction: SAMPLE_TX_BASE64 });
      }

      if (request.method === "POST" && url.pathname === "/v1/ix/place-isolated-limit-order") {
        phoenixLimitOrders += 1;

        return Response.json({ transaction: SAMPLE_TX_BASE64 });
      }

      if (request.method === "POST" && url.pathname === "/v1/ix/cancel-conditional-order") {
        phoenixCancels += 1;

        return Response.json({ transaction: SAMPLE_TX_BASE64 });
      }

      if (request.method === "POST" && url.pathname === "/prediction/v1/orders") {
        predictionOrders += 1;

        return Response.json({
          transaction: SAMPLE_TX_BASE64,
          order: { pubkey: "pred_order_001" },
        });
      }

      if (request.method === "POST" && url.pathname === "/prediction/v1/execute") {
        predictionExecutes += 1;

        return Response.json({ signature: encodeBase58(new Uint8Array(64).fill(51)) });
      }

      if (
        request.method === "POST" &&
        url.pathname === `/prediction/v1/positions/${PREDICTION_POSITION_PUBKEY}/claim`
      ) {
        predictionClaims += 1;

        return Response.json({ transaction: SAMPLE_TX_BASE64 });
      }

      if (request.method === "GET" && url.pathname === "/prediction/v1/positions") {
        return Response.json({ data: [{ pubkey: PREDICTION_POSITION_PUBKEY, claimable: true }] });
      }

      return Response.json({ error: "unhandled_mock_route", path: url.pathname }, { status: 404 });
    },
  });

  return {
    server,
    baseUrl: server.url.href.replace(/\/$/u, ""),
    getCounts: () => ({
      deepSeekSearchCalls,
      deepSeekFetchCalls,
      phoenixRegisterSubmits,
      phoenixMarketOrders,
      phoenixStopLosses,
      phoenixLimitOrders,
      phoenixCancels,
      predictionOrders,
      predictionExecutes,
      predictionClaims,
    }),
  };
}

describe("Autonomous Agent Perps (TP+SL), Prediction Markets & DeepSeek Web Research", () => {
  test("HttpDeepSeekWebResearchClient searches, fetches, caches in Redis, validates URLs, and fails closed without API key", async () => {
    const upstream = createMockUpstreamServer();
    const clock = new ManualClock();
    const cache = new InMemoryKeyValueCache(clock);
    const logger = new StructuredJsonLogger(() => {});

    try {
      const disabledClient = new HttpDeepSeekWebResearchClient(
        { apiBaseUrl: upstream.baseUrl, apiKey: "", enabled: false },
        logger,
        cache,
      );

      const disabledSearch = await disabledClient.searchWeb({ query: "BTC ETF inflows" });

      expect(disabledSearch.ok).toBe(false);

      const client = new HttpDeepSeekWebResearchClient(
        { apiBaseUrl: upstream.baseUrl, apiKey: "ds_live_test_key_001", enabled: true },
        logger,
        cache,
      );

      const firstSearch = await client.searchWeb({ query: "BTC ETF inflows", count: 5 });

      expect(firstSearch.ok).toBe(true);

      if (firstSearch.ok) {
        expect(firstSearch.value.results).toHaveLength(1);
        expect(firstSearch.value.results[0]?.authority).toBe(4);
      }

      // Second identical query is served from Redis cache (0 extra upstream calls).
      const cachedSearch = await client.searchWeb({ query: "BTC ETF inflows", count: 5 });

      expect(cachedSearch.ok).toBe(true);
      expect(upstream.getCounts().deepSeekSearchCalls).toBe(1);

      // Rejects credentialed or non-HTTP URLs before hitting DeepSeek Fetch API.
      const credUrl = await client.fetchWebPage({ url: "https://user:pass@example.com/secret" });
      const fileUrl = await client.fetchWebPage({ url: "file:///etc/passwd" });

      expect(credUrl.ok).toBe(false);
      expect(fileUrl.ok).toBe(false);
      expect(upstream.getCounts().deepSeekFetchCalls).toBe(0);

      const fetched = await client.fetchWebPage({ url: "https://example.com/btc-etf-inflows" });

      expect(fetched.ok).toBe(true);

      if (fetched.ok) {
        expect(fetched.value.content).toContain("100,000");
      }

      // Repeat fetch hits Redis cache.
      await client.fetchWebPage({ url: "https://example.com/btc-etf-inflows" });
      expect(upstream.getCounts().deepSeekFetchCalls).toBe(1);
    } finally {
      void upstream.server.stop(true);
    }
  });

  test("enforces mandatory Perp TP+SL and leverage/notional guards, auto-onboards Phoenix, and executes Prediction bets + post-mortem", async () => {
    const upstream = createMockUpstreamServer();
    const clock = new ManualClock();
    const cache = new InMemoryKeyValueCache(clock);
    const logger = new StructuredJsonLogger(() => {});

    try {
      const envRes = parseEnvironment({
        APP_ENV: "test",
        PORT: "0",
        HOST: "127.0.0.1",
        PUBLIC_BASE_URL: "http://127.0.0.1:3000",
        SOLANA_RPC_PRIMARY_URL: upstream.baseUrl,
        SOLANA_RPC_FALLBACK_URL: upstream.baseUrl,
        COINGECKO_API_BASE_URL: `${upstream.baseUrl}/api/v3`,
        JUPITER_API_BASE_URL: upstream.baseUrl,
        PHOENIX_API_BASE_URL: upstream.baseUrl,
        DEEPSEEK_API_BASE_URL: upstream.baseUrl,
        DEEPSEEK_API_KEY: "ds_live_test_key_001",
        JWT_ACCESS_SECRET: "perp_pred_test_jwt_secret_minimum_32_chars",
        RPC_TOKEN_SECRET: "perp_pred_test_rpc_secret_minimum_32_chars",
        SOLANA_WEBHOOK_SECRET: "perp_pred_test_webhook_secret_32_chars_01",
      });

      if (!envRes.ok) {
        throw envRes.error;
      }

      const config = envRes.value;
      const agentRepository = new InMemoryAgentRepository();
      const walletGateway = new FakeAgentWalletGateway();
      const signalQueue = new InMemoryAgentSignalQueue();
      const pushQueue = new InMemoryPushNotificationQueue();
      const store = new InMemoryWalletAndReferralStore();

      const agent: AutonomousAgent = await agentRepository.create({
        id: Bun.randomUUIDv7(),
        ownerWalletId: Bun.randomUUIDv7(),
        ownerPublicKey: OWNER_PUBKEY,
        name: "Macro BTC & Prediction Agent",
        systemInstruction: "Long/short BTC-PERP with strict TP+SL and bet high-edge prediction markets.",
        cdpWalletId: "cdp:test-macro",
        cdpWalletAddress: AGENT_CDP_PUBKEY,
        status: "active",
        deploymentUiLabel: "Running",
        watchWallets: [],
        watchTwitter: [],
        taskConfig: {
          allowPerpsTrading: true,
          maxPerpLeverage: 3,
          maxPerpNotionalUsd: 250,
          allowPredictionTrading: true,
          maxPredictionBetUsdc: 25,
          tokenCooldownSeconds: 300,
        },
        aiModel: config.ai.modelId,
      });

      const rpcUpstream = new HttpSolanaRpcUpstream(config.solanaRpc, logger);
      const heliusClient = new HeliusDasAndWebhookClient(config.solanaRpc, config.heliusWebhook, logger);
      const marketClient = new CoinGeckoAndJupiterMarketClient(config.coingecko, config.jupiter, logger);

      const tokenIntelligence = new CoinGeckoHeliusTokenIntelligenceClient(
        config.coingecko,
        config.jupiter,
        rpcUpstream,
        logger,
        upstream.baseUrl,
      );

      const portfolioService = new PortfolioApplicationService({
        holdingsGateway: heliusClient,
        priceGateway: marketClient,
        nftCollectionGateway: marketClient,
        historyGateway: heliusClient,
        domainResolver: new OnChainSnsDomainResolver(rpcUpstream, logger),
        snapshotRepository: store,
        webhookRegistry: store,
        cache,
        clock,
        logger,
        profileRepository: store,
      });

      const marketService = new MarketDiscoveryApplicationService({
        gateway: marketClient,
        tokenDetailsGateway: tokenIntelligence,
        cache,
        logger,
        fxRateResolver: portfolioService,
      });

      const swapService = new SwapApplicationService({
        jupiterGateway: new HttpJupiterSwapGateway(config.jupiter),
        transactionBroadcaster: {
          broadcastSignedTransaction: async () => ok(encodeBase58(new Uint8Array(64).fill(61))),
        },
        cache,
      });

      const perpsService = new PerpsApplicationService({
        gateway: new HttpPhoenixPerpsGateway(config.phoenix),
        cache,
      });

      const predictionService = new PredictionMarketApplicationService({
        gateway: new HttpJupiterPredictionGateway(config.jupiter),
        cache,
      });

      const webResearchGateway = new HttpDeepSeekWebResearchClient(config.deepSeek, logger, cache);

      const tools = createAutonomousAgentTools({
        agent,
        signal: {
          signalId: Bun.randomUUIDv7(),
          agentId: agent.id,
          ownerWalletId: agent.ownerWalletId,
          type: "STRATEGY_HEARTBEAT",
          summary: "Evaluate BTC macro thesis and prediction odds",
          payload: {},
          createdAtMs: clock.nowMs(),
        },
        agentRepository,
        walletGateway,
        signalQueue,
        portfolioService,
        marketService,
        tokenIntelligence,
        swapService,
        transactionBroadcaster: {
          broadcastSignedTransaction: async () => ok(encodeBase58(new Uint8Array(64).fill(71))),
        },
        pushQueue,
        webResearchGateway,
        predictionService,
        perpsService,
        cache,
        clock,
        logger,
      });

      const searchTool = tools["searchWeb"];
      const perpTool = tools["executeAgentPerpOrder"];
      const closePerpTool = tools["closeAgentPerpPosition"];
      const predTool = tools["executeAgentPredictionOrder"];
      const claimPredTool = tools["claimAgentPredictionWinnings"];

      if (
        searchTool?.execute === undefined ||
        perpTool?.execute === undefined ||
        closePerpTool?.execute === undefined ||
        predTool?.execute === undefined ||
        claimPredTool?.execute === undefined
      ) {
        throw new Error("Expected web research, perp, and prediction tools to be registered");
      }

      // 1) Web research via DeepSeek Search tool
      const searchRes = z
        .object({ ok: z.boolean(), results: z.array(z.object({ title: z.string() })).optional() })
        .parse(
          await searchTool.execute(
            { query: "BTC ETF inflows", count: 5, needContent: false },
            { toolCallId: "ds_1", messages: [], context: {} },
          ),
        );

      expect(searchRes.ok).toBe(true);
      expect(searchRes.results).toHaveLength(1);

      // 2) Perp guardrails: reject leverage > maxPerpLeverage (3x)
      const highLev = z
        .object({ ok: z.boolean(), error: z.string().optional() })
        .parse(
          await perpTool.execute(
            {
              symbol: "BTC-PERP",
              side: "buy",
              size: "0.001",
              leverage: 5,
              stopLossPrice: 97_000,
              takeProfitPrice: 105_000,
              thesis: "ETF inflow breakout",
            },
            { toolCallId: "perp_1", messages: [], context: {} },
          ),
        );

      expect(highLev.ok).toBe(false);
      expect(highLev.error).toContain("maxPerpLeverage");

      // 3) Perp guardrails: reject invalid SL above mark price on LONG
      const badSl = z
        .object({ ok: z.boolean(), error: z.string().optional() })
        .parse(
          await perpTool.execute(
            {
              symbol: "BTC-PERP",
              side: "buy",
              size: "0.001",
              leverage: 2,
              stopLossPrice: 101_000,
              takeProfitPrice: 105_000,
              thesis: "Invalid SL placement",
            },
            { toolCallId: "perp_2", messages: [], context: {} },
          ),
        );

      expect(badSl.ok).toBe(false);
      expect(badSl.error).toContain("stopLossPrice");

      // 4) Perp guardrails: reject notional > maxPerpNotionalUsd ($250)
      const hugeNotional = z
        .object({ ok: z.boolean(), error: z.string().optional() })
        .parse(
          await perpTool.execute(
            {
              symbol: "BTC-PERP",
              side: "buy",
              size: "0.01",
              leverage: 2,
              stopLossPrice: 97_000,
              takeProfitPrice: 105_000,
              thesis: "Oversized BTC position",
            },
            { toolCallId: "perp_3", messages: [], context: {} },
          ),
        );

      expect(hugeNotional.ok).toBe(false);
      expect(hugeNotional.error).toContain("maxPerpNotionalUsd");

      // 5) Valid BTC-PERP LONG auto-registers Phoenix trader + places entry + SL + reduce-only TP
      const validLong = z
        .object({
          ok: z.boolean(),
          entryTxSignature: z.string().optional(),
          stopLossTxSignature: z.string().nullable().optional(),
          takeProfitTxSignature: z.string().nullable().optional(),
        })
        .parse(
          await perpTool.execute(
            {
              symbol: "BTC-PERP",
              side: "buy",
              size: "0.002",
              leverage: 3,
              stopLossPrice: 97_500,
              takeProfitPrice: 106_000,
              thesis: "Strong BTC ETF inflows + positive orderbook momentum",
            },
            { toolCallId: "perp_4", messages: [], context: {} },
          ),
        );

      expect(validLong.ok).toBe(true);
      expect(validLong.entryTxSignature).toBeDefined();
      expect(validLong.stopLossTxSignature).not.toBeNull();
      expect(validLong.takeProfitTxSignature).not.toBeNull();

      const countsAfterOpen = upstream.getCounts();

      expect(countsAfterOpen.phoenixRegisterSubmits).toBe(1);
      expect(countsAfterOpen.phoenixMarketOrders).toBe(1);
      expect(countsAfterOpen.phoenixStopLosses).toBe(1);
      expect(countsAfterOpen.phoenixLimitOrders).toBe(1);

      // 6) Close BTC-PERP profitably, cancel resting conditional order, and enqueue TRADE_POSTMORTEM
      const closed = z
        .object({ ok: z.boolean(), cancelledOrderIds: z.array(z.string()).optional() })
        .parse(
          await closePerpTool.execute(
            {
              symbol: "BTC-PERP",
              closingSide: "sell",
              size: "0.002",
              cancelOrderIds: ["cond_sl_001"],
              estimatedPnlUsd: 12.5,
            },
            { toolCallId: "perp_5", messages: [], context: {} },
          ),
        );

      expect(closed.ok).toBe(true);
      expect(closed.cancelledOrderIds).toEqual(["cond_sl_001"]);
      expect(upstream.getCounts().phoenixCancels).toBe(1);
      expect(
        signalQueue.enqueued.some(
          (job) => job.type === "TRADE_POSTMORTEM" && job.payload["venue"] === "perps",
        ),
      ).toBe(true);

      // 7) Prediction market guardrails: reject bet > maxPredictionBetUsdc ($25)
      const oversizedBet = z
        .object({ ok: z.boolean(), error: z.string().optional() })
        .parse(
          await predTool.execute(
            {
              marketId: "POLY-BTC-120K",
              side: "yes",
              amountUsdc: "50",
              thesis: "Too large bet",
            },
            { toolCallId: "pred_1", messages: [], context: {} },
          ),
        );

      expect(oversizedBet.ok).toBe(false);
      expect(oversizedBet.error).toContain("maxPredictionBetUsdc");

      // 8) Valid prediction bet signs & submits via CDP, then cooldown blocks duplicate entry
      const validBet = z
        .object({ ok: z.boolean(), txSignature: z.string().optional() })
        .parse(
          await predTool.execute(
            {
              marketId: "POLY-BTC-120K",
              side: "yes",
              amountUsdc: "15",
              thesis: "ETF inflows + Fed pause pricing",
            },
            { toolCallId: "pred_2", messages: [], context: {} },
          ),
        );

      expect(validBet.ok).toBe(true);
      expect(validBet.txSignature).toBeDefined();
      expect(upstream.getCounts().predictionOrders).toBe(1);
      expect(upstream.getCounts().predictionExecutes).toBe(1);

      const dupBet = z
        .object({ ok: z.boolean(), error: z.string().optional() })
        .parse(
          await predTool.execute(
            {
              marketId: "POLY-BTC-120K",
              side: "yes",
              amountUsdc: "10",
              thesis: "Duplicate entry",
            },
            { toolCallId: "pred_3", messages: [], context: {} },
          ),
        );

      expect(dupBet.ok).toBe(false);
      expect(dupBet.error).toContain("cooldown");

      // 9) Claim winning prediction payout -> enqueues TRADE_POSTMORTEM
      const claimed = z
        .object({ ok: z.boolean() })
        .parse(
          await claimPredTool.execute(
            {
              positionPubkey: PREDICTION_POSITION_PUBKEY,
              marketTitle: "Will BTC hit $120K?",
            },
            { toolCallId: "pred_4", messages: [], context: {} },
          ),
        );

      expect(claimed.ok).toBe(true);
      expect(upstream.getCounts().predictionClaims).toBe(1);
      expect(
        signalQueue.enqueued.some(
          (job) => job.type === "TRADE_POSTMORTEM" && job.payload["venue"] === "prediction",
        ),
      ).toBe(true);
    } finally {
      void upstream.server.stop(true);
    }
  });
});
