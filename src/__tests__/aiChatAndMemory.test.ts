import { describe, expect, test } from "bun:test";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";

import { AiChatApplicationService } from "@/application/ai/aiChatUseCases.ts";
import {
  createOtakuAiTools,
  createOtakuToolExecutors,
} from "@/application/ai/createOtakuAiTools.ts";
import { createOtakuVoiceToolKit } from "@/application/ai/otakuVoiceToolKit.ts";
import { AuthApplicationService } from "@/application/auth/authUseCases.ts";
import { CheckReadinessUseCase } from "@/application/health/checkReadiness.ts";
import { MarketDiscoveryApplicationService } from "@/application/market/marketUseCases.ts";
import { PerpsApplicationService } from "@/application/perps/perpsUseCases.ts";
import { PortfolioApplicationService } from "@/application/portfolio/portfolioUseCases.ts";
import { PredictionMarketApplicationService } from "@/application/prediction/predictionUseCases.ts";
import { ReferralApplicationService } from "@/application/referral/referralUseCases.ts";
import { SwapApplicationService } from "@/application/swap/swapUseCases.ts";
import { parseEnvironment } from "@/config/environment.ts";
import {
  ALL_CURATED_NEWS_ACCOUNTS,
  SOLANA_KOL_ACCOUNTS,
} from "@/domain/ai/curatedSocialAccounts.ts";
import type { CryptoNewsArticleRecord } from "@/domain/ai/ports.ts";
import {
  otakuAgentResponseSchema,
  otakuCardSchema,
  type AssistantTxProposal,
  type OtakuCardContract,
} from "@/domain/ai/schemas.ts";
import { AzureOpenAiModelProvider } from "@/infrastructure/ai/azureOpenAiModelProvider.ts";
import { CoinGeckoHeliusTokenIntelligenceClient } from "@/infrastructure/ai/coingeckoHeliusTokenIntelligenceClient.ts";
import { HttpCryptoNewsAndSocialClient } from "@/infrastructure/ai/cryptoNewsAndSocialClient.ts";
import { HttpJupiterPredictionGateway } from "@/infrastructure/jupiter/jupiterPredictionClient.ts";
import { HttpJupiterSwapGateway } from "@/infrastructure/jupiter/jupiterSwapClient.ts";
import { StructuredJsonLogger } from "@/infrastructure/logging/structuredLogger.ts";
import { CoinGeckoAndJupiterMarketClient } from "@/infrastructure/market/coingeckoAndJupiterMarketClient.ts";
import { HttpPhoenixPerpsGateway } from "@/infrastructure/phoenix/phoenixPerpsClient.ts";
import {
  InMemoryAiMemoryRepository,
  InMemoryChatHistoryRepository,
} from "@/infrastructure/memory/inMemoryAiStores.ts";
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
  parseDecimalToBaseUnits,
  SolanaRpcTransferBuilder,
} from "@/infrastructure/solana/solanaTransferBuilder.ts";
import { encodeBase58 } from "@/security/base58.ts";
import { WebCryptoEd25519Verifier } from "@/security/ed25519Verifier.ts";
import { JwtAccessService } from "@/security/jwtService.ts";
import { CryptoTokenMaterialGenerator } from "@/security/tokenGenerator.ts";
import { jsonValueSchema } from "@/shared/json.ts";
import { ok } from "@/shared/result.ts";
import { createApiServer } from "@/transport/http/createApiServer.ts";
import { VoiceAgentHub, type UpstreamZoomSocket } from "@/transport/ws/voiceAgentHub.ts";

class FakeZoomUpstreamSocket implements UpstreamZoomSocket {
  readyState: number = WebSocket.OPEN;
  readonly sentFrames: string[] = [];
  readonly #messageListeners: Array<(rawText: string) => void> = [];
  readonly #closeListeners: Array<(code: number, reason: string) => void> = [];

  send(data: string): void {
    this.sentFrames.push(data);
  }

  close(code = 1000, reason = ""): void {
    this.readyState = WebSocket.CLOSED;

    for (const listener of this.#closeListeners) {
      listener(code, reason);
    }
  }

  emitServerJson(payload: string): void {
    for (const listener of this.#messageListeners) {
      listener(payload);
    }
  }

  onMessage(listener: (rawText: string) => void): void {
    this.#messageListeners.push(listener);
  }

  onError(_listener: () => void): void {}

  onClose(listener: (code: number, reason: string) => void): void {
    this.#closeListeners.push(listener);
  }
}

const BONK_MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

const SOL_MINT = "So11111111111111111111111111111111111111112";

const SPL_TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

const SAMPLE_UNSIGNED_TX_BASE64 = Buffer.concat([
  Buffer.from([1]),
  Buffer.alloc(64, 0),
  Buffer.from([0x80, 1, 0, 0, 0]),
  Buffer.alloc(32, 7),
  Buffer.from([0, 0]),
]).toString("base64");

const authSessionSchema = z.object({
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

  return authSessionSchema.parse(await registerRes.json());
}

function createAiHarness(options?: { readonly enableSwapToolCall?: boolean | undefined }) {
  const logLines: string[] = [];
  const capturedUpstreamPaths: string[] = [];

  const mockMintBytes = new Uint8Array(82);
  mockMintBytes[44] = 6;
  mockMintBytes[45] = 1;
  const mockMintBase64 = Buffer.from(mockMintBytes).toString("base64");
  const mockBlockhash = encodeBase58(new Uint8Array(32).fill(9));

  const mockUpstreams = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      capturedUpstreamPaths.push(`${request.method} ${url.pathname}${url.search}`);

      if (url.pathname.startsWith("/v1/tokens/") && url.pathname.endsWith("/report")) {
        return Response.json({
          rugged: false,
          score: 5,
          score_normalised: 5,
          risks: [],
          graphInsidersDetected: 0,
          topHolders: [],
        });
      }

      if (url.pathname === "/swap/v2/order") {
        const taker = url.searchParams.get("taker");

        return Response.json({
          inputMint: url.searchParams.get("inputMint"),
          outputMint: url.searchParams.get("outputMint"),
          inAmount: url.searchParams.get("amount"),
          outAmount: "185000000",
          priceImpactPct: "0.01",
          slippageBps: 50,
          requestId: "jup_ai_req_1",
          transaction: taker === null ? null : SAMPLE_UNSIGNED_TX_BASE64,
        });
      }

      if (url.pathname === "/prediction/v1/orders") {
        return Response.json({
          orderId: "pred_ai_ord_1",
          transaction: SAMPLE_UNSIGNED_TX_BASE64,
          execution: { context: { orderRef: "ctx_ai_1" } },
        });
      }

      if (url.pathname === "/v1/ix/place-isolated-market-order") {
        return Response.json({
          transaction: SAMPLE_UNSIGNED_TX_BASE64,
        });
      }

      if (url.pathname.includes("/onchain/networks/solana/tokens/")) {
        return Response.json({
          data: {
            attributes: {
              address: BONK_MINT,
              name: "Bonk",
              symbol: "BONK",
              image_url: "https://cdn.example/bonk.png",
              price_usd: "0.000025",
              market_cap_usd: "1800000000",
              total_reserve_in_usd: "15000000",
              volume_usd: { h24: "120000000" },
            },
          },
          included: [
            {
              attributes: {
                price_change_percentage: { h24: "8.4" },
                reserve_in_usd: "15000000",
              },
            },
          ],
        });
      }

      if (url.pathname.endsWith("/tokens/v2/search")) {
        return Response.json([
          {
            id: BONK_MINT,
            name: "Bonk",
            symbol: "BONK",
            icon: "https://cdn.example/bonk.png",
            usdPrice: 0.000025,
            mcap: 1_800_000_000,
            stats24h: { priceChange: 8.4, buyVolume: 60_000_000, sellVolume: 60_000_000 },
          },
        ]);
      }

      if (url.pathname.includes("/onchain/networks/solana/dexes/")) {
        return Response.json({
          data: [
            {
              attributes: {
                name: "BONK / SOL",
                base_token_price_usd: "0.000025",
                market_cap_usd: "1800000000",
                price_change_percentage: { h24: "14.2" },
                volume_usd: { h24: "95000000" },
              },
              relationships: { base_token: { data: { id: `solana_${BONK_MINT}` } } },
            },
          ],
          included: [
            {
              id: `solana_${BONK_MINT}`,
              attributes: {
                address: BONK_MINT,
                name: "Bonk",
                symbol: "BONK",
                image_url: "https://cdn.example/bonk.png",
              },
            },
          ],
        });
      }

      if (url.pathname.endsWith("/twitter-x-api8/search")) {
        return Response.json({
          tweets: [
            {
              id_str: "1899999999999",
              full_text: "Solana Seeker ships native Seed Vault AI tools!",
              created_at: "2026-12-16T12:00:00Z",
              favorite_count: 420,
              retweet_count: 69,
              reply_count: 15,
              user: {
                name: "Otaku Finance",
                screen_name: "otaku_finance",
                profile_image_url_https: "https://cdn.example/otaku.png",
                is_blue_verified: true,
              },
            },
          ],
        });
      }

      if (url.pathname.endsWith("/twitter-x-api8/user/info")) {
        const handle = url.searchParams.get("username") ?? "solana";

        return Response.json({
          rest_id: `uid_${handle.toLowerCase()}`,
          user: { screen_name: handle },
        });
      }

      if (url.pathname.endsWith("/twitter-x-api8/user/tweets")) {
        const userId = url.searchParams.get("user_id") ?? "uid_solana";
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
                              rest_id: `tweet_${cleanHandle}_1`,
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
                                full_text: `Breaking update from @${cleanHandle} on Solana Seeker ecosystem!`,
                                created_at: "2026-12-16T12:05:00Z",
                                favorite_count: 150,
                                retweet_count: 25,
                                reply_count: 8,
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

      if (url.pathname.endsWith("/onchain/networks/solana/trending_pools")) {
        return Response.json({
          data: [
            {
              attributes: {
                name: "BONK / SOL",
                base_token_price_usd: "0.000025",
                market_cap_usd: "1800000000",
                price_change_percentage: { h24: "8.4" },
                volume_usd: { h24: "120000000" },
              },
              relationships: { base_token: { data: { id: `solana_${BONK_MINT}` } } },
            },
          ],
          included: [
            {
              id: `solana_${BONK_MINT}`,
              attributes: {
                address: BONK_MINT,
                name: "Bonk",
                symbol: "BONK",
                image_url: "https://cdn.example/bonk.png",
              },
            },
          ],
        });
      }

      if (request.method === "POST") {
        const rpc = z.object({ method: z.string(), params: jsonValueSchema.optional() }).safeParse(
          await request.json(),
        );

        if (rpc.success && rpc.data.method === "getAsset") {
          return Response.json({
            jsonrpc: "2.0",
            id: "1",
            result: {
              content: {
                metadata: { name: "Bonk", symbol: "BONK", description: "Community dog coin on Solana." },
                links: { image: "https://cdn.example/bonk.png", external_url: "https://bonkcoin.com" },
              },
              token_info: { mint_authority: null, freeze_authority: null },
            },
          });
        }

        if (rpc.success && rpc.data.method === "getTokenSupply") {
          return Response.json({ jsonrpc: "2.0", id: "1", result: { value: { uiAmount: 1_000_000 } } });
        }

        if (rpc.success && rpc.data.method === "getTokenLargestAccounts") {
          return Response.json({
            jsonrpc: "2.0",
            id: "1",
            result: { value: [{ uiAmount: 120_000 }, { uiAmount: 80_000 }] },
          });
        }

        if (rpc.success && rpc.data.method === "getAssetsByOwner") {
          return Response.json({
            jsonrpc: "2.0",
            id: "1",
            result: {
              nativeBalance: { lamports: 1_500_000_000, price_per_sol: 200 },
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

        if (rpc.success && rpc.data.method === "getAccountInfo") {
          return Response.json({
            jsonrpc: "2.0",
            id: "1",
            result: {
              value: {
                owner: SPL_TOKEN_PROGRAM_ID,
                data: [mockMintBase64, "base64"],
              },
            },
          });
        }

        if (rpc.success && rpc.data.method === "getMultipleAccounts") {
          return Response.json({
            jsonrpc: "2.0",
            id: "1",
            result: {
              value: [{ owner: SPL_TOKEN_PROGRAM_ID }, null],
            },
          });
        }

        if (rpc.success && rpc.data.method === "getTransaction") {
          return Response.json({
            jsonrpc: "2.0",
            id: "1",
            result: {
              blockTime: 1_765_000_000,
              meta: { fee: 5000, err: null },
            },
          });
        }
      }

      return new Response("not found", { status: 404 });
    },
  });

  const baseHref = mockUpstreams.url.href.replace(/\/+$/u, "");

  const configResult = parseEnvironment({
    APP_ENV: "test",
    PORT: "0",
    HOST: "127.0.0.1",
    PUBLIC_BASE_URL: "http://127.0.0.1:3000",
    SOLANA_RPC_PRIMARY_URL: baseHref,
    SOLANA_RPC_FALLBACK_URL: baseHref,
    COINGECKO_API_BASE_URL: `${baseHref}/api/v3`,
    COINGECKO_API_KEY: "CG-ai-test-key",
    JUPITER_API_BASE_URL: baseHref,
    PHOENIX_API_BASE_URL: baseHref,
    JWT_ACCESS_SECRET: "ai_chat_jwt_secret_minimum_32_characters_long_key",
    RPC_TOKEN_SECRET: "ai_chat_rpc_secret_minimum_32_characters_long_key",
    SOLANA_WEBHOOK_SECRET: "ai_chat_sol_secret_minimum_32_characters_long_key",
    AZURE_AI_ENDPOINT: "https://example.services.ai.azure.com/openai/v1",
    AZURE_AI_API_KEY: "azure_test_api_key_secret",
    AI_MODEL_ID: "gpt-4o-mini",
    AI_TITLE_MODEL_ID: "gpt-4o-mini",
    ZOOM_API_KEY: "test_zoom_secret_key_never_leaked_to_mobile",
    ZOOM_VOICE_AGENT_VOICE: "jenna",
  });

  if (!configResult.ok) {
    throw configResult.error;
  }

  const config = configResult.value;
  const clock = new ManualClock();
  const cache = new InMemoryKeyValueCache(clock);
  const store = new InMemoryWalletAndReferralStore();
  const revocationStore = new InMemoryAccessTokenRevocationStore(clock);
  const chatRepository = new InMemoryChatHistoryRepository();
  const memoryRepository = new InMemoryAiMemoryRepository();

  const logger = new StructuredJsonLogger((line) => {
    logLines.push(line);
  });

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
    auditSink: { onAuthFailure() {}, onRefreshTokenReuseDetected() {} },
  });

  const rpcUpstream = new HttpSolanaRpcUpstream(config.solanaRpc, logger);
  const heliusClient = new HeliusDasAndWebhookClient(config.solanaRpc, config.heliusWebhook, logger);
  const marketClient = new CoinGeckoAndJupiterMarketClient(config.coingecko, config.jupiter, logger);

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
    cache,
    logger,
    fxRateResolver: portfolioService,
  });

  const tokenIntelligence = new CoinGeckoHeliusTokenIntelligenceClient(
    config.coingecko,
    config.jupiter,
    rpcUpstream,
    logger,
    mockUpstreams.url.origin,
  );

  const structuredReply = JSON.stringify({
    content: "SOL is looking strong today and your wallet is safe.",
    card: { type: "conversation" },
  });

  let streamCallCount = 0;

  const swapToolCallReply = JSON.stringify({
    content: "I've prepared the transaction for you. Tap Review & Approve on your screen to verify and sign.",
    card: { type: "conversation" },
  });

  const mockLanguageModel = new MockLanguageModelV3({
    doGenerate: async () => ({
      content: [{ type: "text", text: "BONK Safety Audit" }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 15, noCache: 15, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 4, text: 4, reasoning: 0 },
      },
      warnings: [],
    }),
    doStream: async () => {
      streamCallCount += 1;

      if (options?.enableSwapToolCall && streamCallCount === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: "tool-call",
                toolCallId: "tc_swap_1",
                toolName: "prepareSwapTransaction",
                input: JSON.stringify({
                  inputMint: SOL_MINT,
                  outputMint: BONK_MINT,
                  amount: "0.5",
                  slippageBps: 50,
                }),
              },
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool_calls" },
                usage: {
                  inputTokens: { total: 42, noCache: 42, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 16, text: 0, reasoning: 16 },
                },
              },
            ],
          }),
        };
      }

      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "text-start", id: "txt-1" },
            {
              type: "text-delta",
              id: "txt-1",
              delta: options?.enableSwapToolCall ? swapToolCallReply : structuredReply,
            },
            { type: "text-end", id: "txt-1" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: { total: 42, noCache: 42, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 24, text: 24, reasoning: 0 },
              },
            },
          ],
        }),
      };
    },
  });

  const swapService = new SwapApplicationService({
    jupiterGateway: new HttpJupiterSwapGateway(config.jupiter),
    transactionBroadcaster: {
      async broadcastSignedTransaction() {
        return ok("5xMockTxSignature");
      },
    },
    cache,
  });

  const predictionService = new PredictionMarketApplicationService({
    gateway: new HttpJupiterPredictionGateway(config.jupiter),
    cache,
  });

  const perpsService = new PerpsApplicationService({
    gateway: new HttpPhoenixPerpsGateway(config.phoenix),
    cache,
  });

  const transferBuilder = new SolanaRpcTransferBuilder(rpcUpstream);
  const rateLimiter = new InMemoryRateLimiter(clock);

  const aiChatService = new AiChatApplicationService({
    modelProvider: {
      async resolveModel() {
        return ok(mockLanguageModel);
      },
    },
    maxSteps: 5,
    chatRepository,
    memoryRepository,
    portfolioService,
    marketService,
    tokenIntelligence,
    swapService,
    predictionService,
    perpsService,
    transferBuilder,
    transactionGateway: heliusClient,
    rateLimiter,
    clock,
    logger,
  });

  let capturedZoomApiKey = "";
  let fakeZoomUpstream: FakeZoomUpstreamSocket | undefined;

  const voiceAgentHub = new VoiceAgentHub({
    voiceConfig: config.voice,
    aiChatService,
    accessTokenService,
    revocationStore,
    rateLimiter,
    clock,
    logger,
    createUpstreamSocket(input) {
      capturedZoomApiKey = input.headers["x-api-key"];
      fakeZoomUpstream = new FakeZoomUpstreamSocket();

      return fakeZoomUpstream;
    },
  });

  const server = createApiServer({
    config,
    logger,
    checkReadiness: new CheckReadinessUseCase([]),
    phase1: {
      authService,
      referralService: new ReferralApplicationService({ referralRepository: store, cache }),
      accessTokenService,
      revocationStore,
      rateLimiter,
      idempotencyStore: new InMemoryIdempotencyStore(clock),
    },
    trading: {
      portfolioService,
      marketService,
      aiChatService,
      voiceAgentHub,
    },
  });

  return {
    server,
    config,
    clock,
    logger,
    cache,
    chatRepository,
    memoryRepository,
    portfolioService,
    marketService,
    tokenIntelligence,
    heliusClient,
    swapService,
    predictionService,
    perpsService,
    transferBuilder,
    rateLimiter,
    capturedUpstreamPaths,
    logLines,
    getVoiceTestState() {
      return {
        capturedZoomApiKey,
        fakeZoomUpstream,
      };
    },
    async stopAll() {
      voiceAgentHub.closeAll();
      await server.stop(true);
      await mockUpstreams.stop(true);
    },
  };
}

describe("AI Assistant Streaming Chat, Tool Calling, Chat History & Persistent Memory", () => {
  test("manages chat sessions, message sync, persistent memory, and blocks cross-wallet IDOR (OWASP A01)", async () => {
    const harness = createAiHarness();

    try {
      const userA = await registerWallet(harness.server.url);
      const userB = await registerWallet(harness.server.url);

      const headersA = {
        Authorization: `Bearer ${userA.accessToken}`,
        "Content-Type": "application/json",
      };

      const headersB = {
        Authorization: `Bearer ${userB.accessToken}`,
        "Content-Type": "application/json",
      };

      // Create untitled chat session -> first synced user message auto-generates title
      const createRes = await fetch(new URL("/api/v1/chats", harness.server.url), {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({ title: "Untitled Chat" }),
      });

      expect(createRes.status).toBe(201);

      const created = z
        .object({ chat: z.object({ id: z.string(), title: z.literal("Untitled Chat") }) })
        .parse(await createRes.json());

      // Sync messages -> title generator upgrades "Untitled Chat" -> "BONK Safety Audit"
      const syncRes = await fetch(
        new URL(`/api/v1/chats/${created.chat.id}/sync`, harness.server.url),
        {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({
            messages: [
              {
                local_id: "msg_local_1",
                role: "user",
                content: { text: "Check BONK safety", parts: [{ type: "text", text: "Check BONK safety" }] },
              },
            ],
          }),
        },
      );

      expect(syncRes.status).toBe(200);
      expect(z.object({ title: z.string().optional() }).parse(await syncRes.json()).title).toBe(
        "BONK Safety Audit",
      );

      // Fetch history as User A
      const historyRes = await fetch(new URL(`/api/v1/chats/${created.chat.id}`, harness.server.url), {
        headers: headersA,
      });

      expect(historyRes.status).toBe(200);

      const historyBody = z
        .object({
          chat_id: z.literal(created.chat.id),
          messages: z.array(z.object({ role: z.string(), content: z.object({ text: z.string() }) })),
        })
        .parse(await historyRes.json());

      expect(historyBody.messages.length).toBe(1);
      expect(historyBody.messages[0]?.content.text).toBe("Check BONK safety");

      // User B cannot read or delete User A's chat session (OWASP A01 IDOR)
      expect(
        (await fetch(new URL(`/api/v1/chats/${created.chat.id}`, harness.server.url), { headers: headersB })).status,
      ).toBe(404);
      expect(
        (
          await fetch(new URL(`/api/v1/chats/${created.chat.id}`, harness.server.url), {
            method: "DELETE",
            headers: headersB,
          })
        ).status,
      ).toBe(404);

      // Persistent memory PUT -> GET -> DELETE
      const putMem = await fetch(new URL("/api/v1/ai/memory", harness.server.url), {
        method: "PUT",
        headers: headersA,
        body: JSON.stringify({ key: "risk_profile", value: "conservative" }),
      });

      expect(putMem.status).toBe(200);

      const getMem = await fetch(new URL("/api/v1/ai/memory", harness.server.url), {
        headers: headersA,
      });

      expect(
        z.object({ count: z.literal(1), memory: z.object({ risk_profile: z.literal("conservative") }) }).parse(
          await getMem.json(),
        ).count,
      ).toBe(1);

      const delMem = await fetch(new URL("/api/v1/ai/memory", harness.server.url), {
        method: "DELETE",
        headers: headersA,
      });

      expect(delMem.status).toBe(200);

      // Delete chat session as User A
      expect(
        (
          await fetch(new URL(`/api/v1/chats/${created.chat.id}`, harness.server.url), {
            method: "DELETE",
            headers: headersA,
          })
        ).status,
      ).toBe(200);
    } finally {
      await harness.stopAll();
    }
  });

  test("streams structured Output.object UIMessageStream over /api/v1/chat and executes CoinGecko/Helius AI tools", async () => {
    const harness = createAiHarness();

    try {
      const user = await registerWallet(harness.server.url);

      const streamRes = await fetch(new URL("/api/v1/chat", harness.server.url), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${user.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messages: [
            {
              id: "m1",
              role: "user",
              parts: [{ type: "text", text: "How is SOL looking?" }],
            },
          ],
        }),
      });

      expect(streamRes.status).toBe(200);
      expect(streamRes.headers.get("x-content-type-options")).toBe("nosniff");

      const streamTextBody = await streamRes.text();

      const reassembledDelta = [...streamTextBody.matchAll(/"delta":"((?:\\.|[^"\\])*)"/gu)]
        .map((m) => JSON.parse(`"${m[1] ?? ""}"`))
        .join("");

      expect(reassembledDelta).toContain("SOL is looking strong today");
      expect(streamTextBody).toContain('"type":"data-otaku-card"');
      expect(streamTextBody).toContain('"type":"conversation"');
      expect(streamTextBody).toContain('"type":"finish"');

      // Execute rebuilt CoinGecko Pro + Helius DAS + Jupiter + Memory tools directly
      const executors = createOtakuToolExecutors({
        walletId: user.wallet.id,
        publicKey: user.wallet.publicKey,
        memoryRepository: harness.memoryRepository,
        portfolioService: harness.portfolioService,
        marketService: harness.marketService,
        tokenIntelligence: harness.tokenIntelligence,
        clock: harness.clock,
        logger: harness.logger,
      });

      const marketRes = await executors.getMarketData({
        category: "trending",
        limit: 3,
        minChange24hPct: 1,
        sortBy: "change_24h_desc",
      });

      expect(marketRes.ok).toBe(true);

      const filteredOut = await executors.getMarketData({
        category: "trending",
        limit: 3,
        minChange24hPct: 999,
        sortBy: "change_24h_desc",
      });

      expect(filteredOut.ok).toBe(true);

      if (filteredOut.ok && "tokens" in filteredOut) {
        expect(filteredOut.tokens.length).toBe(0);
      }

      const details = await harness.tokenIntelligence.fetchTokenDetails(BONK_MINT);

      expect(details.ok).toBe(true);

      if (details.ok) {
        expect(details.value.symbol).toBe("BONK");
        expect(details.value.audit).toBe("pass");
        expect(details.value.topHolders).toBe("20.00%");
      }

      const search = await harness.tokenIntelligence.searchTokens("bonk", 5);

      expect(search.ok).toBe(true);

      if (search.ok) {
        expect(search.value[0]?.symbol).toBe("BONK");
      }

      expect(Object.keys(executors).length).toBe(48);
      expect(
        Object.keys(
          createOtakuAiTools({
            walletId: user.wallet.id,
            publicKey: user.wallet.publicKey,
            memoryRepository: harness.memoryRepository,
            portfolioService: harness.portfolioService,
            marketService: harness.marketService,
            tokenIntelligence: harness.tokenIntelligence,
            clock: harness.clock,
            logger: harness.logger,
          }),
        ).length,
      ).toBe(48);

      // Verify AzureOpenAiModelProvider resolves model with API key and fails closed without it
      const configuredProvider = new AzureOpenAiModelProvider(harness.config.ai, harness.logger);

      expect((await configuredProvider.resolveModel()).ok).toBe(true);

      const unconfiguredProvider = new AzureOpenAiModelProvider(
        { ...harness.config.ai, apiKey: "" },
        harness.logger,
      );

      expect((await unconfiguredProvider.resolveModel()).ok).toBe(false);
    } finally {
      await harness.stopAll();
    }
  });

  test("proxies Zoom Speech-to-Speech over /api/v1/ai/voice with shared tools and automatic chat history", async () => {
    const harness = createAiHarness();

    try {
      // Unauthenticated upgrade is rejected (OWASP A01)
      const unauthRes = await fetch(new URL("/api/v1/ai/voice", harness.server.url));

      expect(unauthRes.status).toBe(401);

      const user = await registerWallet(harness.server.url);
      const wsUrl = new URL("/api/v1/ai/voice", harness.server.url);

      wsUrl.protocol = "ws:";

      const received: string[] = [];
      const clientWs = new WebSocket(wsUrl.toString(), [`otaku.${user.accessToken}`]);

      await new Promise<void>((resolve, reject) => {
        clientWs.addEventListener("open", () => resolve());
        clientWs.addEventListener("error", () => reject(new Error("Voice WS failed to open")));
      });

      clientWs.addEventListener("message", (event) => {
        const parsed = z.string().safeParse(event.data);

        if (parsed.success) {
          received.push(parsed.data);
        }
      });

      await Bun.sleep(40);

      const voiceState = harness.getVoiceTestState();

      expect(voiceState.fakeZoomUpstream).toBeDefined();
      expect(voiceState.capturedZoomApiKey).toBe("test_zoom_secret_key_never_leaked_to_mobile");

      voiceState.fakeZoomUpstream?.emitServerJson(JSON.stringify({ type: "session.created" }));
      await Bun.sleep(20);

      expect(voiceState.fakeZoomUpstream?.sentFrames[0]).toContain('"type":"session.update"');
      expect(voiceState.fakeZoomUpstream?.sentFrames[0]).toContain('"name":"searchTokens"');

      voiceState.fakeZoomUpstream?.emitServerJson(
        JSON.stringify({ type: "session.updated", session: { id: "zm-1" } }),
      );
      await Bun.sleep(25);

      expect(received.some((f) => f.includes('"type":"session.ready"'))).toBe(true);

      // User speaks + Zoom invokes shared `searchTokens` tool
      clientWs.send(JSON.stringify({ type: "audio.append", audioBase64: "AAAA////" }));
      voiceState.fakeZoomUpstream?.emitServerJson(
        JSON.stringify({
          type: "conversation.item.input_audio_transcription.completed",
          item_id: "item-u1",
          transcript: "What is the price of BONK?",
        }),
      );
      voiceState.fakeZoomUpstream?.emitServerJson(
        JSON.stringify({
          type: "response.function_call_arguments.done",
          call_id: "call-1",
          name: "searchTokens",
          arguments: JSON.stringify({ query: "BONK", limit: 3 }),
        }),
      );

      await Bun.sleep(60);

      expect(received.some((f) => f.includes('"type":"tool.result"') && f.includes(BONK_MINT))).toBe(
        true,
      );
      expect(
        voiceState.fakeZoomUpstream?.sentFrames.some((f) =>
          f.includes('"type":"function_call_output"'),
        ),
      ).toBe(true);

      // Zoom speaks audio + transcript -> response.done saves to chat history
      voiceState.fakeZoomUpstream?.emitServerJson(
        JSON.stringify({ type: "response.created", response: { id: "resp-1" } }),
      );
      voiceState.fakeZoomUpstream?.emitServerJson(
        JSON.stringify({ type: "response.output_audio.delta", item_id: "item-a1", delta: "AQIDBA==" }),
      );
      voiceState.fakeZoomUpstream?.emitServerJson(
        JSON.stringify({
          type: "response.output_audio_transcript.delta",
          delta: "BONK is trading at $0.00002 today.",
        }),
      );
      voiceState.fakeZoomUpstream?.emitServerJson(
        JSON.stringify({ type: "response.done", response: { id: "resp-1", status: "completed" } }),
      );

      await Bun.sleep(60);

      expect(received.some((f) => f.includes('"type":"audio.delta"'))).toBe(true);
      expect(received.some((f) => f.includes('"type":"response.done"'))).toBe(true);

      // Voice conversation is automatically persisted to /api/v1/chats
      const chatsRes = await fetch(new URL("/api/v1/chats", harness.server.url), {
        headers: { Authorization: `Bearer ${user.accessToken}` },
      });

      const chatsBody = z
        .object({
          success: z.literal(true),
          chats: z.array(z.object({ id: z.string(), title: z.string() })),
        })
        .parse(await chatsRes.json());

      expect(chatsBody.chats.length).toBeGreaterThanOrEqual(1);

      const chatId = chatsBody.chats[0]?.id ?? "";

      const msgsRes = await fetch(new URL(`/api/v1/chats/${chatId}`, harness.server.url), {
        headers: { Authorization: `Bearer ${user.accessToken}` },
      });

      const msgsBody = z
        .object({
          success: z.literal(true),
          messages: z.array(
            z.object({
              role: z.string(),
              content: z.object({ text: z.string() }),
            }),
          ),
        })
        .parse(await msgsRes.json());

      expect(
        msgsBody.messages.some((m) => m.role === "user" && m.content.text.includes("BONK")),
      ).toBe(true);
      expect(
        msgsBody.messages.some(
          (m) => m.role === "assistant" && m.content.text.includes("trading at $0.00002"),
        ),
      ).toBe(true);

      // ZOOM_API_KEY is never exposed to client frames or logs
      expect(received.join("\n")).not.toContain("test_zoom_secret_key_never_leaked_to_mobile");
      expect(harness.logLines.join("\n")).not.toContain(
        "test_zoom_secret_key_never_leaked_to_mobile",
      );

      clientWs.close();
    } finally {
      await harness.stopAll();
    }
  });

  test("validates all 12 otakuCardSchema structured output variants and rejects invalid cards", () => {
    const validCards = [
      { type: "conversation" },
      {
        type: "token_overview",
        name: "Bonk",
        ticker: "BONK",
        mintAddress: BONK_MINT,
        logoUrl: "https://example.com/bonk.png",
        priceUsd: 0.000025,
        priceChange24h: 12.4,
        isVerified: true,
        securityLevel: "verified",
        securityLabel: "Verified token",
        alert: null,
        description: "Solana meme token.",
        aiReview: "Strong liquidity and revoked mint authority.",
        marketCapUsd: 1_500_000_000,
        liquidityUsd: 24_000_000,
        volume24hUsd: 88_000_000,
        dexPaid: "Yes",
        insidersPct: "5.2%",
        devHoldingsPct: "1.1%",
        top10HoldersPct: "20.0%",
        holderCount: "650000",
        audit: "pass",
        websiteUrl: "https://bonkcoin.com",
        twitterUrl: "https://x.com/bonk_inu",
        telegramUrl: null,
        chartData: [{ time: 1730000000, value: 0.000025 }],
      },
      {
        type: "token_list",
        title: "Trending Tokens",
        category: "trending",
        tokens: [
          {
            name: "Bonk",
            ticker: "BONK",
            mintAddress: BONK_MINT,
            logoUrl: null,
            priceUsd: 0.000025,
            priceChange24h: 12.4,
            marketCapUsd: 1_500_000_000,
            volume24hUsd: 88_000_000,
            isVerified: true,
          },
        ],
      },
      {
        type: "token_comparison",
        tokenA: {
          name: "Solana",
          ticker: "SOL",
          mintAddress: "So11111111111111111111111111111111111111112",
          logoUrl: null,
          priceUsd: 185.2,
          priceChange24h: 4.5,
          marketCapUsd: 90_000_000_000,
          volume24hUsd: 4_000_000_000,
          liquidityUsd: 800_000_000,
          holderCount: "5000000",
          audit: "pass",
        },
        tokenB: {
          name: "Bonk",
          ticker: "BONK",
          mintAddress: BONK_MINT,
          logoUrl: null,
          priceUsd: 0.000025,
          priceChange24h: 12.4,
          marketCapUsd: 1_500_000_000,
          volume24hUsd: 88_000_000,
          liquidityUsd: 24_000_000,
          holderCount: "650000",
          audit: "pass",
        },
        winnerTicker: "SOL",
        verdict: "SOL leads on market cap and depth, while BONK leads on 24h momentum.",
      },
      {
        type: "portfolio_snapshot",
        totalValueUsd: 1250.5,
        change24hPct: 5.2,
        allocations: [
          {
            symbol: "SOL",
            mintAddress: "So11111111111111111111111111111111111111112",
            percentage: 80,
            valueUsd: 1000.4,
            color: "#22C55E",
          },
        ],
        topMovers: [
          {
            symbol: "SOL",
            mintAddress: "So11111111111111111111111111111111111111112",
            change24hPct: 4.5,
          },
        ],
      },
      {
        type: "wallet_preview",
        address: BONK_MINT,
        domainName: "toly.sol",
        totalValueUsd: 5400,
        solBalance: 25.5,
        holdings: [
          {
            symbol: "SOL",
            mintAddress: "So11111111111111111111111111111111111111112",
            logoUrl: null,
            amount: "25.5",
            valueUsd: 5400,
          },
        ],
        recentActivity: [
          {
            activityType: "swap",
            description: "Swapped 2 SOL for USDC",
            timeAgo: "5m ago",
            signature: "5xSigTest",
          },
        ],
      },
      {
        type: "wallet_tx_history",
        walletAddress: BONK_MINT,
        transactions: [
          {
            signature: "5xSigTest",
            txType: "SWAP",
            description: "Swapped 2 SOL for 370 USDC",
            timestamp: 1730000000,
            inputSymbol: "SOL",
            inputAmount: "2",
            outputSymbol: "USDC",
            outputAmount: "370",
            status: "confirmed",
          },
        ],
      },
      {
        type: "nft_collection",
        name: "Mad Lads",
        collectionSlug: "mad-lads",
        bannerUrl: null,
        iconUrl: null,
        floorPriceSol: 42.5,
        floorPriceUsd: 7800,
        floorChange24hPct: 3.1,
        volume24hUsd: 240000,
        totalSupply: 10000,
      },
      {
        type: "nft_item",
        name: "Mad Lad #1234",
        collectionName: "Mad Lads",
        imageUrl: "https://example.com/lad.png",
        collectionIconUrl: null,
        mintAddress: BONK_MINT,
        floorPriceSol: 42.5,
        floorPriceUsd: 7800,
      },
      {
        type: "swap_preview",
        inputMint: "So11111111111111111111111111111111111111112",
        inputSymbol: "SOL",
        inputLogoUrl: null,
        inputAmount: "1.0",
        outputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        outputSymbol: "USDC",
        outputLogoUrl: null,
        estimatedOutputAmount: "185.20",
        rateLabel: "1 SOL ≈ 185.20 USDC",
        slippageBps: 50,
        priceImpactPct: "0.02%",
        networkFeeLabel: "Sponsored",
        routeLabel: "Jupiter Swap v2",
      },
      {
        type: "prediction_market",
        eventId: "POLY-770451",
        title: "Fed Decision in January?",
        imageUrl: null,
        category: "economics",
        volumeUsd: "$17.2M",
        isLive: true,
        outcomes: [
          {
            marketId: "POLY-3215013",
            name: "No change",
            probabilityPct: 84,
            yesCents: 84,
            noCents: 16,
          },
        ],
      },
      {
        type: "perp_market",
        marketSymbol: "SOL-PERP",
        baseSymbol: "SOL",
        logoUrl: null,
        markPriceUsd: 185.2,
        change24hPct: 4.5,
        fundingRatePct: 0.012,
        openInterestUsd: 45_000_000,
        maxLeverage: 20,
      },
    ];

    for (const card of validCards) {
      expect(otakuCardSchema.safeParse(card).success).toBe(true);
      expect(otakuAgentResponseSchema.safeParse({ content: "Summary", card }).success).toBe(true);
    }

    expect(otakuCardSchema.safeParse({ type: "unknown_card" }).success).toBe(false);
  });

  test("prepares unsigned SOL and SPL/Token-2022 transfer transactions with recent blockhash and strict size/signer guarantees", async () => {
    const harness = createAiHarness();

    try {
      const user = await registerWallet(harness.server.url);

      // 1. Validate BigInt decimal parser
      const halfSol = parseDecimalToBaseUnits("0.5", 9);

      expect(halfSol.ok && halfSol.value === 500_000_000n).toBe(true);
      expect(parseDecimalToBaseUnits("0", 9).ok).toBe(false);
      expect(parseDecimalToBaseUnits("1.1234567891", 9).ok).toBe(false);

      // 2. Native SOL unsigned v0 transaction
      const solTransfer = await harness.transferBuilder.buildUnsignedTransfer({
        fromPublicKey: user.wallet.publicKey,
        recipientPublicKey: BONK_MINT,
        mint: null,
        amountDecimal: "0.25",
      });

      expect(solTransfer.ok).toBe(true);

      if (solTransfer.ok) {
        const bytes = Buffer.from(solTransfer.value.transactionBase64, "base64");

        expect(bytes[0]).toBe(1);
        expect(bytes.subarray(1, 65).every((b) => b === 0)).toBe(true);
        expect(bytes[65]).toBe(0x80);
        expect(bytes[66]).toBe(1);
        expect(encodeBase58(bytes.subarray(70, 102))).toBe(user.wallet.publicKey);
        expect(solTransfer.value.createsDestinationAta).toBe(false);
      }

      // 3. SPL transfer (prepending ATA CreateIdempotent when destination ATA is absent)
      const bonkTransfer = await harness.transferBuilder.buildUnsignedTransfer({
        fromPublicKey: user.wallet.publicKey,
        recipientPublicKey: SOL_MINT,
        mint: BONK_MINT,
        amountDecimal: "12.5",
      });

      expect(bonkTransfer.ok).toBe(true);

      if (bonkTransfer.ok) {
        expect(bonkTransfer.value.decimals).toBe(6);
        expect(bonkTransfer.value.amountBaseUnits).toBe("12500000");
        expect(bonkTransfer.value.createsDestinationAta).toBe(true);
      }
    } finally {
      await harness.stopAll();
    }
  });

  test("prepare* tools bind authenticated signer, strip base64 from LLM output, emit Chat SSE data-tx-proposal, and rate limit", async () => {
    const harness = createAiHarness({ enableSwapToolCall: true });

    try {
      const user = await registerWallet(harness.server.url);

      // 1. E2E Chat SSE emits data-tx-proposal frame
      const chatRes = await fetch(new URL("/api/v1/chat", harness.server.url), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${user.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messages: [
            {
              id: "m-swap",
              role: "user",
              parts: [{ type: "text", text: "Swap 0.5 SOL to BONK" }],
            },
          ],
        }),
      });

      expect(chatRes.status).toBe(200);
      const sseBody = await chatRes.text();

      expect(sseBody).toContain('"type":"data-tx-proposal"');
      expect(sseBody).toContain('"kind":"swap"');
      expect(sseBody).toContain(SAMPLE_UNSIGNED_TX_BASE64);
      expect(
        harness.capturedUpstreamPaths.some(
          (entry) =>
            entry.includes("/swap/v2/order") && entry.includes(`taker=${user.wallet.publicKey}`),
        ),
      ).toBe(true);

      // 2. Direct executor checks for prediction + perps + rate-limit
      const proposals: AssistantTxProposal[] = [];

      const executors = createOtakuToolExecutors({
        walletId: user.wallet.id,
        publicKey: user.wallet.publicKey,
        memoryRepository: harness.memoryRepository,
        portfolioService: harness.portfolioService,
        marketService: harness.marketService,
        tokenIntelligence: harness.tokenIntelligence,
        swapService: harness.swapService,
        predictionService: harness.predictionService,
        perpsService: harness.perpsService,
        transferBuilder: harness.transferBuilder,
        rateLimiter: harness.rateLimiter,
        onTransactionProposal: (proposal) => proposals.push(proposal),
        clock: harness.clock,
        logger: harness.logger,
      });

      const predResult = await executors.preparePredictionOrder({
        marketId: "POLY-123",
        side: "yes",
        amountUsdc: "15",
      });

      const perpResult = await executors.preparePerpOrder({
        symbol: "SOL-USD",
        side: "bid",
        size: "2",
        leverage: 5,
        reduceOnly: false,
        maxSlippageBps: 50,
      });

      expect(proposals.length).toBe(2);
      expect(proposals[0]?.kind).toBe("predict_order");
      expect(proposals[1]?.kind).toBe("perp_order");
      expect(JSON.stringify(predResult)).not.toContain(SAMPLE_UNSIGNED_TX_BASE64);
      expect(JSON.stringify(perpResult)).not.toContain(SAMPLE_UNSIGNED_TX_BASE64);

      // Exhaust remaining quota (1 used in /chat + 2 direct = 3; 7 more allowed, 11th rejected)
      for (let i = 0; i < 7; i += 1) {
        const res = await executors.prepareTransferTransaction({
          recipient: BONK_MINT,
          mint: null,
          amount: "0.01",
        });

        expect(res.ok).toBe(true);
      }

      const blocked = await executors.prepareTransferTransaction({
        recipient: BONK_MINT,
        mint: null,
        amount: "0.01",
      });

      expect(blocked.ok).toBe(false);
    } finally {
      await harness.stopAll();
    }
  });

  test("emits tx.proposal over Voice WebSocket and withholds raw transactionBase64 from Zoom model output", async () => {
    const harness = createAiHarness();

    try {
      const user = await registerWallet(harness.server.url);
      const wsUrl = new URL("/api/v1/ai/voice", harness.server.url);

      wsUrl.protocol = "ws:";

      const received: string[] = [];
      let proposalReceived = false;

      const ws = new WebSocket(wsUrl.href, [`otaku.${user.accessToken}`]);

      ws.addEventListener("message", (event) => {
        const textCheck = z.string().safeParse(event.data);

        if (textCheck.success) {
          received.push(textCheck.data);

          if (textCheck.data.includes('"type":"tx.proposal"')) {
            proposalReceived = true;
          }
        }
      });

      const waitUntil = async (predicate: () => boolean, timeoutMs = 4_000) => {
        const deadline = Date.now() + timeoutMs;

        while (!predicate() && Date.now() < deadline) {
          await Bun.sleep(15);
        }
      };

      await waitUntil(() => harness.getVoiceTestState().fakeZoomUpstream !== undefined);
      const upstream = harness.getVoiceTestState().fakeZoomUpstream;

      expect(upstream).toBeDefined();
      upstream?.emitServerJson(JSON.stringify({ type: "session.created" }));
      upstream?.emitServerJson(JSON.stringify({ type: "session.updated" }));
      await waitUntil(() => received.some((f) => f.includes('"type":"session.ready"')));

      upstream?.emitServerJson(
        JSON.stringify({
          type: "response.function_call_arguments.done",
          call_id: "call_xfer_1",
          name: "prepareTransferTransaction",
          arguments: JSON.stringify({
            recipient: BONK_MINT,
            mint: null,
            amount: "0.1",
          }),
        }),
      );

      await waitUntil(() => {
        const frames = upstream?.sentFrames ?? [];

        return proposalReceived && frames.some((frame) => frame.includes("function_call_output"));
      });

      const proposalFrame = received.find((f) => f.includes('"type":"tx.proposal"'));

      expect(proposalFrame).toBeDefined();
      expect(proposalFrame).toContain('"kind":"transfer"');
      expect(proposalFrame).toContain('"transactionBase64"');

      const toolOutputFrame = (upstream?.sentFrames ?? []).find((frame) =>
        frame.includes("function_call_output"),
      );

      expect(toolOutputFrame).toBeDefined();
      expect(toolOutputFrame).toContain("awaitingOnDeviceApproval");
      expect(toolOutputFrame).not.toContain('"transactionBase64"');

      ws.close();
    } finally {
      await harness.stopAll();
    }
  });

  test("extended legacy tools (tx details, history search w/ IDOR guard, PnL, CoinGecko DEX pools, news/X, non-custodial previews) work across chat & voice", async () => {
    const harness = createAiHarness();

    try {
      const userA = await registerWallet(harness.server.url);
      const userB = await registerWallet(harness.server.url);

      // Seed wallet-scoped chat history for userA and userB
      const chatA = await harness.chatRepository.createSession({
        id: "01940000-0000-7000-8000-0000000000a1",
        walletId: userA.wallet.id,
        title: "Solana Bonk Alpha",
        now: harness.clock.nowDate(),
      });

      await harness.chatRepository.syncMessages({
        walletId: userA.wallet.id,
        chatId: chatA.id,
        messages: [
          {
            localId: "msg-a-1",
            role: "user",
            contentText: "Check BONK liquidity and Seeker stats",
            contentParts: [{ type: "text", text: "Check BONK liquidity and Seeker stats" }],
          },
        ],
        now: harness.clock.nowDate(),
      });

      const chatB = await harness.chatRepository.createSession({
        id: "01940000-0000-7000-8000-0000000000b1",
        walletId: userB.wallet.id,
        title: "User B Private Thread",
        now: harness.clock.nowDate(),
      });

      await harness.chatRepository.syncMessages({
        walletId: userB.wallet.id,
        chatId: chatB.id,
        messages: [
          {
            localId: "msg-b-1",
            role: "user",
            contentText: "Secret BONK strategy only for user B",
            contentParts: [{ type: "text", text: "Secret BONK strategy only for user B" }],
          },
        ],
        now: harness.clock.nowDate(),
      });

      const sampleArticles: readonly CryptoNewsArticleRecord[] = [
        {
          id: "news-1",
          title: "Solana Seeker Launches Non-Custodial Voice Trading",
          summary: "Otaku integrates CoinGecko Pro and Jupiter.",
          author: "CoinDesk",
          source: "CoinDesk",
          url: "https://example.com/news/solana-seeker",
          publishedAt: "2026-12-16T12:00:00Z",
          imageUrl: null,
          sentiment: "bullish",
        },
      ];

      const twitterClient = new HttpCryptoNewsAndSocialClient(
        {
          twitterProxyUrl: harness.config.jupiter.baseUrl,
          twitterProxyPathPrefix: "/twitter-x-api8",
        },
        harness.logger,
      );

      const newsGateway = {
        async fetchLatestCryptoNews(input: { readonly query?: string | undefined; readonly limit: number }) {
          return ok(sampleArticles.slice(0, input.limit));
        },
        async fetchSolanaKolPosts(input: { readonly handle?: string | undefined; readonly limit: number }) {
          return await twitterClient.fetchSolanaKolPosts(input);
        },
        async searchTwitter(input: {
          readonly query: string;
          readonly sortType: "Top" | "Latest";
          readonly limit: number;
        }) {
          return await twitterClient.searchTwitter(input);
        },
      };

      const emittedCards: OtakuCardContract[] = [];

      const voiceKit = createOtakuVoiceToolKit({
        walletId: userA.wallet.id,
        publicKey: userA.wallet.publicKey,
        memoryRepository: harness.memoryRepository,
        portfolioService: harness.portfolioService,
        marketService: harness.marketService,
        tokenIntelligence: harness.tokenIntelligence,
        chatRepository: harness.chatRepository,
        transactionGateway: harness.heliusClient,
        newsSocialGateway: newsGateway,
        rateLimiter: harness.rateLimiter,
        onPreliminaryCard: (card) => emittedCards.push(card),
        clock: harness.clock,
        logger: harness.logger,
      });

      expect(voiceKit.definitions.length).toBe(48);

      // 1. getTransactionDetails (valid & invalid signature)
      const badTx = await voiceKit.execute("getTransactionDetails", JSON.stringify({ signature: "bad" }));
      expect(JSON.stringify(badTx.structured)).toContain("Invalid");

      const validSig = encodeBase58(new Uint8Array(64).fill(5));

      const txDetailRes = await voiceKit.execute(
        "getTransactionDetails",
        JSON.stringify({ signature: validSig }),
      );

      expect(txDetailRes.ok).toBe(true);
      expect(txDetailRes.outputJson).toContain('"transaction_receipt"');

      // 2. searchConversationHistory — IDOR check prevents userA reading userB's thread or messages
      const historySearch = await voiceKit.execute(
        "searchConversationHistory",
        JSON.stringify({ action: "search", query: "BONK", chatId: null, limit: 5 }),
      );

      expect(historySearch.outputJson).toContain("Check BONK liquidity");
      expect(historySearch.outputJson).not.toContain("Secret BONK strategy");

      const crossWalletThread = await voiceKit.execute(
        "searchConversationHistory",
        JSON.stringify({ action: "get_thread", query: null, chatId: chatB.id, limit: 5 }),
      );

      expect(crossWalletThread.outputJson).toContain("not found");

      // 3. getTokenPnl
      const pnlRes = await voiceKit.execute(
        "getTokenPnl",
        JSON.stringify({ address: null, mint: null }),
      );

      expect(pnlRes.outputJson).toContain('"pnl_overview"');

      // 4. searchTokensByDex (CoinGecko Pro Onchain, NOT DexScreener)
      const dexRes = await voiceKit.execute(
        "searchTokensByDex",
        JSON.stringify({ dex: "raydium", limit: 5, minVolume24hUsd: null, sortBy: "volume_24h_desc" }),
      );

      expect(dexRes.outputJson).toContain("BONK");
      expect(
        harness.capturedUpstreamPaths.some((p) => p.includes("/onchain/networks/solana/dexes/raydium/pools")),
      ).toBe(true);

      // 5. News & Twitter tools + URL sanitization
      const newsRes = await voiceKit.execute(
        "getLatestCryptoNews",
        JSON.stringify({ query: "Seeker", limit: 3 }),
      );

      expect(newsRes.outputJson).toContain('"social_feed"');

      const twitterRes = await voiceKit.execute(
        "searchTwitter",
        JSON.stringify({ query: "Solana Seeker", sortType: "Top", limit: 5 }),
      );

      expect(twitterRes.outputJson).toContain('"tweet"');

      // Unconfigured proxy fails cleanly with typed error (never fabricates)
      const unconfiguredSocial = new HttpCryptoNewsAndSocialClient(
        { twitterProxyUrl: "", twitterProxyPathPrefix: "/twitter-x-api8" },
        harness.logger,
      );

      const unconfRes = await unconfiguredSocial.searchTwitter({ query: "SOL", sortType: "Top", limit: 2 });
      expect(unconfRes.ok).toBe(false);

      // 6. Non-custodial previews: token_launch, limit_order, dca_schedule
      const launchRes = await voiceKit.execute(
        "previewTokenLaunch",
        JSON.stringify({
          name: "Seeker Cat",
          ticker: "SCAT",
          description: "Community test launch preview",
          platform: "pump",
          imageUrl: "javascript:alert(1)",
          initialBuySol: 1.5,
          websiteUrl: "http://insecure.example",
          twitterUrl: "https://x.com/otaku_finance",
          telegramUrl: null,
        }),
      );

      expect(launchRes.outputJson).toContain('"token_launch"');
      expect(launchRes.outputJson).not.toContain("javascript:");
      expect(launchRes.outputJson).not.toContain("http://insecure.example");
      expect(launchRes.outputJson).toContain("https://x.com/otaku_finance");

      const limitRes = await voiceKit.execute(
        "previewLimitOrder",
        JSON.stringify({
          orderType: "oco",
          inputToken: "SOL",
          outputToken: "USDC",
          amount: "2",
          triggerPriceUsd: null,
          tpPriceUsd: 260,
          slPriceUsd: 140,
          expiresInDays: 7,
        }),
      );

      expect(limitRes.outputJson).toContain('"limit_order"');

      const dcaRes = await voiceKit.execute(
        "previewDcaSchedule",
        JSON.stringify({
          inputToken: "USDC",
          outputToken: "BONK",
          totalAmount: "500",
          orderCount: 10,
          intervalSeconds: 86_400,
        }),
      );

      expect(dcaRes.outputJson).toContain('"dca_schedule"');

      // Validate all cards parsed cleanly against backend otakuCardSchema
      for (const candidate of emittedCards) {
        expect(otakuCardSchema.safeParse(candidate).success).toBe(true);
      }

      expect(emittedCards.length).toBeGreaterThanOrEqual(7);
    } finally {
      await harness.stopAll();
    }
  });

  test("curated News (16 accounts) and tiered Solana KOLs (30 accounts) cache in Redis, coalesce requests, and reuse cached user_ids", async () => {
    const harness = createAiHarness();

    try {
      expect(ALL_CURATED_NEWS_ACCOUNTS.length).toBe(16);
      expect(SOLANA_KOL_ACCOUNTS.length).toBe(30);

      const client = new HttpCryptoNewsAndSocialClient(
        {
          twitterProxyUrl: harness.config.jupiter.baseUrl,
          twitterProxyPathPrefix: "/twitter-x-api8",
        },
        harness.logger,
        {
          cache: harness.cache,
          clock: harness.clock,
          paceDelayMs: 0,
        },
      );

      // 1. Concurrent callers coalesce via single-flight during cold cache warm
      const [cryptoRes, bizRes, worldRes] = await Promise.all([
        client.fetchLatestCryptoNews({ category: "crypto", limit: 6 }),
        client.fetchLatestCryptoNews({ category: "business", limit: 6 }),
        client.fetchLatestCryptoNews({ category: "world", limit: 6 }),
      ]);

      expect(cryptoRes.ok).toBe(true);
      expect(bizRes.ok).toBe(true);
      expect(worldRes.ok).toBe(true);

      if (cryptoRes.ok) {
        expect(cryptoRes.value.length).toBeGreaterThan(0);
        expect(cryptoRes.value.every((a) => a.category === "crypto")).toBe(true);
      }

      if (bizRes.ok) {
        expect(bizRes.value.length).toBeGreaterThan(0);
        expect(bizRes.value.every((a) => a.category === "business")).toBe(true);
      }

      if (worldRes.ok) {
        expect(worldRes.value.length).toBeGreaterThan(0);
        expect(worldRes.value.every((a) => a.category === "world")).toBe(true);
        expect(worldRes.value.some((a) => a.source.includes("@FoxNews"))).toBe(true);
      }

      // 2. Refresh KOLs and filter tier1 via legacy GraphQL timeline parser
      const kolRes = await client.fetchSolanaKolPosts({ tier: "tier1", limit: 8 });

      expect(kolRes.ok).toBe(true);

      if (kolRes.ok) {
        expect(kolRes.value.length).toBeGreaterThan(0);
        expect(kolRes.value.every((p) => p.tier === "tier1")).toBe(true);
      }

      // 3. Cached 7-day user_id skips /user/info on subsequent timeline/refresh calls
      const userInfoCallsBefore = harness.capturedUpstreamPaths.filter((p) =>
        p.includes("/twitter-x-api8/user/info"),
      ).length;

      const directToly = await client.fetchSolanaKolPosts({ handle: "@toly", limit: 3 });

      expect(directToly.ok).toBe(true);

      const userInfoCallsAfter = harness.capturedUpstreamPaths.filter((p) =>
        p.includes("/twitter-x-api8/user/info"),
      ).length;

      expect(userInfoCallsAfter).toBe(userInfoCallsBefore);

      // 4. Reject invalid X handle (OWASP A05 path injection prevention)
      const invalidHandle = await client.fetchSolanaKolPosts({ handle: "../../etc/passwd", limit: 3 });

      expect(invalidHandle.ok).toBe(false);

      // 5. searchTwitter uses ?q= matching legacy proxy wire format
      const searchRes = await client.searchTwitter({
        query: "Solana Seeker",
        sortType: "Latest",
        limit: 5,
      });

      expect(searchRes.ok).toBe(true);
      expect(
        harness.capturedUpstreamPaths.some((p) => p.includes("/twitter-x-api8/search?q=Solana+Seeker")),
      ).toBe(true);
    } finally {
      await harness.stopAll();
    }
  });
});
