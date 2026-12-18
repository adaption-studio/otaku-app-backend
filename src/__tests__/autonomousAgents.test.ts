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
import { TriggerOrderApplicationService } from "@/application/trigger/triggerUseCases.ts";
import type { AgentSignalJob } from "@/domain/agents/ports.ts";
import type { MemoryExtractionJob, MemoryExtractionQueue } from "@/domain/ai/ports.ts";
import { parseEnvironment } from "@/config/environment.ts";
import { otakuCardSchema } from "@/domain/ai/schemas.ts";
import { CoinGeckoHeliusTokenIntelligenceClient } from "@/infrastructure/ai/coingeckoHeliusTokenIntelligenceClient.ts";
import { HttpCryptoNewsAndSocialClient } from "@/infrastructure/ai/cryptoNewsAndSocialClient.ts";
import { HttpJupiterSwapGateway } from "@/infrastructure/jupiter/jupiterSwapClient.ts";
import { EncryptedTriggerSessionStore } from "@/infrastructure/jupiter/jupiterTriggerSessionStore.ts";
import { HttpJupiterTriggerV2Gateway } from "@/infrastructure/jupiter/jupiterTriggerV2Client.ts";
import { StructuredJsonLogger } from "@/infrastructure/logging/structuredLogger.ts";
import { CoinGeckoAndJupiterMarketClient } from "@/infrastructure/market/coingeckoAndJupiterMarketClient.ts";
import { SharedSolanaPricePool } from "@/infrastructure/market/sharedSolanaPricePool.ts";
import {
  FakeAgentWalletGateway,
  InMemoryAgentRepository,
  InMemoryAgentSignalQueue,
} from "@/infrastructure/memory/inMemoryAgentStores.ts";
import {
  InMemoryAgentMemoryGraphRepository,
  InMemoryAiMemoryRepository,
} from "@/infrastructure/memory/inMemoryAiStores.ts";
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

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const BONK_MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

const UNSAFE_MINT = encodeBase58(new Uint8Array(32).fill(81));

const LOW_LIQ_MINT = encodeBase58(new Uint8Array(32).fill(82));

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
  let simplePriceFetchCount = 0;
  let triggerCraftCalls = 0;
  let triggerVaultRegistered = false;
  let agentSolLamports = 2_000_000_000;
  const triggerAccessToken = "agent_trig_access_token_v1";
  const triggerRefreshToken = "agent_trig_refresh_token_v1";
  const triggerVaultPubkey = encodeBase58(new Uint8Array(32).fill(77));

  const tokenPrices = new Map<string, number>([
    [SOL_MINT, 200],
    [USDC_MINT, 1],
    [BONK_MINT, 0.00002],
    [UNSAFE_MINT, 0.01],
    [LOW_LIQ_MINT, 0.05],
  ]);

  const unsafeMints = new Set<string>([UNSAFE_MINT]);
  const lowLiquidityMints = new Set<string>([LOW_LIQ_MINT]);

  const mockBlockhash = encodeBase58(new Uint8Array(32).fill(9));

  const mockUpstreams = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);

      if (url.pathname === "/api/v3/simple/token_price/solana") {
        simplePriceFetchCount += 1;

        const requested = (url.searchParams.get("contract_addresses") ?? "")
          .split(",")
          .filter((entry) => entry.length > 0);

        const body: Record<string, { usd: number; usd_24h_change: number; usd_market_cap: number }> =
          {};

        for (const mint of requested) {
          const usd = tokenPrices.get(mint);

          if (usd !== undefined) {
            body[mint] = { usd, usd_24h_change: 4.5, usd_market_cap: 12_000_000 };
          }
        }

        return Response.json(body);
      }

      if (url.pathname === "/tokens/v2/search") {
        const queryMint = url.searchParams.get("query") ?? BONK_MINT;
        const price = tokenPrices.get(queryMint) ?? 0.01;
        const liquidity = lowLiquidityMints.has(queryMint) ? 5_000 : 250_000;

        return Response.json([
          {
            id: queryMint,
            name: queryMint === BONK_MINT ? "Bonk" : `Token ${queryMint.slice(0, 4)}`,
            symbol: queryMint === BONK_MINT ? "BONK" : "TOK",
            decimals: 5,
            usdPrice: price,
            mcap: 10_000_000,
            liquidity,
            isVerified: !unsafeMints.has(queryMint),
            audit: {
              mintAuthorityDisabled: !unsafeMints.has(queryMint),
              freezeAuthorityDisabled: !unsafeMints.has(queryMint),
              topHoldersPercentage: unsafeMints.has(queryMint) ? 68 : 14,
            },
          },
        ]);
      }

      if (url.pathname.startsWith("/v1/tokens/") && url.pathname.endsWith("/report")) {
        const mint = decodeURIComponent(
          url.pathname.slice("/v1/tokens/".length, -"/report".length),
        );

        const isUnsafe = unsafeMints.has(mint);

        return Response.json({
          rugged: isUnsafe,
          score: isUnsafe ? 9_500 : 120,
          score_normalised: isUnsafe ? 95 : 10,
          risks: isUnsafe
            ? [{ name: "Mutable mint authority", level: "danger", score: 500 }]
            : [],
        });
      }

      if (url.pathname.startsWith("/api/v3/onchain/networks/solana/tokens/")) {
        const cleanPath = url.pathname.slice("/api/v3/onchain/networks/solana/tokens/".length);
        const mint = decodeURIComponent(cleanPath.replace(/\/info$/u, ""));
        const price = tokenPrices.get(mint) ?? 0.01;
        const liquidity = lowLiquidityMints.has(mint) ? 5_000 : 250_000;

        return Response.json({
          data: {
            id: `solana_${mint}`,
            attributes: {
              address: mint,
              name: mint === BONK_MINT ? "Bonk" : `Token ${mint.slice(0, 4)}`,
              symbol: mint === BONK_MINT ? "BONK" : "TOK",
              decimals: 5,
              price_usd: String(price),
              market_cap_usd: "10000000",
              total_reserve_in_usd: String(liquidity),
            },
          },
        });
      }

      if (request.method === "POST" && url.pathname === "/trigger/v2/auth/challenge") {
        return Response.json({
          type: "message",
          challenge: "Sign in to Jupiter Trigger V2: nonce=agent_trig_001",
        });
      }

      if (request.method === "POST" && url.pathname === "/trigger/v2/auth/verify") {
        return Response.json({
          authMode: "access_refresh",
          accessToken: triggerAccessToken,
          refreshToken: triggerRefreshToken,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          tokenType: "Bearer",
        });
      }

      if (request.method === "GET" && url.pathname === "/trigger/v2/vault") {
        if (!triggerVaultRegistered) {
          return Response.json({ error: "Vault not registered" }, { status: 404 });
        }

        return Response.json({
          userPubkey: mockBlockhash,
          vaultPubkey: triggerVaultPubkey,
          privyVaultId: "privy_agent_vault_01",
        });
      }

      if (request.method === "GET" && url.pathname === "/trigger/v2/vault/register") {
        triggerVaultRegistered = true;

        return Response.json({
          userPubkey: mockBlockhash,
          vaultPubkey: triggerVaultPubkey,
          privyVaultId: "privy_agent_vault_01",
        });
      }

      if (request.method === "POST" && url.pathname === "/trigger/v2/deposit/craft") {
        triggerCraftCalls += 1;

        return Response.json({
          transaction: SAMPLE_UNSIGNED_TX_BASE64,
          requestId: `req_agent_dep_${triggerCraftCalls}`,
          receiverAddress: triggerVaultPubkey,
          mint: SOL_MINT,
          amount: "200000000",
          tokenDecimals: 9,
        });
      }

      if (request.method === "POST" && url.pathname === "/trigger/v2/orders/price") {
        return Response.json({
          id: "order_agent_limit_001",
          txSignature: encodeBase58(new Uint8Array(64).fill(11)),
          depositConfirmed: true,
        });
      }

      if (request.method === "POST" && url.pathname === "/trigger/v2/orders/dca") {
        return Response.json({
          id: "order_agent_dca_001",
          txSignature: encodeBase58(new Uint8Array(64).fill(12)),
          depositConfirmed: true,
        });
      }

      if (request.method === "GET" && url.pathname === "/trigger/v2/orders/history") {
        return Response.json({
          orders: [
            {
              id: "order_agent_limit_001",
              orderType: "single",
              orderState: "active",
              inputMint: BONK_MINT,
              initialInputAmount: "10000000",
              remainingInputAmount: "10000000",
              outputMint: SOL_MINT,
              triggerMint: BONK_MINT,
              triggerCondition: "above",
              triggerPriceUsd: 0.00005,
              slippageBps: 50,
              expiresAt: Date.now() + 86_400_000,
              createdAt: Date.now(),
              fillPercent: 0,
              trailingBps: null,
            },
          ],
        });
      }

      if (
        request.method === "POST" &&
        url.pathname === "/trigger/v2/orders/price/cancel/order_agent_limit_001"
      ) {
        return Response.json({
          id: "order_agent_limit_001",
          transaction: SAMPLE_UNSIGNED_TX_BASE64,
          requestId: "req_cancel_agent_001",
        });
      }

      if (
        request.method === "POST" &&
        url.pathname === "/trigger/v2/orders/price/confirm-cancel/order_agent_limit_001"
      ) {
        return Response.json({
          id: "order_agent_limit_001",
          txSignature: encodeBase58(new Uint8Array(64).fill(13)),
        });
      }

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
              nativeBalance: {
                lamports: agentSolLamports,
                price_per_sol: tokenPrices.get(SOL_MINT) ?? 200,
              },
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

        if (rpc.success && rpc.data.method === "getAccountInfo") {
          const mintBuf = Buffer.alloc(82, 0);

          mintBuf[44] = 5;
          mintBuf[45] = 1;

          return Response.json({
            jsonrpc: "2.0",
            id: "1",
            result: {
              value: {
                owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
                data: [mintBuf.toString("base64"), "base64"],
              },
            },
          });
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

  const pricePool = new SharedSolanaPricePool({
    upstream: marketClient,
    cache,
    clock,
    logger,
  });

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
    priceGateway: pricePool,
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
    baseHref,
  );

  const triggerService = new TriggerOrderApplicationService({
    gateway: new HttpJupiterTriggerV2Gateway(config.jupiter, logger),
    sessionStore: new EncryptedTriggerSessionStore(cache, config.jwtAccessSecret),
    clock,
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
    transactionBroadcaster: rpcProxyService,
    cache,
  });

  const agentRepository = new InMemoryAgentRepository();
  const walletGateway = new FakeAgentWalletGateway();
  const signalQueue = new InMemoryAgentSignalQueue();
  const pushQueue = new InMemoryPushNotificationQueue();
  const memoryGraph = new InMemoryAgentMemoryGraphRepository();
  const extractionJobs: MemoryExtractionJob[] = [];

  const memoryExtractionQueue: MemoryExtractionQueue = {
    async enqueue(job) {
      extractionJobs.push(job);
    },
  };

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
    memoryGraph,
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
      transactionGateway: heliusClient,
      newsSocialGateway,
      triggerService,
      pricePool,
      memoryGraph,
      memoryExtractionQueue,
      onAddressesChanged: () => {
        addressChangedNotifications += 1;
      },
      cache,
      clock,
      logger,
    });
  };

  return {
    config,
    baseHref,
    clock,
    cache,
    server,
    agentRepository,
    walletGateway,
    signalQueue,
    pushQueue,
    memoryGraph,
    extractionJobs,
    pricePool,
    portfolioService,
    marketService,
    tokenIntelligence,
    swapService,
    triggerService,
    transactionBroadcaster: rpcProxyService,
    transferBuilder,
    transactionGateway: heliusClient,
    newsSocialGateway,
    createRunner,
    setLatestTweetId: (id: string) => {
      latestTweetId = id;
    },
    setTokenPrice: (mint: string, usd: number) => {
      tokenPrices.set(mint, usd);
    },
    setAgentSolLamports: (lamports: number) => {
      agentSolLamports = lamports;
    },
    getSimplePriceFetchCount: () => simplePriceFetchCount,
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

  test("integrates Relate by Neo4j per-agent memory (recall, secret guard, auto-extraction, delete cleanup) and STRATEGY_HEARTBEAT cadence", async () => {
    const harness = createAgentTestHarness();

    try {
      const owner = await registerWallet(harness.server.url);

      const activeCreateRes = await fetch(new URL("/api/v1/agents/create", harness.server.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${owner.accessToken}`,
        },
        body: JSON.stringify({
          agentName: "Relate Trader",
          systemInstruction: "Remember whale lessons and check BONK momentum every 5 minutes.",
          watchWallets: [],
          watchTwitter: [],
          taskConfig: { heartbeatMinutes: 5 },
        }),
      });

      const activeAgent = z
        .object({ success: z.literal(true), agent: agentSummarySchema })
        .parse(await activeCreateRes.json()).agent;

      const optOutRes = await fetch(new URL("/api/v1/agents/create", harness.server.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${owner.accessToken}`,
        },
        body: JSON.stringify({
          agentName: "Manual Only",
          systemInstruction: "Only respond when messaged.",
          watchWallets: [],
          watchTwitter: [],
          taskConfig: { heartbeatMinutes: 0 },
        }),
      });

      const optOutAgent = z
        .object({ success: z.literal(true), agent: agentSummarySchema })
        .parse(await optOutRes.json()).agent;

      // Seed Relate graph facts for this agent and verify unrelated wallet facts stay isolated.
      await harness.memoryGraph.recordEpisodeAndFacts({
        walletId: `agent:${activeAgent.id}`,
        sessionId: "seed-1",
        episodeId: "ep-seed-1",
        kind: "explicit_memory",
        occurredAt: harness.clock.nowDate(),
        text: "Avoid chasing green candles on BONK after 300% pump.",
        entities: [{ key: "token:BONK", name: "BONK", entityType: "token" }],
        facts: [
          {
            id: "fact-seed-1",
            slot: "lesson/chase",
            text: "Avoid chasing green candles on BONK after 300% pump.",
            aboutKeys: ["token:BONK"],
            validFrom: harness.clock.nowDate(),
            embedding: null,
          },
        ],
      });
      await harness.memoryGraph.recordEpisodeAndFacts({
        walletId: "other-wallet-isolated",
        sessionId: "seed-other",
        episodeId: "ep-seed-other",
        kind: "explicit_memory",
        occurredAt: harness.clock.nowDate(),
        text: "TOP_SECRET_OTHER_WALLET_FACT",
        entities: [],
        facts: [
          {
            id: "fact-other-1",
            slot: "private/secret",
            text: "TOP_SECRET_OTHER_WALLET_FACT",
            aboutKeys: [],
            validFrom: harness.clock.nowDate(),
            embedding: null,
          },
        ],
      });

      // Heartbeat sweep enqueues STRATEGY_HEARTBEAT only for activeAgent (optOutAgent has heartbeatMinutes=0).
      const firstSweep = await harness.agentRepository.listActiveAgents();

      expect(firstSweep).toHaveLength(2);

      const runner = harness.createRunner({ value: 0 });
      const sweep1 = await runner.enqueueStrategyHeartbeats();

      expect(sweep1.activeAgents).toBe(2);
      expect(sweep1.enqueuedSignals).toBe(1);

      const heartbeatJob = harness.signalQueue.enqueued.find(
        (job) => job.type === "STRATEGY_HEARTBEAT" && job.agentId === activeAgent.id,
      );

      expect(heartbeatJob).toBeDefined();

      // Immediate second sweep within 15m cooldown skips.
      const sweep2 = await runner.enqueueStrategyHeartbeats();

      expect(sweep2.enqueuedSignals).toBe(0);

      // After advancing past 5m cooldown (staying within 15m JWT window), sweep enqueues another heartbeat.
      harness.clock.advanceByMs(6 * 60 * 1_000);
      const sweep3 = await runner.enqueueStrategyHeartbeats();

      expect(sweep3.enqueuedSignals).toBe(1);

      // Process signal with a model spy confirming Relate facts are injected & post-run extraction queues.
      const capturedPrompts: string[] = [];
      let callIdx = 0;

      const spyModel = new MockLanguageModelV3({
        doGenerate: async (options) => {
          callIdx += 1;

          for (const part of options.prompt) {
            if (part.role === "user") {
              const userText = part.content
                .map((item) => (item.type === "text" ? item.text : ""))
                .join("\n");

              capturedPrompts.push(userText);
            }
          }

          if (callIdx === 1) {
            return {
              content: [
                {
                  type: "tool-call",
                  toolCallId: "tc_mem_secret",
                  toolName: "agentLongTermMemory",
                  input: JSON.stringify({
                    action: "save",
                    topicKey: "bad/seed",
                    note: "abandon ability able about above absent absorb abstract absurd abuse access accident",
                  }),
                },
                {
                  type: "tool-call",
                  toolCallId: "tc_mem_save",
                  toolName: "agentLongTermMemory",
                  input: JSON.stringify({
                    action: "save",
                    topicKey: "whale/momentum",
                    note: "Wait for 15m pullback confirmation before adding SOL size.",
                  }),
                },
              ],
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: {
                inputTokens: { total: 30, noCache: 30, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 15, text: 0, reasoning: 0 },
              },
              warnings: [],
            };
          }

          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  content: "Heartbeat checked: recalled prior BONK discipline and stood by.",
                  card: { type: "conversation" },
                }),
              },
            ],
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 10, text: 10, reasoning: 0 },
            },
            warnings: [],
          };
        },
      });

      const spyRunner = new AgentCoroutineRunnerService({
        agentRepository: harness.agentRepository,
        walletGateway: harness.walletGateway,
        signalQueue: harness.signalQueue,
        modelProvider: {
          resolveModel: async () => ok(spyModel),
        },
        portfolioService: new PortfolioApplicationService({
          holdingsGateway: new HeliusDasAndWebhookClient(
            harness.config.solanaRpc,
            harness.config.heliusWebhook,
            new StructuredJsonLogger(() => {}),
          ),
          priceGateway: new CoinGeckoAndJupiterMarketClient(
            harness.config.coingecko,
            harness.config.jupiter,
            new StructuredJsonLogger(() => {}),
          ),
          nftCollectionGateway: new CoinGeckoAndJupiterMarketClient(
            harness.config.coingecko,
            harness.config.jupiter,
            new StructuredJsonLogger(() => {}),
          ),
          historyGateway: new HeliusDasAndWebhookClient(
            harness.config.solanaRpc,
            harness.config.heliusWebhook,
            new StructuredJsonLogger(() => {}),
          ),
          domainResolver: new OnChainSnsDomainResolver(
            new HttpSolanaRpcUpstream(harness.config.solanaRpc, new StructuredJsonLogger(() => {})),
            new StructuredJsonLogger(() => {}),
          ),
          snapshotRepository: new InMemoryWalletAndReferralStore(),
          webhookRegistry: new InMemoryWalletAndReferralStore(),
          cache: new InMemoryKeyValueCache(harness.clock),
          clock: harness.clock,
          logger: new StructuredJsonLogger(() => {}),
          profileRepository: new InMemoryWalletAndReferralStore(),
        }),
        marketService: new MarketDiscoveryApplicationService({
          gateway: new CoinGeckoAndJupiterMarketClient(
            harness.config.coingecko,
            harness.config.jupiter,
            new StructuredJsonLogger(() => {}),
          ),
          cache: new InMemoryKeyValueCache(harness.clock),
          logger: new StructuredJsonLogger(() => {}),
        }),
        tokenIntelligence: new CoinGeckoHeliusTokenIntelligenceClient(
          harness.config.coingecko,
          harness.config.jupiter,
          new HttpSolanaRpcUpstream(harness.config.solanaRpc, new StructuredJsonLogger(() => {})),
          new StructuredJsonLogger(() => {}),
          harness.baseHref,
        ),
        swapService: new SwapApplicationService({
          jupiterGateway: new HttpJupiterSwapGateway(harness.config.jupiter),
          transactionBroadcaster: {
            broadcastSignedTransaction: async () => ok(encodeBase58(new Uint8Array(64).fill(5))),
          },
          cache: new InMemoryKeyValueCache(harness.clock),
        }),
        transactionBroadcaster: {
          broadcastSignedTransaction: async () => ok(encodeBase58(new Uint8Array(64).fill(5))),
        },
        pushQueue: harness.pushQueue,
        memoryGraph: harness.memoryGraph,
        memoryExtractionQueue: {
          async enqueue(job) {
            harness.extractionJobs.push(job);
          },
        },
        cache: new InMemoryKeyValueCache(harness.clock),
        clock: harness.clock,
        logger: new StructuredJsonLogger(() => {}),
      });

      if (heartbeatJob === undefined) {
        throw new Error("Expected heartbeat job");
      }

      const spyOutcome = await spyRunner.processSignal(heartbeatJob);

      expect(spyOutcome.processed).toBe(true);
      expect(capturedPrompts[0]).toContain("AGENT IDENTITY & STRATEGY:");
      expect(capturedPrompts[1]).toContain("Avoid chasing green candles on BONK after 300% pump.");
      expect(capturedPrompts[1]).not.toContain("TOP_SECRET_OTHER_WALLET_FACT");

      // Verify secret seed mnemonic was blocked and durable pullback lesson was saved to Relate.
      const savedFacts = await harness.memoryGraph.recall({
        walletId: `agent:${activeAgent.id}`,
        queryVector: null,
        queryText: "pullback",
        limit: 10,
      });

      expect(savedFacts.ok).toBe(true);

      if (savedFacts.ok) {
        expect(savedFacts.value.some((f) => f.slot.endsWith("kv/whale/momentum"))).toBe(true);
        expect(savedFacts.value.some((f) => f.slot.includes("bad/seed"))).toBe(false);
      }

      // Post-run MemoryExtractionJob queued cleanly for agent:<id>.
      expect(harness.extractionJobs).toHaveLength(1);
      expect(harness.extractionJobs[0]?.walletId).toBe(`agent:${activeAgent.id}`);

      // Deleting agent clears Relate graph memory for that agent without touching optOutAgent or other wallets.
      const delRes = await fetch(new URL(`/api/v1/agents/${activeAgent.id}`, harness.server.url), {
        method: "DELETE",
        headers: { Authorization: `Bearer ${owner.accessToken}` },
      });

      expect(delRes.status).toBe(200);

      const postDeleteFacts = await harness.memoryGraph.recall({
        walletId: `agent:${activeAgent.id}`,
        queryVector: null,
        queryText: "",
        limit: 10,
      });

      expect(postDeleteFacts.ok).toBe(true);

      if (postDeleteFacts.ok) {
        expect(postDeleteFacts.value).toHaveLength(0);
      }

      expect(optOutAgent.id).not.toBe(activeAgent.id);
    } finally {
      harness.cleanup();
    }
  });

  test("shares cached prices via SharedSolanaPricePool across user portfolios and agent price sweeps", async () => {
    const harness = createAgentTestHarness();

    try {
      const owner = await registerWallet(harness.server.url);

      const createRes = await fetch(new URL("/api/v1/agents/create", harness.server.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${owner.accessToken}`,
        },
        body: JSON.stringify({
          agentName: "Price Pool Agent",
          systemInstruction: "Share price cache.",
        }),
      });

      const created = z
        .object({ success: z.literal(true), agent: agentSummarySchema })
        .parse(await createRes.json());

      // Concurrent user & agent price pool lookups coalesce into 1 upstream fetch.
      const [batchA, batchB] = await Promise.all([
        harness.pricePool.fetchTokenPrices([SOL_MINT, BONK_MINT]),
        harness.pricePool.fetchTokenPrices([SOL_MINT, BONK_MINT]),
      ]);

      expect(batchA.ok).toBe(true);
      expect(batchB.ok).toBe(true);
      expect(harness.getSimplePriceFetchCount()).toBe(1);

      // Register a price alert for BONK and run an immediate sweep within the 60s fresh window.
      await harness.agentRepository.createPriceAlert({
        id: Bun.randomUUIDv7(),
        agentId: created.agent.id,
        ownerWalletId: owner.wallet.id,
        mintAddress: BONK_MINT,
        symbol: "BONK",
        direction: "above",
        targetPriceUsd: 0.00001,
        note: "Breakout alert",
      });

      const runner = harness.createRunner({ value: 0 });
      const sweep = await runner.evaluatePriceAlerts();

      expect(sweep.triggeredAlerts).toBe(1);
      expect(harness.getSimplePriceFetchCount()).toBe(1);

      // Repeat sweep does not double-fire already triggered alert.
      const repeatSweep = await runner.evaluatePriceAlerts();

      expect(repeatSweep.activeAlerts).toBe(0);
      expect(repeatSweep.triggeredAlerts).toBe(0);
    } finally {
      harness.cleanup();
    }
  });

  test("enforces swap risk guardrails and trips daily-loss circuit breaker automatically", async () => {
    const harness = createAgentTestHarness();

    try {
      const owner = await registerWallet(harness.server.url);

      const createRes = await fetch(new URL("/api/v1/agents/create", harness.server.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${owner.accessToken}`,
        },
        body: JSON.stringify({
          agentName: "Risk Guarded Bot",
          systemInstruction: "Trade strictly within risk limits.",
          taskConfig: {
            maxTradeSol: 0.5,
            maxTradePctOfPortfolio: 50,
            minLiquidityUsd: 25_000,
            blockUnsafeTokens: true,
            tokenCooldownSeconds: 300,
            dailyLossLimitPct: 10,
          },
        }),
      });

      const created = z
        .object({ success: z.literal(true), agent: agentSummarySchema })
        .parse(await createRes.json());

      const storedOpt = await harness.agentRepository.findById(created.agent.id);

      if (!storedOpt.present) {
        throw new Error("Expected agent record");
      }

      const agent = storedOpt.value;

      const tools = createAutonomousAgentTools({
        agent,
        signal: {
          signalId: Bun.randomUUIDv7(),
          agentId: agent.id,
          ownerWalletId: agent.ownerWalletId,
          type: "STRATEGY_HEARTBEAT",
          summary: "Check risk guards",
          payload: {},
          createdAtMs: harness.clock.nowMs(),
        },
        agentRepository: harness.agentRepository,
        walletGateway: harness.walletGateway,
        signalQueue: harness.signalQueue,
        portfolioService: harness.portfolioService,
        marketService: harness.marketService,
        tokenIntelligence: harness.tokenIntelligence,
        swapService: harness.swapService,
        transactionBroadcaster: harness.transactionBroadcaster,
        pushQueue: harness.pushQueue,
        transferBuilder: harness.transferBuilder,
        pricePool: harness.pricePool,
        cache: harness.cache,
        clock: harness.clock,
        logger: new StructuredJsonLogger(() => {}),
      });

      const swapTool = tools["executeAgentSwap"];

      if (swapTool === undefined || swapTool.execute === undefined) {
        throw new Error("Expected executeAgentSwap tool");
      }

      // 1) Blocks oversized trade (> maxTradeSol).
      const oversized = z
        .object({ ok: z.boolean(), error: z.string().optional() })
        .parse(
          await swapTool.execute(
            {
              inputMint: SOL_MINT,
              outputMint: BONK_MINT,
              amountDecimal: "0.9",
              slippageBps: 100,
            },
            { toolCallId: "rg_1", messages: [], context: {} },
          ),
        );

      expect(oversized.ok).toBe(false);
      expect(oversized.error).toContain("maxTradeSol");

      // 2) Blocks unsafe token (RugCheck failure).
      const unsafeSwap = z
        .object({ ok: z.boolean(), error: z.string().optional() })
        .parse(
          await swapTool.execute(
            {
              inputMint: SOL_MINT,
              outputMint: UNSAFE_MINT,
              amountDecimal: "0.2",
              slippageBps: 100,
            },
            { toolCallId: "rg_2", messages: [], context: {} },
          ),
        );

      expect(unsafeSwap.ok).toBe(false);
      expect(unsafeSwap.error).toContain("rug safety audit");

      // 3) Blocks low-liquidity token.
      const lowLiqSwap = z
        .object({ ok: z.boolean(), error: z.string().optional() })
        .parse(
          await swapTool.execute(
            {
              inputMint: SOL_MINT,
              outputMint: LOW_LIQ_MINT,
              amountDecimal: "0.2",
              slippageBps: 100,
            },
            { toolCallId: "rg_3", messages: [], context: {} },
          ),
        );

      expect(lowLiqSwap.ok).toBe(false);
      expect(lowLiqSwap.error).toContain("liquidity");

      // 4) Valid swap succeeds, then cooldown blocks immediate re-entry.
      const validSwap = z
        .object({ ok: z.boolean() })
        .parse(
          await swapTool.execute(
            {
              inputMint: SOL_MINT,
              outputMint: BONK_MINT,
              amountDecimal: "0.2",
              slippageBps: 100,
            },
            { toolCallId: "rg_4", messages: [], context: {} },
          ),
        );

      expect(validSwap.ok).toBe(true);

      const cooldownSwap = z
        .object({ ok: z.boolean(), error: z.string().optional() })
        .parse(
          await swapTool.execute(
            {
              inputMint: SOL_MINT,
              outputMint: BONK_MINT,
              amountDecimal: "0.2",
              slippageBps: 100,
            },
            { toolCallId: "rg_5", messages: [], context: {} },
          ),
        );

      expect(cooldownSwap.ok).toBe(false);
      expect(cooldownSwap.error).toContain("cooldown");

      // 5) Circuit breaker: establish baseline equity (2 SOL = $400), then simulate 25% loss.
      const runner = harness.createRunner({ value: 0 });

      const baselineSignal: AgentSignalJob = {
        signalId: Bun.randomUUIDv7(),
        agentId: agent.id,
        ownerWalletId: agent.ownerWalletId,
        type: "STRATEGY_HEARTBEAT",
        summary: "Establish baseline",
        payload: {},
        createdAtMs: harness.clock.nowMs(),
      };

      await runner.processSignal(baselineSignal);

      harness.clock.advanceByMs(65_000);
      harness.setAgentSolLamports(1_400_000_000);

      const breakerOutcome = await runner.processSignal({
        ...baselineSignal,
        signalId: Bun.randomUUIDv7(),
      });

      expect(breakerOutcome.processed).toBe(false);
      expect(breakerOutcome.reason).toBe("circuit_breaker_tripped");

      const pausedAgent = await harness.agentRepository.findById(agent.id);

      expect(pausedAgent.present && pausedAgent.value.status).toBe("stopped");
      expect(
        harness.pushQueue.jobs.some((msg) => msg.eventType === "AGENT_CIRCUIT_BREAKER"),
      ).toBe(true);
    } finally {
      harness.cleanup();
    }
  });

  test("creates Trigger V2 limit order via CDP signMessage, self-manages watchlist/heartbeat, and learns from profitable trade post-mortem", async () => {
    const harness = createAgentTestHarness();

    try {
      const owner = await registerWallet(harness.server.url);

      const createRes = await fetch(new URL("/api/v1/agents/create", harness.server.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${owner.accessToken}`,
        },
        body: JSON.stringify({
          agentName: "Self-Learning Trader",
          systemInstruction: "Automate TP/SL and inspect winning exits.",
          taskConfig: {
            tokenCooldownSeconds: 0,
            maxTradePctOfPortfolio: 100,
          },
        }),
      });

      const created = z
        .object({ success: z.literal(true), agent: agentSummarySchema })
        .parse(await createRes.json());

      const storedOpt = await harness.agentRepository.findById(created.agent.id);

      if (!storedOpt.present) {
        throw new Error("Expected agent record");
      }

      const agent = storedOpt.value;
      const beforeAddrChanges = harness.getAddressChangedNotifications();

      const tools = createAutonomousAgentTools({
        agent,
        signal: {
          signalId: Bun.randomUUIDv7(),
          agentId: agent.id,
          ownerWalletId: agent.ownerWalletId,
          type: "STRATEGY_HEARTBEAT",
          summary: "Execute and manage strategy",
          payload: {},
          createdAtMs: harness.clock.nowMs(),
        },
        agentRepository: harness.agentRepository,
        walletGateway: harness.walletGateway,
        signalQueue: harness.signalQueue,
        portfolioService: harness.portfolioService,
        marketService: harness.marketService,
        tokenIntelligence: harness.tokenIntelligence,
        swapService: harness.swapService,
        transactionBroadcaster: harness.transactionBroadcaster,
        pushQueue: harness.pushQueue,
        transferBuilder: harness.transferBuilder,
        transactionGateway: harness.transactionGateway,
        newsSocialGateway: harness.newsSocialGateway,
        triggerService: harness.triggerService,
        pricePool: harness.pricePool,
        memoryGraph: harness.memoryGraph,
        cache: harness.cache,
        onAddressesChanged: () => {
          // Verify wiring directly via a spy-able harness action below.
        },
        clock: harness.clock,
        logger: new StructuredJsonLogger(() => {}),
      });

      // 1) Jupiter Trigger V2 autonomous limit order (uses CDP signMessage + signTransaction).
      const limitTool = tools["createAgentLimitOrder"];

      if (limitTool === undefined || limitTool.execute === undefined) {
        throw new Error("Expected createAgentLimitOrder");
      }

      const orderRes = z
        .object({ ok: z.boolean(), orderId: z.string() })
        .parse(
          await limitTool.execute(
            {
              orderKind: "single",
              inputMint: SOL_MINT,
              outputMint: BONK_MINT,
              triggerMint: BONK_MINT,
              amountDecimal: "0.2",
              triggerCondition: "below",
              triggerPriceUsd: 0.000015,
              tpPriceUsd: null,
              slPriceUsd: null,
              slippageBps: 50,
              expiresInDays: 7,
            },
            { toolCallId: "trig_1", messages: [], context: {} },
          ),
        );

      expect(orderRes.ok).toBe(true);
      expect(orderRes.orderId).toBe("order_agent_limit_001");

      // 2) Watchlist & dynamic heartbeat self-management.
      const extraWhale = encodeBase58(new Uint8Array(32).fill(55));
      let watchlistHookCalls = 0;

      const runnerTools = createAutonomousAgentTools({
        agent,
        signal: {
          signalId: Bun.randomUUIDv7(),
          agentId: agent.id,
          ownerWalletId: agent.ownerWalletId,
          type: "STRATEGY_HEARTBEAT",
          summary: "Update config",
          payload: {},
          createdAtMs: harness.clock.nowMs(),
        },
        agentRepository: harness.agentRepository,
        walletGateway: harness.walletGateway,
        signalQueue: harness.signalQueue,
        portfolioService: harness.portfolioService,
        marketService: harness.marketService,
        tokenIntelligence: harness.tokenIntelligence,
        swapService: harness.swapService,
        transactionBroadcaster: harness.transactionBroadcaster,
        pushQueue: harness.pushQueue,
        transferBuilder: harness.transferBuilder,
        triggerService: harness.triggerService,
        pricePool: harness.pricePool,
        memoryGraph: harness.memoryGraph,
        cache: harness.cache,
        onAddressesChanged: () => {
          watchlistHookCalls += 1;
        },
        clock: harness.clock,
        logger: new StructuredJsonLogger(() => {}),
      });

      const watchTool = runnerTools["manageAgentWatchlist"];
      const hbTool = runnerTools["updateAgentHeartbeat"];

      if (watchTool?.execute === undefined || hbTool?.execute === undefined) {
        throw new Error("Expected watchlist/heartbeat tools");
      }

      const walletWatchRes = z
        .object({ ok: z.boolean(), watchWallets: z.array(z.string()), watchTwitter: z.array(z.string()) })
        .parse(
          await watchTool.execute(
            { action: "add_wallet", value: extraWhale },
            { toolCallId: "wl_1", messages: [], context: {} },
          ),
        );

      expect(walletWatchRes.ok).toBe(true);

      const watchRes = z
        .object({ ok: z.boolean(), watchWallets: z.array(z.string()), watchTwitter: z.array(z.string()) })
        .parse(
          await watchTool.execute(
            { action: "add_twitter", value: "@JupiterExchange" },
            { toolCallId: "wl_2", messages: [], context: {} },
          ),
        );

      expect(watchRes.ok).toBe(true);
      expect(watchRes.watchWallets).toContain(extraWhale);
      expect(watchRes.watchTwitter).toContain("JupiterExchange");
      expect(watchlistHookCalls).toBe(2);

      const hbRes = z
        .object({ ok: z.boolean(), heartbeatMinutes: z.number() })
        .parse(
          await hbTool.execute(
            { heartbeatMinutes: 5 },
            { toolCallId: "hb_1", messages: [], context: {} },
          ),
        );

      expect(hbRes.ok).toBe(true);
      expect(hbRes.heartbeatMinutes).toBe(5);
      expect(beforeAddrChanges).toBeGreaterThanOrEqual(0);

      // 3) Buy BONK -> price rallies -> sell BONK -> cost-basis PnL > 0 enqueues TRADE_POSTMORTEM.
      const swapTool = tools["executeAgentSwap"];

      if (swapTool === undefined || swapTool.execute === undefined) {
        throw new Error("Expected executeAgentSwap");
      }

      const buyRes = z
        .object({ ok: z.boolean() })
        .parse(
          await swapTool.execute(
            {
              inputMint: SOL_MINT,
              outputMint: BONK_MINT,
              amountDecimal: "0.5",
              slippageBps: 100,
            },
            { toolCallId: "pm_buy", messages: [], context: {} },
          ),
        );

      expect(buyRes.ok).toBe(true);

      // Price rises 2x ($0.00002 -> $0.00004) after cache advance.
      harness.clock.advanceByMs(65_000);
      harness.setTokenPrice(BONK_MINT, 0.00004);

      const sellRes = z
        .object({ ok: z.boolean(), realizedPnlUsd: z.number().optional() })
        .parse(
          await swapTool.execute(
            {
              inputMint: BONK_MINT,
              outputMint: SOL_MINT,
              amountDecimal: "1000000",
              slippageBps: 100,
            },
            { toolCallId: "pm_sell", messages: [], context: {} },
          ),
        );

      expect(sellRes.ok).toBe(true);
      expect(sellRes.realizedPnlUsd).toBeGreaterThan(0);

      const postmortemJob = harness.signalQueue.enqueued.find(
        (job) => job.type === "TRADE_POSTMORTEM" && job.agentId === agent.id,
      );

      expect(postmortemJob).toBeDefined();

      // 4) Run coroutine runner on TRADE_POSTMORTEM: inspects safety/history + saves winning lesson to Relate.
      let postmortemCalls = 0;

      const postmortemModel = new MockLanguageModelV3({
        doGenerate: async () => {
          postmortemCalls += 1;

          if (postmortemCalls === 1) {
            return {
              content: [
                {
                  type: "tool-call",
                  toolCallId: "pm_safety",
                  toolName: "checkTokenSafety",
                  input: JSON.stringify({ mintAddress: BONK_MINT }),
                },
                {
                  type: "tool-call",
                  toolCallId: "pm_save",
                  toolName: "agentLongTermMemory",
                  input: JSON.stringify({
                    action: "save",
                    topicKey: "win/bonk_whale_catalyst",
                    note: "BONK 2x gain coincided with clean RugCheck score and whale inflow.",
                  }),
                },
              ],
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: {
                inputTokens: { total: 30, noCache: 30, cacheRead: 0, cacheWrite: 0 },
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
                  content: "Post-mortem completed: profitable BONK exit driven by clean token safety and whale inflow.",
                  card: {
                    type: "agent_research",
                    title: "Profitable Trade Post-Mortem: BONK",
                    topic: "Winning Exit Attribution",
                    sentiment: "bullish",
                    confidence: "high",
                    summary: "Realized +$20 profit selling BONK after 2x rally.",
                    keyFindings: ["Zero rug risk flags", "Saved driver lesson to Relate"],
                    risks: ["High meme volatility"],
                    referencedMints: [BONK_MINT],
                    sources: [{ label: "Solana On-Chain History", url: "https://solscan.io" }],
                  },
                }),
              },
            ],
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: { total: 25, noCache: 25, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 15, text: 15, reasoning: 0 },
            },
            warnings: [],
          };
        },
      });

      const postmortemRunner = new AgentCoroutineRunnerService({
        agentRepository: harness.agentRepository,
        walletGateway: harness.walletGateway,
        signalQueue: harness.signalQueue,
        modelProvider: {
          resolveModel: async () => ok(postmortemModel),
        },
        portfolioService: harness.portfolioService,
        marketService: harness.marketService,
        tokenIntelligence: harness.tokenIntelligence,
        swapService: harness.swapService,
        transactionBroadcaster: harness.transactionBroadcaster,
        pushQueue: harness.pushQueue,
        transactionGateway: harness.transactionGateway,
        newsSocialGateway: harness.newsSocialGateway,
        triggerService: harness.triggerService,
        pricePool: harness.pricePool,
        memoryGraph: harness.memoryGraph,
        cache: harness.cache,
        clock: harness.clock,
        logger: new StructuredJsonLogger(() => {}),
      });

      if (postmortemJob === undefined) {
        throw new Error("Expected TRADE_POSTMORTEM job");
      }

      const pmOutcome = await postmortemRunner.processSignal(postmortemJob);

      expect(pmOutcome.processed).toBe(true);
      expect(pmOutcome.cardType).toBe("agent_research");

      const recalledWin = await harness.memoryGraph.recall({
        walletId: `agent:${agent.id}`,
        queryVector: null,
        queryText: "bonk",
        limit: 10,
      });

      expect(recalledWin.ok).toBe(true);

      if (recalledWin.ok) {
        expect(recalledWin.value.some((f) => f.slot.endsWith("kv/win/bonk_whale_catalyst"))).toBe(true);
      }
    } finally {
      harness.cleanup();
    }
  });
});
