import { describe, expect, test } from "bun:test";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";

import { AgentCoroutineRunnerService } from "@/application/agents/agentCoroutineRunner.ts";
import {
  AgentSignalDispatcher,
  type AgentSignalProcessor,
} from "@/application/agents/agentSignalDispatcher.ts";
import { createAutonomousAgentTools } from "@/application/agents/createAutonomousAgentTools.ts";
import { AgentApplicationService } from "@/application/agents/agentUseCases.ts";
import {
  createOtakuAiTools,
  createSharedResearchTools,
} from "@/application/ai/createOtakuAiTools.ts";
import { AuthApplicationService } from "@/application/auth/authUseCases.ts";
import { CheckReadinessUseCase } from "@/application/health/checkReadiness.ts";
import { MarketDiscoveryApplicationService } from "@/application/market/marketUseCases.ts";
import { PortfolioApplicationService } from "@/application/portfolio/portfolioUseCases.ts";
import { ReferralApplicationService } from "@/application/referral/referralUseCases.ts";
import { SolanaRpcProxyService } from "@/application/rpc/rpcProxyService.ts";
import { SwapApplicationService } from "@/application/swap/swapUseCases.ts";
import { parseEnvironment } from "@/config/environment.ts";
import { otakuCardSchema } from "@/domain/ai/schemas.ts";
import { CoinGeckoHeliusTokenIntelligenceClient } from "@/infrastructure/ai/coingeckoHeliusTokenIntelligenceClient.ts";
import { HttpCryptoNewsAndSocialClient } from "@/infrastructure/ai/cryptoNewsAndSocialClient.ts";
import { HttpJupiterSwapGateway } from "@/infrastructure/jupiter/jupiterSwapClient.ts";
import { StructuredJsonLogger } from "@/infrastructure/logging/structuredLogger.ts";
import { CoinGeckoAndJupiterMarketClient } from "@/infrastructure/market/coingeckoAndJupiterMarketClient.ts";
import {
  FakeAgentWalletGateway,
  InMemoryAgentRepository,
  InMemoryAgentSignalQueue,
} from "@/infrastructure/memory/inMemoryAgentStores.ts";
import { InMemoryAiMemoryRepository } from "@/infrastructure/memory/inMemoryAiStores.ts";
import {
  InMemoryAccessTokenRevocationStore,
  InMemoryChallengeNonceStore,
  InMemoryWalletAndReferralStore,
} from "@/infrastructure/memory/inMemoryAuthAndReferralRepositories.ts";
import { InMemoryPushNotificationQueue } from "@/infrastructure/memory/inMemoryDappAndPushStores.ts";
import {
  InMemoryIdempotencyStore,
  InMemoryKeyValueCache,
  InMemoryRateLimiter,
  ManualClock,
} from "@/infrastructure/memory/inMemoryStores.ts";
import { HeliusDasAndWebhookClient } from "@/infrastructure/solana/heliusDasAndWebhookClient.ts";
import { HttpSolanaRpcUpstream } from "@/infrastructure/solana/httpSolanaRpcUpstream.ts";
import { OnChainSnsDomainResolver } from "@/infrastructure/solana/snsDomainResolver.ts";
import { SolanaRpcTransferBuilder } from "@/infrastructure/solana/solanaTransferBuilder.ts";
import { encodeBase58 } from "@/security/base58.ts";
import { WebCryptoEd25519Verifier } from "@/security/ed25519Verifier.ts";
import { JwtAccessService } from "@/security/jwtService.ts";
import { ScopedRpcTokenService } from "@/security/rpcTokenService.ts";
import { CryptoTokenMaterialGenerator } from "@/security/tokenGenerator.ts";
import { jsonValueSchema } from "@/shared/json.ts";
import { ok } from "@/shared/result.ts";
import { createApiServer } from "@/transport/http/createApiServer.ts";

const SOL_MINT = "So11111111111111111111111111111111111111112";

const BONK_MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

const SAMPLE_UNSIGNED_TX_BASE64 = Buffer.concat([
  Buffer.from([1]),
  Buffer.alloc(64, 0),
  Buffer.from([0x80, 1, 0, 0, 0]),
  Buffer.alloc(32, 7),
  Buffer.from([0, 0]),
]).toString("base64");

const challengeResponseSchema = z.object({
  success: z.literal(true),
  challenge: z.object({
    nonce: z.string(),
    message: z.string(),
  }),
});

const registerResponseSchema = z.object({
  success: z.literal(true),
  accessToken: z.string(),
  wallet: z.object({
    id: z.string(),
    publicKey: z.string(),
  }),
});

const agentSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  walletAddress: z.string(),
  status: z.string(),
  createdAt: z.string(),
  deploymentUiLabel: z.string(),
});

async function registerWallet(baseUrl: URL) {
  const keyPair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);

  if (!("publicKey" in keyPair)) {
    throw new Error("Expected Ed25519 key pair");
  }

  const publicKey = encodeBase58(
    new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey)),
  );

  const challengeRes = await fetch(new URL("/api/v1/auth/challenge", baseUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ publicKey }),
  });

  const challenge = challengeResponseSchema.parse(await challengeRes.json()).challenge;

  const sigBytes = new Uint8Array(
    await crypto.subtle.sign(
      { name: "Ed25519" },
      keyPair.privateKey,
      new TextEncoder().encode(challenge.message),
    ),
  );

  const registerRes = await fetch(new URL("/api/v1/wallet/register", baseUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      publicKey,
      signature: encodeBase58(sigBytes),
      nonce: challenge.nonce,
    }),
  });

  return registerResponseSchema.parse(await registerRes.json());
}

function createAgentTestHarness() {
  let latestTweetId = "tweet_initial_100";
  let broadcastCounter = 1;
  let addressChangedNotifications = 0;

  const mockBlockhash = encodeBase58(new Uint8Array(32).fill(9));

  const mockUpstreams = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);

      if (url.pathname === "/swap/v2/order") {
        const taker = url.searchParams.get("taker");

        return Response.json({
          inputMint: url.searchParams.get("inputMint"),
          outputMint: url.searchParams.get("outputMint"),
          inAmount: url.searchParams.get("amount"),
          outAmount: "250000000",
          priceImpactPct: "0.02",
          slippageBps: 100,
          requestId: "jup_agent_req_1",
          transaction: taker === null ? null : SAMPLE_UNSIGNED_TX_BASE64,
        });
      }

      if (url.pathname.endsWith("/twitter-x-api8/user/info")) {
        const handle = url.searchParams.get("username") ?? "otaku_finance";

        return Response.json({
          rest_id: `uid_${handle.toLowerCase()}`,
          user: { screen_name: handle },
        });
      }

      if (url.pathname.endsWith("/twitter-x-api8/user/tweets")) {
        const userId = url.searchParams.get("user_id") ?? "uid_otaku_finance";
        const cleanHandle = userId.replace(/^uid_/u, "");

        return Response.json({
          result: {
            timeline: {
              instructions: [
                {
                  type: "TimelineAddEntries",
                  entries: [
                    {
                      content: {
                        itemContent: {
                          itemType: "TimelineTweet",
                          tweet_results: {
                            result: {
                              rest_id: latestTweetId,
                              core: {
                                user_results: {
                                  result: {
                                    is_blue_verified: true,
                                    legacy: {
                                      name: cleanHandle,
                                      screen_name: cleanHandle,
                                      profile_image_url_https: "https://cdn.example/avatar.png",
                                    },
                                  },
                                },
                              },
                              legacy: {
                                full_text: `Alpha signal from @${cleanHandle}: watch Solana momentum`,
                                created_at: "2026-12-18T12:00:00Z",
                                favorite_count: 100,
                                retweet_count: 20,
                                reply_count: 5,
                              },
                            },
                          },
                        },
                      },
                    },
                  ],
                },
              ],
            },
          },
        });
      }

      if (request.method === "POST") {
        const rpc = z.object({ method: z.string(), params: jsonValueSchema.optional() }).safeParse(
          await request.json(),
        );

        if (rpc.success && rpc.data.method === "getAssetsByOwner") {
          return Response.json({
            jsonrpc: "2.0",
            id: "1",
            result: {
              nativeBalance: { lamports: 2_000_000_000, price_per_sol: 200 },
              items: [],
            },
          });
        }

        if (rpc.success && rpc.data.method === "getLatestBlockhash") {
          return Response.json({
            jsonrpc: "2.0",
            id: "1",
            result: { value: { blockhash: mockBlockhash, lastValidBlockHeight: 300_000_000 } },
          });
        }

        if (rpc.success && rpc.data.method === "sendTransaction") {
          const sigBytes = new Uint8Array(64).fill(broadcastCounter);

          broadcastCounter += 1;

          return Response.json({
            jsonrpc: "2.0",
            id: "1",
            result: encodeBase58(sigBytes),
          });
        }

        if (rpc.success && rpc.data.method === "getSignaturesForAddress") {
          return Response.json({ jsonrpc: "2.0", id: "1", result: [] });
        }
      }

      return Response.json({ error: "unhandled_mock_route", path: url.pathname }, { status: 404 });
    },
  });

  const baseHref = mockUpstreams.url.href.replace(/\/$/u, "");

  const configResult = parseEnvironment({
    APP_ENV: "test",
    PORT: "0",
    HOST: "127.0.0.1",
    PUBLIC_BASE_URL: "http://127.0.0.1:3000",
    SOLANA_RPC_PRIMARY_URL: baseHref,
    SOLANA_RPC_FALLBACK_URL: baseHref,
    COINGECKO_API_BASE_URL: `${baseHref}/api/v3`,
    COINGECKO_API_KEY: "CG-agent-test-key",
    JUPITER_API_BASE_URL: baseHref,
    PHOENIX_API_BASE_URL: baseHref,
    JWT_ACCESS_SECRET: "agent_test_jwt_secret_minimum_32_characters_long",
    RPC_TOKEN_SECRET: "agent_test_rpc_secret_minimum_32_characters_long",
    SOLANA_WEBHOOK_SECRET: "agent_test_solana_webhook_secret_32_chars",
  });

  if (!configResult.ok) {
    throw configResult.error;
  }

  const config = configResult.value;
  const clock = new ManualClock();
  const cache = new InMemoryKeyValueCache(clock);
  const store = new InMemoryWalletAndReferralStore();
  const revocationStore = new InMemoryAccessTokenRevocationStore(clock);
  const logger = new StructuredJsonLogger(() => {});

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
    revocationStore,
    walletRepository: store,
    signatureVerifier: new WebCryptoEd25519Verifier(),
    accessTokenService,
    tokenMaterial: new CryptoTokenMaterialGenerator(),
    auditSink: {
      onAuthFailure: () => {},
      onRefreshTokenReuseDetected: () => {},
    },
  });

  const referralService = new ReferralApplicationService({
    referralRepository: store,
    cache,
  });

  const solanaRpcUpstream = new HttpSolanaRpcUpstream(config.solanaRpc, logger);
  const heliusClient = new HeliusDasAndWebhookClient(config.solanaRpc, config.heliusWebhook, logger);
  const marketClient = new CoinGeckoAndJupiterMarketClient(config.coingecko, config.jupiter, logger);

  const rpcTokenService = new ScopedRpcTokenService(
    { secret: config.rpcTokenSecret, ttlSeconds: 300 },
    clock,
  );

  const rpcProxyService = new SolanaRpcProxyService({
    publicBaseUrl: config.publicBaseUrl,
    upstream: solanaRpcUpstream,
    tokenService: rpcTokenService,
    clock,
  });

  const portfolioService = new PortfolioApplicationService({
    holdingsGateway: heliusClient,
    priceGateway: marketClient,
    nftCollectionGateway: marketClient,
    historyGateway: heliusClient,
    domainResolver: new OnChainSnsDomainResolver(solanaRpcUpstream, logger),
    snapshotRepository: store,
    webhookRegistry: store,
    cache,
    clock,
    logger,
    profileRepository: store,
  });

  const tokenIntelligence = new CoinGeckoHeliusTokenIntelligenceClient(
    config.coingecko,
    config.jupiter,
    solanaRpcUpstream,
    logger,
  );

  const marketService = new MarketDiscoveryApplicationService({
    gateway: marketClient,
    tokenDetailsGateway: tokenIntelligence,
    cache,
    logger,
    fxRateResolver: portfolioService,
  });

  const swapService = new SwapApplicationService({
    jupiterGateway: new HttpJupiterSwapGateway(config.jupiter),
    transactionBroadcaster: rpcProxyService,
    cache,
  });

  const agentRepository = new InMemoryAgentRepository();
  const walletGateway = new FakeAgentWalletGateway();
  const signalQueue = new InMemoryAgentSignalQueue();
  const pushQueue = new InMemoryPushNotificationQueue();
  const transferBuilder = new SolanaRpcTransferBuilder(solanaRpcUpstream);

  const newsSocialGateway = new HttpCryptoNewsAndSocialClient(
    {
      twitterProxyUrl: baseHref,
      twitterProxyPathPrefix: "/twitter-x-api8",
    },
    logger,
    {
      cache,
      clock,
      paceDelayMs: 0,
    },
  );

  const agentService = new AgentApplicationService({
    agentRepository,
    walletGateway,
    signalQueue,
    transferBuilder,
    transactionBroadcaster: rpcProxyService,
    onAddressesChanged: () => {
      addressChangedNotifications += 1;
    },
    clock,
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
      revocationStore,
      rateLimiter: new InMemoryRateLimiter(clock),
      idempotencyStore: new InMemoryIdempotencyStore(clock),
    },
    trading: {
      portfolioService,
      marketService,
      swapService,
      agentService,
    },
  });

  const createRunner = (doGenerateCallCountRef: { value: number }) => {
    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        doGenerateCallCountRef.value += 1;

        if (doGenerateCallCountRef.value === 1) {
          return {
            content: [
              {
                type: "tool-call",
                toolCallId: "tc_agent_wallet",
                toolName: "getAgentWalletInfo",
                input: JSON.stringify({}),
              },
              {
                type: "tool-call",
                toolCallId: "tc_agent_swap",
                toolName: "executeAgentSwap",
                input: JSON.stringify({
                  inputMint: SOL_MINT,
                  outputMint: BONK_MINT,
                  amountDecimal: "0.25",
                  slippageBps: 100,
                }),
              },
              {
                type: "tool-call",
                toolCallId: "tc_agent_notify",
                toolName: "notifyOwner",
                input: JSON.stringify({
                  severity: "opportunity",
                  title: "BONK Buy Executed",
                  body: "Swapped 0.25 SOL into BONK based on watched whale alert.",
                  recommendedAction: "Monitor BONK liquidity over next 1h.",
                  txSignature: null,
                }),
              },
            ],
            finishReason: { unified: "tool-calls", raw: "tool_calls" },
            usage: {
              inputTokens: { total: 40, noCache: 40, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 20, text: 0, reasoning: 0 },
            },
            warnings: [],
          };
        }

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                content: "Bought BONK with 0.25 SOL and alerted the owner.",
                card: {
                  type: "agent_research",
                  title: "BONK Momentum Entry",
                  topic: "Whale Signal + On-Chain Execution",
                  sentiment: "bullish",
                  confidence: "high",
                  summary: "Executed a 0.25 SOL swap into BONK via Jupiter v2 after signal validation.",
                  keyFindings: ["CDP wallet funded with 2 SOL", "Slippage bounded at 100 bps"],
                  risks: ["Short-term meme volatility"],
                  referencedMints: [BONK_MINT],
                  sources: [{ label: "Jupiter Swap v2", url: "https://jup.ag" }],
                },
              }),
            },
          ],
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 25, noCache: 25, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 12, text: 12, reasoning: 0 },
          },
          warnings: [],
        };
      },
    });

    return new AgentCoroutineRunnerService({
      agentRepository,
      walletGateway,
      signalQueue,
      modelProvider: {
        resolveModel: async () => ok(model),
      },
      portfolioService,
      marketService,
      tokenIntelligence,
      swapService,
      transactionBroadcaster: rpcProxyService,
      pushQueue,
      transferBuilder,
      newsSocialGateway,
      cache,
      clock,
      logger,
    });
  };

  return {
    config,
    clock,
    server,
    agentRepository,
    walletGateway,
    signalQueue,
    pushQueue,
    createRunner,
    setLatestTweetId: (id: string) => {
      latestTweetId = id;
    },
    getAddressChangedNotifications: () => addressChangedNotifications,
    cleanup: () => {
      void server.stop(true);
      void mockUpstreams.stop(true);
    },
  };
}

describe("Autonomous Agents E2E", () => {
  test("supports full lifecycle, strict owner IDOR isolation, portfolio lookup, withdraw to owner, webhook fan-out, and delete", async () => {
    const harness = createAgentTestHarness();

    try {
      const owner = await registerWallet(harness.server.url);
      const attacker = await registerWallet(harness.server.url);
      const watchedWhale = encodeBase58(new Uint8Array(32).fill(42));

      const createResponse = await fetch(new URL("/api/v1/agents/create", harness.server.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${owner.accessToken}`,
          "Idempotency-Key": "create-agent-idem-001",
        },
        body: JSON.stringify({
          agentName: "Whale Sniper",
          systemInstruction: "Buy BONK when watched whales accumulate.",
          watchWallets: [watchedWhale],
          watchTwitter: ["@otaku_finance"],
        }),
      });

      expect(createResponse.status).toBe(202);

      const createdJson = z
        .object({ success: z.literal(true), agent: agentSummarySchema })
        .parse(await createResponse.json());

      const agent = createdJson.agent;

      expect(agent.name).toBe("Whale Sniper");
      expect(agent.status).toBe("active");
      expect(harness.walletGateway.provisioned).toHaveLength(1);
      expect(harness.signalQueue.enqueued.some((job) => job.type === "AGENT_BOOT")).toBe(true);
      expect(harness.getAddressChangedNotifications()).toBe(1);

      // Idempotent replay returns cached 202 without provisioning a second CDP wallet.
      const replayResponse = await fetch(new URL("/api/v1/agents/create", harness.server.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${owner.accessToken}`,
          "Idempotency-Key": "create-agent-idem-001",
        },
        body: JSON.stringify({
          agentName: "Whale Sniper",
          systemInstruction: "Buy BONK when watched whales accumulate.",
          watchWallets: [watchedWhale],
          watchTwitter: ["@otaku_finance"],
        }),
      });

      expect(replayResponse.status).toBe(202);
      expect(harness.walletGateway.provisioned).toHaveLength(1);

      // List + Config + Actions for owner.
      const listResponse = await fetch(new URL("/api/v1/agents", harness.server.url), {
        headers: { Authorization: `Bearer ${owner.accessToken}` },
      });

      expect(listResponse.status).toBe(200);

      const listJson = z
        .object({ success: z.literal(true), agents: z.array(agentSummarySchema) })
        .parse(await listResponse.json());

      expect(listJson.agents).toHaveLength(1);

      const configResponse = await fetch(
        new URL(`/api/v1/agents/${agent.id}/config`, harness.server.url),
        { headers: { Authorization: `Bearer ${owner.accessToken}` } },
      );

      expect(configResponse.status).toBe(200);

      const configJson = z
        .object({
          success: z.literal(true),
          agent_id: z.string(),
          wallet_address: z.string(),
          watch_wallets: z.array(z.string()),
          watch_twitter: z.array(z.string()),
        })
        .parse(await configResponse.json());

      expect(configJson.agent_id).toBe(agent.id);
      expect(configJson.watch_wallets).toEqual([watchedWhale]);
      expect(configJson.watch_twitter).toEqual(["otaku_finance"]);

      // Agent-scoped portfolio succeeds for owner and blocks non-owner.
      const portfolioOwnerRes = await fetch(
        new URL(`/api/v1/portfolio?agentId=${agent.id}&no_cache=true`, harness.server.url),
        { headers: { Authorization: `Bearer ${owner.accessToken}` } },
      );

      expect(portfolioOwnerRes.status).toBe(200);

      const portfolioAttackerRes = await fetch(
        new URL(`/api/v1/portfolio?agentId=${agent.id}`, harness.server.url),
        { headers: { Authorization: `Bearer ${attacker.accessToken}` } },
      );

      expect(portfolioAttackerRes.status).toBe(404);

      const invalidAgentPortfolioRes = await fetch(
        new URL("/api/v1/portfolio?agentId=not-a-uuid", harness.server.url),
        { headers: { Authorization: `Bearer ${owner.accessToken}` } },
      );

      expect(invalidAgentPortfolioRes.status).toBe(400);

      // IDOR checks across all routes: attacker gets 404.
      expect(
        (
          await fetch(new URL(`/api/v1/agents/${agent.id}/config`, harness.server.url), {
            headers: { Authorization: `Bearer ${attacker.accessToken}` },
          })
        ).status,
      ).toBe(404);

      expect(
        (
          await fetch(new URL(`/api/v1/agents/${agent.id}/actions`, harness.server.url), {
            headers: { Authorization: `Bearer ${attacker.accessToken}` },
          })
        ).status,
      ).toBe(404);

      expect(
        (
          await fetch(new URL(`/api/v1/agents/${agent.id}/withdraw`, harness.server.url), {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${attacker.accessToken}`,
            },
            body: JSON.stringify({ amountDecimal: "0.5" }),
          })
        ).status,
      ).toBe(404);

      expect(
        (
          await fetch(new URL(`/api/v1/agents/${agent.id}`, harness.server.url), {
            method: "DELETE",
            headers: { Authorization: `Bearer ${attacker.accessToken}` },
          })
        ).status,
      ).toBe(404);

      // Withdraw strictly routes SOL back to owner's JWT public key.
      const withdrawRes = await fetch(
        new URL(`/api/v1/agents/${agent.id}/withdraw`, harness.server.url),
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${owner.accessToken}`,
            "Idempotency-Key": "withdraw-agent-001",
          },
          body: JSON.stringify({ amountDecimal: "0.5" }),
        },
      );

      expect(withdrawRes.status).toBe(200);

      const withdrawJson = z
        .object({
          success: z.literal(true),
          txSignature: z.string(),
          recipient: z.string(),
          amountDecimal: z.string(),
        })
        .parse(await withdrawRes.json());

      expect(withdrawJson.recipient).toBe(owner.wallet.publicKey);
      expect(withdrawJson.amountDecimal).toBe("0.5");
      expect(harness.walletGateway.signedRequests).toHaveLength(1);
      expect(harness.walletGateway.signedRequests[0]?.address).toBe(agent.walletAddress);

      // Helius webhook triggers WALLET_ACTIVITY when watched whale transacts.
      const txSig = encodeBase58(new Uint8Array(64).fill(33));

      const webhookRes = await fetch(new URL("/api/v1/webhooks/solana", harness.server.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: harness.config.solanaWebhookSecret,
        },
        body: JSON.stringify([
          {
            signature: txSig,
            type: "SWAP",
            description: "Watched whale swapped 10 SOL for BONK",
            accountData: [{ account: watchedWhale }],
          },
        ]),
      });

      expect(webhookRes.status).toBe(200);

      const webhookJson = z
        .object({ success: z.literal(true), agentSignalsEnqueued: z.number() })
        .parse(await webhookRes.json());

      expect(webhookJson.agentSignalsEnqueued).toBe(1);
      expect(harness.signalQueue.enqueued.some((job) => job.type === "WALLET_ACTIVITY")).toBe(true);

      // STOP -> rejects prompt with 409 -> RESUME -> accepts prompt.
      const stopRes = await fetch(
        new URL(`/api/v1/agents/${agent.id}/signal`, harness.server.url),
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${owner.accessToken}`,
          },
          body: JSON.stringify({ type: "STOP" }),
        },
      );

      expect(stopRes.status).toBe(200);

      const promptWhileStopped = await fetch(
        new URL(`/api/v1/agents/${agent.id}/signal`, harness.server.url),
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${owner.accessToken}`,
          },
          body: JSON.stringify({ type: "USER_MESSAGE", message: "Check BONK now" }),
        },
      );

      expect(promptWhileStopped.status).toBe(409);

      const resumeRes = await fetch(
        new URL(`/api/v1/agents/${agent.id}/signal`, harness.server.url),
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${owner.accessToken}`,
          },
          body: JSON.stringify({ type: "START" }),
        },
      );

      expect(resumeRes.status).toBe(200);

      const promptRes = await fetch(
        new URL(`/api/v1/agents/${agent.id}/signal`, harness.server.url),
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${owner.accessToken}`,
          },
          body: JSON.stringify({ type: "USER_MESSAGE", message: "Check BONK now" }),
        },
      );

      expect(promptRes.status).toBe(200);

      // Delete removes agent and records audit log.
      const deleteRes = await fetch(new URL(`/api/v1/agents/${agent.id}`, harness.server.url), {
        method: "DELETE",
        headers: { Authorization: `Bearer ${owner.accessToken}` },
      });

      expect(deleteRes.status).toBe(200);
      expect(harness.agentRepository.deletedAuditLog).toHaveLength(1);
      expect(harness.getAddressChangedNotifications()).toBe(2);

      const postDeleteConfig = await fetch(
        new URL(`/api/v1/agents/${agent.id}/config`, harness.server.url),
        { headers: { Authorization: `Bearer ${owner.accessToken}` } },
      );

      expect(postDeleteConfig.status).toBe(404);
    } finally {
      harness.cleanup();
    }
  });

  test("AgentCoroutineRunnerService executes AI SDK tools (Jupiter swap + CDP sign + push alert) and polls watched X accounts", async () => {
    const harness = createAgentTestHarness();

    try {
      const owner = await registerWallet(harness.server.url);

      const createResponse = await fetch(new URL("/api/v1/agents/create", harness.server.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${owner.accessToken}`,
        },
        body: JSON.stringify({
          agentName: "Alpha Bot",
          systemInstruction: "Buy BONK when @otaku_finance posts alpha.",
          watchWallets: [],
          watchTwitter: ["@otaku_finance"],
        }),
      });

      const created = z
        .object({ success: z.literal(true), agent: agentSummarySchema })
        .parse(await createResponse.json()).agent;

      const runner = harness.createRunner({ value: 0 });
      const batch = await harness.signalQueue.readNextBatch("worker-test", 10, 0);

      expect(batch).toHaveLength(1);
      const firstEnvelope = batch[0];

      if (firstEnvelope === undefined) {
        throw new Error("Expected AGENT_BOOT signal envelope");
      }

      const outcome = await runner.processSignal(firstEnvelope.job);

      expect(outcome.processed).toBe(true);
      expect(outcome.cardType).toBe("agent_research");
      await harness.signalQueue.acknowledge(firstEnvelope.messageId);

      // Verify CDP signed the Jupiter swap tx, push alert was queued, and structured cards persisted.
      expect(harness.walletGateway.signedRequests).toHaveLength(1);
      expect(harness.pushQueue.jobs.some((j) => j.eventType === "AGENT_ALERT")).toBe(true);

      const actions = await harness.agentRepository.listActionsForOwner(
        created.id,
        owner.wallet.id,
        20,
      );

      expect(actions.some((a) => a.actionType === "swap" && a.txSignature !== undefined)).toBe(true);
      expect(actions.some((a) => a.actionType === "alert")).toBe(true);
      expect(actions.some((a) => a.actionType === "thought")).toBe(true);

      // Verify HTTP GET /actions exposes validated structured cards on each action.
      const actionsRes = await fetch(
        new URL(`/api/v1/agents/${created.id}/actions`, harness.server.url),
        { headers: { Authorization: `Bearer ${owner.accessToken}` } },
      );

      expect(actionsRes.status).toBe(200);

      const actionsPayload = z
        .object({
          success: z.literal(true),
          actions: z.array(
            z.object({
              id: z.string(),
              type: z.string(),
              card: otakuCardSchema.optional(),
            }),
          ),
        })
        .parse(await actionsRes.json());

      expect(actionsPayload.actions.some((a) => a.card?.type === "tx_executed")).toBe(true);
      expect(actionsPayload.actions.some((a) => a.card?.type === "agent_alert")).toBe(true);
      expect(actionsPayload.actions.some((a) => a.card?.type === "agent_research")).toBe(true);

      // First Twitter poll seeds cache without enqueuing historical tweets.
      const firstPoll = await runner.pollWatchedTwitterAccounts();

      expect(firstPoll.polledHandles).toBe(1);
      expect(firstPoll.enqueuedSignals).toBe(0);

      // New tweet arrives after cache TTL window -> triggers TWITTER_POST signal enqueue.
      harness.setLatestTweetId("tweet_new_200");
      harness.clock.advanceByMs(10 * 60 * 1_000);
      const secondPoll = await runner.pollWatchedTwitterAccounts();

      expect(secondPoll.enqueuedSignals).toBe(1);
      expect(harness.signalQueue.enqueued.some((job) => job.type === "TWITTER_POST")).toBe(true);
    } finally {
      harness.cleanup();
    }
  });

  test("validates all 4 new agent structured cards and keeps shared tools consistent across Chat and Autonomous Agents", () => {
    const sampleSig = encodeBase58(new Uint8Array(64).fill(55));
    const samplePubkey = encodeBase58(new Uint8Array(32).fill(8));
    const harness = createAgentTestHarness();

    try {
      const fakeClock = new ManualClock();
      const fakeCache = new InMemoryKeyValueCache(fakeClock);
      const noopLogger = new StructuredJsonLogger(() => {});
      const upstream = new HttpSolanaRpcUpstream(harness.config.solanaRpc, noopLogger);

      const market = new CoinGeckoAndJupiterMarketClient(
        harness.config.coingecko,
        harness.config.jupiter,
        noopLogger,
      );

      const helius = new HeliusDasAndWebhookClient(
        harness.config.solanaRpc,
        harness.config.heliusWebhook,
        noopLogger,
      );

      const store = new InMemoryWalletAndReferralStore();

      const portfolio = new PortfolioApplicationService({
        holdingsGateway: helius,
        priceGateway: market,
        nftCollectionGateway: market,
        historyGateway: helius,
        domainResolver: new OnChainSnsDomainResolver(upstream, noopLogger),
        snapshotRepository: store,
        webhookRegistry: store,
        cache: fakeCache,
        clock: fakeClock,
        logger: noopLogger,
        profileRepository: store,
      });

      const tokenIntel = new CoinGeckoHeliusTokenIntelligenceClient(
        harness.config.coingecko,
        harness.config.jupiter,
        upstream,
        noopLogger,
      );

      const mktService = new MarketDiscoveryApplicationService({
        gateway: market,
        tokenDetailsGateway: tokenIntel,
        cache: fakeCache,
        logger: noopLogger,
        fxRateResolver: portfolio,
      });

      const sharedKeys = Object.keys(
        createSharedResearchTools({
          walletId: "w1",
          publicKey: samplePubkey,
          memoryRepository: new InMemoryAiMemoryRepository(),
          portfolioService: portfolio,
          marketService: mktService,
          tokenIntelligence: tokenIntel,
          clock: fakeClock,
          logger: noopLogger,
        }),
      );

      const chatToolKeys = new Set(
        Object.keys(
          createOtakuAiTools({
            walletId: "w1",
            publicKey: samplePubkey,
            memoryRepository: new InMemoryAiMemoryRepository(),
            portfolioService: portfolio,
            marketService: mktService,
            tokenIntelligence: tokenIntel,
            clock: fakeClock,
            logger: noopLogger,
          }),
        ),
      );

      const autonomousToolKeys = new Set(
        Object.keys(
          createAutonomousAgentTools({
            agent: {
              id: "ag-1",
              ownerWalletId: "w1",
              ownerPublicKey: samplePubkey,
              name: "Scout",
              systemInstruction: "Watch SOL.",
              cdpWalletId: "cdp:ag-1",
              cdpWalletAddress: encodeBase58(new Uint8Array(32).fill(9)),
              status: "active",
              deploymentUiLabel: "Online",
              watchWallets: [],
              watchTwitter: [],
              taskConfig: {},
              aiModel: "gpt-5.2",
              createdAt: "2026-12-18T00:00:00.000Z",
              updatedAt: "2026-12-18T00:00:00.000Z",
              lastActiveAt: undefined,
            },
            signal: {
              signalId: "sig-1",
              agentId: "ag-1",
              ownerWalletId: "w1",
              type: "AGENT_BOOT",
              summary: "Boot",
              payload: {},
              createdAtMs: 1,
            },
            agentRepository: new InMemoryAgentRepository(),
            walletGateway: new FakeAgentWalletGateway(),
            portfolioService: portfolio,
            marketService: mktService,
            tokenIntelligence: tokenIntel,
            swapService: new SwapApplicationService({
              jupiterGateway: new HttpJupiterSwapGateway(harness.config.jupiter),
              transactionBroadcaster: new SolanaRpcProxyService({
                publicBaseUrl: harness.config.publicBaseUrl,
                upstream,
                tokenService: new ScopedRpcTokenService(
                  { secret: harness.config.rpcTokenSecret, ttlSeconds: 300 },
                  fakeClock,
                ),
                clock: fakeClock,
              }),
              cache: fakeCache,
            }),
            transactionBroadcaster: new SolanaRpcProxyService({
              publicBaseUrl: harness.config.publicBaseUrl,
              upstream,
              tokenService: new ScopedRpcTokenService(
                { secret: harness.config.rpcTokenSecret, ttlSeconds: 300 },
                fakeClock,
              ),
              clock: fakeClock,
            }),
            pushQueue: new InMemoryPushNotificationQueue(),
            clock: fakeClock,
            logger: noopLogger,
          }),
        ),
      );

      for (const sharedToolKey of sharedKeys) {
        expect(chatToolKeys.has(sharedToolKey)).toBe(true);
        expect(autonomousToolKeys.has(sharedToolKey)).toBe(true);
      }

      expect(autonomousToolKeys.has("executeAgentSwap")).toBe(true);
      expect(autonomousToolKeys.has("executeAgentTransfer")).toBe(true);
      expect(autonomousToolKeys.has("getAgentWalletInfo")).toBe(true);
      expect(autonomousToolKeys.has("notifyOwner")).toBe(true);
    } finally {
      harness.cleanup();
    }

    expect(
      otakuCardSchema.safeParse({
        type: "tx_executed",
        actionKind: "swap",
        title: "Executed Swap",
        txSignature: sampleSig,
        status: "confirmed",
        inputSymbol: "SOL",
        inputAmount: "0.5",
        outputSymbol: "BONK",
        outputAmount: "2000000",
        valueUsd: 90,
        slippageBps: 100,
        protocol: "Jupiter Swap v2",
        solscanUrl: `https://solscan.io/tx/${sampleSig}`,
        executedAt: "2026-12-18T12:00:00.000Z",
      }).success,
    ).toBe(true);

    expect(
      otakuCardSchema.safeParse({
        type: "agent_wallet_info",
        agentName: "Scout",
        walletAddress: samplePubkey,
        status: "active",
        totalValueUsd: 250,
        solBalance: 1.25,
        holdings: [],
        watchedWallets: [samplePubkey],
        watchedTwitter: ["otaku_finance"],
        lastActiveAt: null,
      }).success,
    ).toBe(true);

    expect(
      otakuCardSchema.safeParse({
        type: "agent_alert",
        severity: "critical",
        title: "Stop-Loss Triggered",
        summary: "Whale exited position",
        triggerSource: "wallet_activity",
        recommendedAction: "Review agent swap receipt",
        txSignature: sampleSig,
      }).success,
    ).toBe(true);
  });

  test("AgentSignalDispatcher retries transient errors, routes poison pills to DLQ, recovers stale pending entries, and serializes per-agent signals", async () => {
    const queue = new InMemoryAgentSignalQueue();
    const clock = new ManualClock(1_700_000_000_000);
    const logs: string[] = [];

    const logger = new StructuredJsonLogger((line) => {
      logs.push(line);
    });

    const executionOrder: string[] = [];

    const processor: AgentSignalProcessor = {
      async processSignal(job) {
        executionOrder.push(`${job.agentId}:${job.signalId}:attempt-${String(job.attempt ?? 1)}`);

        if (job.agentId === "agent-flaky") {
          return {
            processed: false,
            retryable: true,
            reason: "upstream_timeout",
            cardType: "none",
            stepsUsed: 0,
          };
        }

        // Simulate async delay so concurrency between agent-a and agent-b stays deterministic.
        await Bun.sleep(5);

        return {
          processed: true,
          retryable: false,
          reason: "completed",
          cardType: "agent_research",
          stepsUsed: 2,
        };
      },
    };

    const dispatcher = new AgentSignalDispatcher({
      signalQueue: queue,
      processor,
      clock,
      logger,
      maxConcurrentAgents: 3,
      defaultMaxAttempts: 2,
    });

    await queue.enqueue({
      signalId: "sig-a1",
      agentId: "agent-a",
      ownerWalletId: "w1",
      type: "USER_MESSAGE",
      summary: "First",
      payload: {},
      createdAtMs: clock.nowMs() - 250,
    });
    await queue.enqueue({
      signalId: "sig-a2",
      agentId: "agent-a",
      ownerWalletId: "w1",
      type: "USER_MESSAGE",
      summary: "Second",
      payload: {},
      createdAtMs: clock.nowMs() - 100,
    });
    await queue.enqueue({
      signalId: "sig-flaky",
      agentId: "agent-flaky",
      ownerWalletId: "w1",
      type: "WALLET_ACTIVITY",
      summary: "Transient",
      payload: {},
      createdAtMs: clock.nowMs() - 50,
      maxAttempts: 2,
    });

    const firstBatch = await queue.readNextBatch("c1", 10, 0);
    const firstSummary = await dispatcher.dispatchBatch(firstBatch);

    expect(firstSummary.received).toBe(3);
    expect(firstSummary.retried).toBe(1);
    expect(firstSummary.deadLettered).toBe(0);
    // Strict per-agent serialization ensures sig-a1 completes before sig-a2 for agent-a.
    const a1Index = executionOrder.indexOf("agent-a:sig-a1:attempt-1");
    const a2Index = executionOrder.indexOf("agent-a:sig-a2:attempt-1");

    expect(a1Index).toBeGreaterThanOrEqual(0);
    expect(a2Index).toBeGreaterThan(a1Index);

    // Second dispatch consumes the retried attempt=2 job and moves it to DLQ once maxAttempts is hit.
    const retryBatch = await queue.readNextBatch("c1", 10, 0);

    expect(retryBatch).toHaveLength(1);
    const retrySummary = await dispatcher.dispatchBatch(retryBatch);

    expect(retrySummary.deadLettered).toBe(1);
    expect(queue.deadLettered).toHaveLength(1);
    expect(queue.deadLettered[0]?.reason).toBe("upstream_timeout");

    // Stale pending recovery claims un-acked message and dispatches it cleanly.
    await queue.enqueue({
      signalId: "sig-stale",
      agentId: "agent-a",
      ownerWalletId: "w1",
      type: "RESUME",
      summary: "Recover",
      payload: {},
      createdAtMs: clock.nowMs(),
    });
    await queue.readNextBatch("crashed-worker", 10, 0);

    const recovered = await dispatcher.recoverStalePending("recovery-worker", 5);

    expect(recovered.received).toBe(1);
    expect(recovered.acked).toBe(1);
    expect(executionOrder.some((entry) => entry.includes("sig-stale"))).toBe(true);
    expect(logs.some((line) => line.includes("worker.agent_signal_dead_lettered"))).toBe(true);
  });
});
