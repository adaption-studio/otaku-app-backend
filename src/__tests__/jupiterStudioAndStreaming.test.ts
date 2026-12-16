import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  parseJsonEventStream,
  readUIMessageStream,
  simulateReadableStream,
  uiMessageChunkSchema,
} from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";

import { AiChatApplicationService } from "@/application/ai/aiChatUseCases.ts";
import { createOtakuToolExecutors } from "@/application/ai/createOtakuAiTools.ts";
import { AuthApplicationService } from "@/application/auth/authUseCases.ts";
import { CheckReadinessUseCase } from "@/application/health/checkReadiness.ts";
import { MarketDiscoveryApplicationService } from "@/application/market/marketUseCases.ts";
import { PerpsApplicationService } from "@/application/perps/perpsUseCases.ts";
import { PortfolioApplicationService } from "@/application/portfolio/portfolioUseCases.ts";
import { PredictionMarketApplicationService } from "@/application/prediction/predictionUseCases.ts";
import { ReferralApplicationService } from "@/application/referral/referralUseCases.ts";
import { StudioApplicationService } from "@/application/studio/studioUseCases.ts";
import { SwapApplicationService } from "@/application/swap/swapUseCases.ts";
import { parseEnvironment } from "@/config/environment.ts";
import {
  assistantTxProposalSchema,
  type AssistantTxProposal,
  type CardLoadingContract,
  type OtakuCardContract,
} from "@/domain/ai/schemas.ts";
import { CoinGeckoHeliusTokenIntelligenceClient } from "@/infrastructure/ai/coingeckoHeliusTokenIntelligenceClient.ts";
import { HttpJupiterPredictionGateway } from "@/infrastructure/jupiter/jupiterPredictionClient.ts";
import {
  HttpJupiterStudioGateway,
  isSafeStudioUploadUrl,
} from "@/infrastructure/jupiter/jupiterStudioClient.ts";
import { HttpJupiterSwapGateway } from "@/infrastructure/jupiter/jupiterSwapClient.ts";
import { StructuredJsonLogger } from "@/infrastructure/logging/structuredLogger.ts";
import { CoinGeckoAndJupiterMarketClient } from "@/infrastructure/market/coingeckoAndJupiterMarketClient.ts";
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
import { HttpPhoenixPerpsGateway } from "@/infrastructure/phoenix/phoenixPerpsClient.ts";
import { HeliusDasAndWebhookClient } from "@/infrastructure/solana/heliusDasAndWebhookClient.ts";
import { HttpSolanaRpcUpstream } from "@/infrastructure/solana/httpSolanaRpcUpstream.ts";
import { OnChainSnsDomainResolver } from "@/infrastructure/solana/snsDomainResolver.ts";
import { SolanaRpcTransferBuilder } from "@/infrastructure/solana/solanaTransferBuilder.ts";
import { encodeBase58 } from "@/security/base58.ts";
import { WebCryptoEd25519Verifier } from "@/security/ed25519Verifier.ts";
import { JwtAccessService } from "@/security/jwtService.ts";
import { CryptoTokenMaterialGenerator } from "@/security/tokenGenerator.ts";
import { ok } from "@/shared/result.ts";
import { createApiServer } from "@/transport/http/createApiServer.ts";

const SOL_MINT = "So11111111111111111111111111111111111111112";

const BONK_MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

const LAUNCHED_MINT = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";

function createSampleTxBase64(): string {
  const bytes = new Uint8Array(96);

  bytes[0] = 1;
  bytes[65] = 1;

  return Buffer.from(bytes).toString("base64");
}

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

const createTxReqSchema = z.object({ creator: z.string() });

const metaPutReqSchema = z.object({ name: z.string() });

const authChallengeEnvelopeSchema = z.object({
  challenge: z.object({
    nonce: z.string(),
    message: z.string(),
  }),
});

const registerEnvelopeSchema = z.object({ accessToken: z.string() });

const prepareEnvelopeSchema = z.object({
  success: z.boolean(),
  mint: z.string(),
  studioUrl: z.string(),
  proposal: assistantTxProposalSchema,
});

const submitEnvelopeSchema = z.object({
  success: z.boolean(),
  mint: z.string(),
  configKey: z.string(),
});

describe("Jupiter Studio Token Launch & Streaming Skeleton Data Parts", () => {
  test("POST /api/v1/studio/tokens/prepare & /submit enforce auth, JWT creator/owner, presigned PUT uploads, and idempotency", async () => {
    let imageUploadedContentType = "";
    let metadataUploadedName = "";
    let lastCreateCreator = "";
    let lastSubmittedOwner = "";
    let lastSubmittedContent = "";
    const sampleTxBase64 = createSampleTxBase64();

    const mockUpstream = Bun.serve({
      port: 0,
      async fetch(req): Promise<Response> {
        const url = new URL(req.url);

        if (url.pathname === "/studio/v1/dbc-pool/create-tx" && req.method === "POST") {
          const parsed = createTxReqSchema.safeParse(await req.json());

          if (parsed.success) {
            lastCreateCreator = parsed.data.creator;
          }

          return Response.json({
            transaction: sampleTxBase64,
            mint: LAUNCHED_MINT,
            imagePresignedUrl: `${url.origin}/presigned/image`,
            metadataPresignedUrl: `${url.origin}/presigned/metadata`,
            imageUrl: `${url.origin}/static/images/${LAUNCHED_MINT}.png`,
          });
        }

        if (url.pathname === "/presigned/image" && req.method === "PUT") {
          imageUploadedContentType = req.headers.get("content-type") ?? "";
          await req.arrayBuffer();

          return new Response(null, { status: 200 });
        }

        if (url.pathname === "/presigned/metadata" && req.method === "PUT") {
          const parsedMeta = metaPutReqSchema.safeParse(await req.json());

          if (parsedMeta.success) {
            metadataUploadedName = parsedMeta.data.name;
          }

          return new Response(null, { status: 200 });
        }

        if (url.pathname === "/studio/v1/dbc-pool/submit" && req.method === "POST") {
          const form = await req.formData();

          lastSubmittedOwner = String(form.get("owner") ?? "");
          lastSubmittedContent = String(form.get("content") ?? "");

          return Response.json({
            success: true,
            data: {
              mint: LAUNCHED_MINT,
              configKey: "ConfigKeyExample11111111111111111111111111111",
            },
          });
        }

        return Response.json({ error: "Not mocked" }, { status: 404 });
      },
    });

    const baseHref = mockUpstream.url.href.replace(/\/+$/u, "");

    const configResult = parseEnvironment({
      APP_ENV: "test",
      PORT: "0",
      HOST: "127.0.0.1",
      PUBLIC_BASE_URL: "http://127.0.0.1:3000",
      SOLANA_RPC_PRIMARY_URL: baseHref,
      SOLANA_RPC_FALLBACK_URL: baseHref,
      COINGECKO_API_BASE_URL: `${baseHref}/api/v3`,
      COINGECKO_API_KEY: "CG-studio-test-key",
      JUPITER_API_BASE_URL: baseHref,
      JUPITER_API_KEY: "jup_test_key",
      PHOENIX_API_BASE_URL: baseHref,
      JWT_ACCESS_SECRET: "studio_jwt_secret_minimum_32_characters_long_key",
      RPC_TOKEN_SECRET: "studio_rpc_secret_minimum_32_characters_long_key",
      SOLANA_WEBHOOK_SECRET: "studio_sol_secret_minimum_32_characters_long_key",
    });

    if (!configResult.ok) {
      throw configResult.error;
    }

    const config = configResult.value;
    const clock = new ManualClock();
    const logger = new StructuredJsonLogger(() => {});
    const cache = new InMemoryKeyValueCache(clock);
    const store = new InMemoryWalletAndReferralStore();
    const revocationStore = new InMemoryAccessTokenRevocationStore(clock);
    const idempotencyStore = new InMemoryIdempotencyStore(clock);
    const rateLimiter = new InMemoryRateLimiter(clock);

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

    const studioService = new StudioApplicationService({
      gateway: new HttpJupiterStudioGateway(config.jupiter, logger),
    });

    const referralService = new ReferralApplicationService({
      referralRepository: store,
      cache,
    });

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
      },
    });

    try {
      const unauthPrepare = await fetch(
        new URL("/api/v1/studio/tokens/prepare", apiServer.url),
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: "Otaku Cat",
            ticker: "OCAT",
            description: "Community test coin",
            preset: "meme",
          }),
        },
      );

      expect(unauthPrepare.status).toBe(401);

      const wallet = createSignedKeypair();

      const chRes = await fetch(new URL("/api/v1/auth/challenge", apiServer.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ publicKey: wallet.publicKey }),
      });

      const chJson = authChallengeEnvelopeSchema.parse(await chRes.json());
      const nonceMessage = chJson.challenge.message;

      const regRes = await fetch(new URL("/api/v1/wallet/register", apiServer.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          publicKey: wallet.publicKey,
          signature: wallet.signMessage(nonceMessage),
          message: nonceMessage,
          nonce: chJson.challenge.nonce,
        }),
      });

      const regJson = registerEnvelopeSchema.parse(await regRes.json());
      const accessToken = regJson.accessToken;

      const preparePayload = JSON.stringify({
        name: "Otaku Cat",
        ticker: "$OCAT",
        description: "Jupiter Studio launched coin",
        preset: "indie",
      });

      const prepareRes = await fetch(
        new URL("/api/v1/studio/tokens/prepare", apiServer.url),
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
            "Idempotency-Key": "studio-prep-1",
          },
          body: preparePayload,
        },
      );

      expect(prepareRes.status).toBe(200);
      const prepBody = prepareEnvelopeSchema.parse(await prepareRes.json());

      expect(prepBody.success).toBe(true);
      expect(prepBody.mint).toBe(LAUNCHED_MINT);
      expect(prepBody.studioUrl).toBe(`https://jup.ag/studio/${LAUNCHED_MINT}`);
      expect(prepBody.proposal.kind).toBe("token_launch");
      expect(prepBody.proposal.submitMode).toBe("jupiter_studio");
      expect(prepBody.proposal.studioMeta?.mint).toBe(LAUNCHED_MINT);

      // Creator address must come strictly from verified JWT claims (OWASP A01)
      expect(lastCreateCreator).toBe(wallet.publicKey);
      expect(imageUploadedContentType).toBe("image/png");
      expect(metadataUploadedName).toBe("Otaku Cat");

      // Idempotent replay check
      const replayRes = await fetch(
        new URL("/api/v1/studio/tokens/prepare", apiServer.url),
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
            "Idempotency-Key": "studio-prep-1",
          },
          body: preparePayload,
        },
      );

      expect(replayRes.status).toBe(200);

      // Mismatched idempotency key must reject with 409 CONFLICT
      const conflictRes = await fetch(
        new URL("/api/v1/studio/tokens/prepare", apiServer.url),
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
            "Idempotency-Key": "studio-prep-1",
          },
          body: JSON.stringify({
            name: "Different Token",
            ticker: "DIFF",
            description: "Attempted mismatch",
            preset: "meme",
          }),
        },
      );

      expect(conflictRes.status).toBe(409);

      // Submit signed transaction via /api/v1/studio/tokens/submit
      const submitRes = await fetch(
        new URL("/api/v1/studio/tokens/submit", apiServer.url),
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
            "Idempotency-Key": "studio-sub-1",
          },
          body: JSON.stringify({
            signedTransaction: sampleTxBase64,
            content: "Launched from Otaku Seeker",
          }),
        },
      );

      expect(submitRes.status).toBe(200);
      const subBody = submitEnvelopeSchema.parse(await submitRes.json());

      expect(subBody.success).toBe(true);
      expect(subBody.mint).toBe(LAUNCHED_MINT);
      expect(lastSubmittedOwner).toBe(wallet.publicKey);
      expect(lastSubmittedContent).toBe("Launched from Otaku Seeker");
    } finally {
      await apiServer.stop(true);
      await mockUpstream.stop(true);
    }
  });

  test("rejects non-HTTPS presigned upload URLs when production baseUrl is configured (SSRF guard)", () => {
    expect(
      isSafeStudioUploadUrl("http://169.254.169.254/latest/meta-data", "https://api.jup.ag"),
    ).toBe(false);
    expect(isSafeStudioUploadUrl("http://127.0.0.1:8080/internal", "https://api.jup.ag")).toBe(
      false,
    );
    expect(
      isSafeStudioUploadUrl("https://static-create.jup.ag/images/mint.png", "https://api.jup.ag"),
    ).toBe(true);
    expect(isSafeStudioUploadUrl("http://127.0.0.1:5000/img", "http://127.0.0.1:5000")).toBe(true);
  });

  test("AI tools emit loading skeleton states before fetches, emit preliminary cards, and stream data-card-loading over /api/v1/chat", async () => {
    const sampleTxBase64 = createSampleTxBase64();

    const mockUpstream = Bun.serve({
      port: 0,
      fetch(req): Response {
        const url = new URL(req.url);

        if (url.pathname === "/studio/v1/dbc-pool/create-tx") {
          return Response.json({
            transaction: sampleTxBase64,
            mint: LAUNCHED_MINT,
            imagePresignedUrl: `${url.origin}/upload/img`,
            metadataPresignedUrl: `${url.origin}/upload/meta`,
            imageUrl: `${url.origin}/img.png`,
          });
        }

        if (url.pathname.startsWith("/upload/")) {
          return new Response(null, { status: 200 });
        }

        if (url.pathname === "/tokens/v2/search") {
          return Response.json([
            {
              id: BONK_MINT,
              name: "Bonk",
              symbol: "BONK",
              icon: "https://cdn.example/bonk.png",
              usdPrice: 0.000025,
              mcap: 1_800_000_000,
              stats24h: { priceChange: 5.5, buyVolume: 50_000_000, sellVolume: 50_000_000 },
            },
          ]);
        }

        if (url.pathname === "/swap/v2/order") {
          return Response.json({
            inputMint: SOL_MINT,
            outputMint: BONK_MINT,
            inAmount: "1000000000",
            outAmount: "7000000000",
            priceImpactPct: "0.02",
            slippageBps: 50,
            requestId: "req_quote_1",
            router: "Jupiter Iris",
          });
        }

        if (url.pathname.startsWith("/v1/view/exchange/markets")) {
          return Response.json([
            {
              symbol: "SOL-PERP",
              baseSymbol: "SOL",
              markPriceUsd: 185.5,
              change24hPct: 4.2,
              fundingRatePct: 0.008,
              openInterestUsd: 12_000_000,
              maxLeverage: 20,
            },
          ]);
        }

        if (url.pathname.startsWith("/v1/market/stats/latest")) {
          return Response.json({ "SOL-PERP": { markPrice: 185.5 } });
        }

        if (url.pathname.startsWith("/v1/view/orderbook/")) {
          return Response.json({ bids: [[185.4, 10]], asks: [[185.6, 10]] });
        }

        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: { items: [], total: 0, nativeBalance: { lamports: 500_000_000, price_per_sol: 180 } },
        });
      },
    });

    const baseHref = mockUpstream.url.href.replace(/\/+$/u, "");

    const configResult = parseEnvironment({
      APP_ENV: "test",
      PORT: "0",
      HOST: "127.0.0.1",
      PUBLIC_BASE_URL: "http://127.0.0.1:3000",
      SOLANA_RPC_PRIMARY_URL: baseHref,
      SOLANA_RPC_FALLBACK_URL: baseHref,
      COINGECKO_API_BASE_URL: `${baseHref}/api/v3`,
      COINGECKO_API_KEY: "CG-stream-test-key",
      JUPITER_API_BASE_URL: baseHref,
      JUPITER_API_KEY: "jup_stream_test",
      PHOENIX_API_BASE_URL: baseHref,
      JWT_ACCESS_SECRET: "stream_jwt_secret_minimum_32_characters_long_key",
      RPC_TOKEN_SECRET: "stream_rpc_secret_minimum_32_characters_long_key",
      SOLANA_WEBHOOK_SECRET: "stream_sol_secret_minimum_32_characters_long_key",
    });

    if (!configResult.ok) {
      throw configResult.error;
    }

    const config = configResult.value;
    const clock = new ManualClock();
    const logger = new StructuredJsonLogger(() => {});
    const cache = new InMemoryKeyValueCache(clock);
    const store = new InMemoryWalletAndReferralStore();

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
      mockUpstream.url.origin,
    );

    const swapService = new SwapApplicationService({
      jupiterGateway: new HttpJupiterSwapGateway(config.jupiter),
      transactionBroadcaster: {
        async broadcastSignedTransaction() {
          return ok("5xSig");
        },
      },
      cache,
    });

    const studioService = new StudioApplicationService({
      gateway: new HttpJupiterStudioGateway(config.jupiter, logger),
    });

    const predictionService = new PredictionMarketApplicationService({
      gateway: new HttpJupiterPredictionGateway(config.jupiter),
      cache,
    });

    const perpsService = new PerpsApplicationService({
      gateway: new HttpPhoenixPerpsGateway(config.phoenix),
      cache,
    });

    const loadingEvents: CardLoadingContract[] = [];
    const preliminaryCards: OtakuCardContract[] = [];
    const proposals: AssistantTxProposal[] = [];

    const executors = createOtakuToolExecutors({
      walletId: "w_stream_1",
      publicKey: createSignedKeypair().publicKey,
      memoryRepository: new InMemoryAiMemoryRepository(),
      portfolioService,
      marketService,
      tokenIntelligence,
      swapService,
      studioService,
      predictionService,
      perpsService,
      transferBuilder: new SolanaRpcTransferBuilder(rpcUpstream),
      transactionGateway: heliusClient,
      rateLimiter: new InMemoryRateLimiter(clock),
      onCardLoading: (loading) => loadingEvents.push(loading),
      onPreliminaryCard: (card) => preliminaryCards.push(card),
      onTransactionProposal: (prop) => proposals.push(prop),
      clock,
      logger,
    });

    try {
      await executors.searchTokens({ query: "BONK", limit: 3 });
      await executors.quoteSwap({
        inputMint: SOL_MINT,
        outputMint: BONK_MINT,
        amountBaseUnits: "1000000000",
        slippageBps: 50,
      });
      await executors.getPerpMarkets({ symbol: "SOL-PERP" });

      const launchRes = await executors.prepareTokenLaunch({
        name: "JupCoin",
        ticker: "JUPC",
        description: "Launched via Jupiter Studio",
        preset: "meme",
      });

      expect(launchRes.ok).toBe(true);
      expect(proposals.some((p) => p.kind === "token_launch" && p.submitMode === "jupiter_studio")).toBe(true);
      expect(loadingEvents.map((e) => e.cardType)).toEqual([
        "token_list",
        "swap_preview",
        "perp_market",
        "token_launch",
      ]);
      expect(preliminaryCards.some((c) => c.type === "token_list")).toBe(true);
      expect(preliminaryCards.some((c) => c.type === "swap_preview")).toBe(true);
      expect(preliminaryCards.some((c) => c.type === "perp_market")).toBe(true);
      expect(
        preliminaryCards.some(
          (c) =>
            c.type === "token_launch" &&
            c.platform === "jupiter_studio" &&
            c.mintAddress === LAUNCHED_MINT &&
            c.status === "ready",
        ),
      ).toBe(true);

      // Verify full SSE stream emits data-card-loading -> data-otaku-card -> reconciled ready status
      let callIdx = 0;

      const model = new MockLanguageModelV3({
        doStream: async () => {
          callIdx += 1;

          if (callIdx === 1) {
            return {
              stream: simulateReadableStream({
                chunks: [
                  {
                    type: "tool-call",
                    toolCallId: "tc_launch_1",
                    toolName: "prepareTokenLaunch",
                    input: JSON.stringify({
                      name: "JupCoin",
                      ticker: "JUPC",
                      description: "Launched via Jupiter Studio",
                      preset: "meme",
                      quoteToken: "USDC",
                      initialMarketCapUsd: null,
                      migrationMarketCapUsd: null,
                      antiSniping: null,
                      feeBps: 100,
                      websiteUrl: null,
                      twitterUrl: null,
                      telegramUrl: null,
                    }),
                  },
                  {
                    type: "finish",
                    finishReason: { unified: "tool-calls", raw: "tool_calls" },
                    usage: {
                      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                      outputTokens: { total: 10, text: 0, reasoning: 10 },
                    },
                  },
                ],
              }),
            };
          }

          return {
            stream: simulateReadableStream({
              chunks: [
                { type: "text-start", id: "t1" },
                {
                  type: "text-delta",
                  id: "t1",
                  delta: JSON.stringify({
                    content: "I've prepared the transaction for you. Tap Review & Approve on your screen to verify and sign.",
                    card: { type: "conversation" },
                  }),
                },
                { type: "text-end", id: "t1" },
                {
                  type: "finish",
                  finishReason: { unified: "stop", raw: "stop" },
                  usage: {
                    inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 20, text: 20, reasoning: 0 },
                  },
                },
              ],
            }),
          };
        },
      });

      const chatService = new AiChatApplicationService({
        modelProvider: {
          async resolveModel() {
            return ok(model);
          },
        },
        maxSteps: 4,
        chatRepository: new InMemoryChatHistoryRepository(),
        memoryRepository: new InMemoryAiMemoryRepository(),
        portfolioService,
        marketService,
        tokenIntelligence,
        swapService,
        studioService,
        predictionService,
        perpsService,
        transferBuilder: new SolanaRpcTransferBuilder(rpcUpstream),
        transactionGateway: heliusClient,
        clock,
        logger,
      });

      const sseRes = await chatService.streamChat({
        walletId: "w_stream_1",
        publicKey: createSignedKeypair().publicKey,
        requestId: "req_stream_studio",
        messages: [{ role: "user", content: "Launch JupCoin ticker JUPC" }],
      });

      expect(sseRes.ok).toBe(true);

      if (sseRes.ok) {
        const sseText = await sseRes.value.text();

        expect(sseText).toContain('"type":"data-card-loading"');
        expect(sseText).toContain('"cardType":"token_launch"');
        expect(sseText).toContain('"status":"loading"');
        expect(sseText).toContain('"type":"data-otaku-card"');
        expect(sseText).toContain('"platform":"jupiter_studio"');
        expect(sseText).toContain('"type":"data-tx-proposal"');
        expect(sseText).toContain('"submitMode":"jupiter_studio"');
        expect(sseText).toContain('"status":"ready"');

        // Verify 100% conformance with official AI SDK v7 parseJsonEventStream + uiMessageChunkSchema + readUIMessageStream
        const rawBytesStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(sseText));
            controller.close();
          },
        });

        const observedChunkTypes: string[] = [];

        const validatedChunkStream = parseJsonEventStream({
          stream: rawBytesStream,
          schema: uiMessageChunkSchema,
        }).pipeThrough(
          new TransformStream({
            transform(parsed, controller) {
              expect(parsed.success).toBe(true);

              if (parsed.success) {
                observedChunkTypes.push(parsed.value.type);
                controller.enqueue(parsed.value);
              }
            },
          }),
        );

        let finalAssembledPartsCount = 0;

        for await (const assembledMessage of readUIMessageStream({
          stream: validatedChunkStream,
        })) {
          finalAssembledPartsCount = assembledMessage.parts.length;
        }

        expect(observedChunkTypes[0]).toBe("start");
        expect(observedChunkTypes[observedChunkTypes.length - 1]).toBe("finish");
        expect(observedChunkTypes.indexOf("text-end")).toBeGreaterThan(-1);
        expect(observedChunkTypes.indexOf("text-end")).toBeLessThan(
          observedChunkTypes.lastIndexOf("finish"),
        );
        expect(finalAssembledPartsCount).toBeGreaterThan(0);
      }
    } finally {
      await mockUpstream.stop(true);
    }
  });
});
