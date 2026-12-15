import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { AuthApplicationService } from "@/application/auth/authUseCases.ts";
import { CheckReadinessUseCase } from "@/application/health/checkReadiness.ts";
import { MarketDiscoveryApplicationService } from "@/application/market/marketUseCases.ts";
import { HeliusWebhookSyncService } from "@/application/portfolio/heliusWebhookSyncService.ts";
import { PortfolioApplicationService } from "@/application/portfolio/portfolioUseCases.ts";
import { ReferralApplicationService } from "@/application/referral/referralUseCases.ts";
import { parseEnvironment } from "@/config/environment.ts";
import { StructuredJsonLogger } from "@/infrastructure/logging/structuredLogger.ts";
import { CoinGeckoAndJupiterMarketClient } from "@/infrastructure/market/coingeckoAndJupiterMarketClient.ts";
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
import {
  deriveSnsNameAccountKey,
  OnChainSnsDomainResolver,
} from "@/infrastructure/solana/snsDomainResolver.ts";
import { decodeSolanaPublicKey, encodeBase58 } from "@/security/base58.ts";
import { WebCryptoEd25519Verifier } from "@/security/ed25519Verifier.ts";
import { JwtAccessService } from "@/security/jwtService.ts";
import { CryptoTokenMaterialGenerator } from "@/security/tokenGenerator.ts";
import { jsonValueSchema } from "@/shared/json.ts";
import { createApiServer } from "@/transport/http/createApiServer.ts";

const SOL_MINT = "So11111111111111111111111111111111111111112";

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const DEX_MEME_MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

const SCAM_SUS_MINT = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";

const SOL_TLD_AUTHORITY = "58PwtjSDuFHuUkYjH9BYnnQKHfwo9reZhC2zMJv9JPkx";

const authSessionSchema = z.object({
  success: z.literal(true),
  accessToken: z.string(),
  refreshToken: z.string(),
  wallet: z.object({ id: z.string(), publicKey: z.string() }),
});

const challengeSchema = z.object({
  success: z.literal(true),
  challenge: z.object({ nonce: z.string(), message: z.string() }),
});

const portfolioEnvelopeSchema = z.object({
  success: z.literal(true),
  data: z.object({
    totalBalance: z.number(),
    totalChange: z.object({ value: z.number(), percentage: z.number() }),
    items: z.array(
      z.object({
        mintAddress: z.string(),
        symbol: z.string(),
        balance: z.number(),
        price: z.number(),
        numericValue: z.number(),
      }),
    ),
    collectibles: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        collectionCoingeckoId: z.string().optional(),
        floorPriceUsd: z.number().optional(),
      }),
    ),
  }),
});

async function registerTestWallet(baseUrl: URL) {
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

function createPhase3Harness() {
  let dasCallCount = 0;
  let cgPriceCallCount = 0;
  let cgFxCallCount = 0;
  let cgNftStatsCallCount = 0;
  let failMarketUpstream = false;
  let failPriceUpstream = false;

  const webhookCalls: {
    readonly method: string;
    readonly path: string;
    readonly body: string;
  }[] = [];

  const invalidatedEvents: string[] = [];
  const logLines: string[] = [];
  const vitalikOwnerBytes = new Uint8Array(32).fill(11);
  const vitalikOwnerBase58 = encodeBase58(vitalikOwnerBytes);
  const tldBytesResult = decodeSolanaPublicKey(SOL_TLD_AUTHORITY);

  if (!tldBytesResult.ok) {
    throw tldBytesResult.error;
  }

  const vitalikPdaResult = deriveSnsNameAccountKey("vitalik", tldBytesResult.value);

  if (!vitalikPdaResult.ok) {
    throw vitalikPdaResult.error;
  }

  const vitalikNameAccountPda = vitalikPdaResult.value;

  const mockHelius = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      const rawBody = request.method === "GET" || request.method === "DELETE" ? "" : await request.text();

      if (url.pathname.startsWith("/v0/webhooks")) {
        webhookCalls.push({ method: request.method, path: url.pathname, body: rawBody });

        if (request.method === "DELETE") {
          return new Response(null, { status: 200 });
        }

        if (url.pathname.endsWith("/toggle")) {
          return Response.json({ active: true });
        }

        if (request.method === "GET" && url.pathname === "/v0/webhooks") {
          return Response.json([
            {
              webhookID: "wh_helius_shard_0",
              webhookURL: "https://api.otakufinance.trade/api/v1/webhooks/solana",
              accountAddresses: [],
            },
          ]);
        }

        const parsedAddresses = rawBody.length > 0
          ? z.object({ accountAddresses: z.array(z.string()).default([]) }).parse(JSON.parse(rawBody)).accountAddresses
          : [];

        return Response.json({
          webhookID: "wh_helius_shard_0",
          webhookURL: "https://api.otakufinance.trade/api/v1/webhooks/solana",
          accountAddresses: parsedAddresses,
        });
      }

      if (url.pathname === "/v1/parsed-events/transaction-history") {
        const reqJson = z.object({ address: z.string() }).parse(JSON.parse(rawBody));

        return Response.json({
          paginationToken: "cursor_page_2",
          data: [
            {
              signature: "5TxParsedEventsSig1111111111111111111111111",
              parserStatus: "OK",
              parsed: {
                blockTime: 1_700_000_500,
                fee: 5_000,
                summary: {
                  type: "swap",
                  description: "Swapped 1 SOL for 200 USDC",
                  parsedData: { protocol: "JUPITER" },
                },
                nativeTransfers: [
                  {
                    fromUserAccount: reqJson.address,
                    toUserAccount: "Pool111111111111111111111111111111111111111",
                    amount: 1_000_000_000,
                  },
                ],
                tokenTransfers: [
                  {
                    mint: USDC_MINT,
                    fromUserAccount: "Pool111111111111111111111111111111111111111",
                    toUserAccount: reqJson.address,
                    rawTokenAmount: "200000000",
                    decimals: 6,
                    symbol: "USDC",
                  },
                ],
              },
            },
          ],
        });
      }

      const rpcReq = z
        .object({ method: z.string(), params: jsonValueSchema.optional() })
        .safeParse(JSON.parse(rawBody));

      if (rpcReq.success && rpcReq.data.method === "getAssetsByOwner") {
        dasCallCount += 1;

        return Response.json({
          jsonrpc: "2.0",
          id: "1",
          result: {
            nativeBalance: { lamports: 2_000_000_000, price_per_sol: 180 },
            items: [
              {
                id: USDC_MINT,
                interface: "FungibleToken",
                content: {
                  metadata: { name: "USD Coin", symbol: "USDC" },
                  links: { image: "https://cdn.example/usdc.png" },
                },
                token_info: { symbol: "USDC", balance: 150_000_000, decimals: 6 },
              },
              {
                id: DEX_MEME_MINT,
                interface: "FungibleToken",
                content: {
                  metadata: { name: "Bonk", symbol: "BONK" },
                  links: { image: "https://cdn.example/bonk.png" },
                },
                token_info: { symbol: "BONK", balance: 1_000_000_000, decimals: 5 },
              },
              {
                id: "NftAssetMadLad00111111111111111111111111111",
                interface: "V1_NFT",
                content: {
                  metadata: { name: "Mad Lad #42", symbol: "MAD", description: "xNFT collectible" },
                  links: { image: "https://cdn.example/madlad42.png" },
                },
                grouping: [
                  {
                    group_key: "collection",
                    group_value: "J1S9H3QjnRtBbbuD4HjPV6RpRhwuk4zKbxsnCHuTgh9w",
                    collection_metadata: { name: "Mad Lads" },
                  },
                ],
              },
            ],
          },
        });
      }

      if (rpcReq.success && rpcReq.data.method === "getAccountInfo") {
        const paramsArr = z.array(jsonValueSchema).safeParse(rpcReq.data.params);
        const queriedAddress = paramsArr.success ? z.string().safeParse(paramsArr.data[0]) : undefined;

        if (queriedAddress?.success && queriedAddress.data === vitalikNameAccountPda) {
          const recordBytes = new Uint8Array(96);

          recordBytes.set(vitalikOwnerBytes, 32);

          return Response.json({
            jsonrpc: "2.0",
            id: "sns-resolve",
            result: {
              value: {
                data: [Buffer.from(recordBytes).toString("base64"), "base64"],
              },
            },
          });
        }

        return Response.json({ jsonrpc: "2.0", id: "sns-resolve", result: { value: null } });
      }

      return new Response("not found", { status: 404 });
    },
  });

  const mockCoinGeckoPro = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url);

      expect(request.headers.get("x-cg-pro-api-key")).toBe("CG-test-pro-key");

      if (failMarketUpstream && url.pathname.includes("/onchain/networks/solana/")) {
        return new Response("rate limited", { status: 429 });
      }

      if (url.pathname.endsWith("/simple/price")) {
        if (url.searchParams.get("ids") === "usd-coin,solana") {
          cgFxCallCount += 1;

          return Response.json({
            "usd-coin": {
              usd: 1.0,
              eur: 0.92,
              gbp: 0.79,
              jpy: 155.0,
              ngn: 1600.0,
              inr: 84.0,
              brl: 5.8,
              vnd: 25400.0,
              php: 58.0,
              pkr: 278.0,
            },
            solana: { usd: 200.0 },
          });
        }

        if (failPriceUpstream) {
          return new Response("upstream error", { status: 500 });
        }

        cgPriceCallCount += 1;

        return Response.json({
          solana: { usd: 200.0, usd_24h_change: 5.0, usd_market_cap: 95_000_000_000 },
        });
      }

      if (url.pathname.endsWith("/simple/token_price/solana")) {
        if (failPriceUpstream) {
          return new Response("upstream error", { status: 500 });
        }

        cgPriceCallCount += 1;

        return Response.json({
          [USDC_MINT.toLowerCase()]: {
            usd: 1.0,
            usd_24h_change: 0.01,
            usd_market_cap: 38_000_000_000,
          },
          ["Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB".toLowerCase()]: {
            usd: 1.0,
            usd_24h_change: 0.0,
            usd_market_cap: 120_000_000_000,
          },
        });
      }

      if (url.pathname.includes("/onchain/simple/networks/solana/token_price/")) {
        if (failPriceUpstream) {
          return new Response("upstream error", { status: 500 });
        }

        cgPriceCallCount += 1;

        return Response.json({
          data: {
            attributes: {
              token_prices: { [DEX_MEME_MINT]: "0.002" },
              h24_price_change_percentage: { [DEX_MEME_MINT]: "12.5" },
              market_cap_usd: { [DEX_MEME_MINT]: "1500000000" },
            },
          },
        });
      }

      if (url.pathname.endsWith("/nfts/list")) {
        return Response.json([
          { id: "mad-lads", name: "Mad Lads", symbol: "MAD", asset_platform_id: "solana" },
          { id: "pudgy-penguins", name: "Pudgy Penguins", symbol: "PPG", asset_platform_id: "ethereum" },
        ]);
      }

      if (url.pathname.endsWith("/nfts/mad-lads")) {
        cgNftStatsCallCount += 1;

        return Response.json({
          id: "mad-lads",
          name: "Mad Lads",
          symbol: "MAD",
          description: "Mad Lads on Solana",
          image: { small: "https://cdn.example/mad-small.png" },
          banner_image: "https://cdn.example/mad-banner.png",
          floor_price: { usd: 6200.5, native_currency: 31.0 },
          volume_24h: { usd: 450000 },
          market_cap: { usd: 61800000 },
          floor_price_in_usd_24h_percentage_change: 4.2,
          links: { homepage: "https://madlads.com", twitter: "https://x.com/MadLads" },
        });
      }

      if (url.pathname.includes("/onchain/networks/solana/trending_pools")) {
        return Response.json({
          data: [
            {
              attributes: {
                name: "SOL / USDC",
                base_token_price_usd: "200.00",
                market_cap_usd: "95000000000",
                price_change_percentage: { h24: "5.2" },
                volume_usd: { h24: "850000000" },
              },
              relationships: { base_token: { data: { id: `solana_${SOL_MINT}` } } },
            },
          ],
          included: [
            {
              id: `solana_${SOL_MINT}`,
              attributes: {
                address: SOL_MINT,
                name: "Solana",
                symbol: "SOL",
                image_url: "https://cdn.example/sol.png",
              },
            },
          ],
        });
      }

      if (url.pathname.includes("/onchain/networks/solana/new_pools")) {
        return Response.json({
          data: [
            {
              attributes: {
                name: "NEW / SOL",
                base_token_price_usd: "0.05",
                fdv_usd: "500000",
                price_change_percentage: { h24: "42.0" },
                volume_usd: { h24: "120000" },
              },
              relationships: { base_token: { data: { id: `solana_${DEX_MEME_MINT}` } } },
            },
          ],
        });
      }

      if (url.pathname.includes(`/onchain/networks/solana/tokens/${SOL_MINT}`)) {
        return Response.json({
          data: {
            attributes: {
              address: SOL_MINT,
              name: "Solana Onchain",
              symbol: "SOL",
              image_url: "https://cdn.example/sol.png",
              price_usd: "200.50",
              market_cap_usd: "95000000000",
              volume_usd: { h24: "850000000" },
            },
          },
        });
      }

      if (url.pathname.includes("/onchain/search/pools")) {
        return Response.json({
          data: [
            {
              attributes: {
                name: "OTAKU / SOL",
                base_token_price_usd: "0.42",
                fdv_usd: "4200000",
                price_change_percentage: { h24: "12.5" },
                volume_usd: { h24: "310000" },
              },
              relationships: { base_token: { data: { id: `solana_${DEX_MEME_MINT}` } } },
            },
          ],
          included: [
            {
              id: `solana_${DEX_MEME_MINT}`,
              attributes: {
                address: DEX_MEME_MINT,
                name: "Otaku Token",
                symbol: "OTAKU",
                image_url: "https://cdn.example/otaku.png",
              },
            },
          ],
        });
      }

      return new Response("not found", { status: 404 });
    },
  });

  const mockJupiterTokens = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      if (failMarketUpstream) {
        return new Response("down", { status: 503 });
      }

      const url = new URL(req.url);

      if (url.pathname.endsWith("/tokens/v2/search")) {
        const searchQuery = url.searchParams.get("query") ?? "";

        if (searchQuery === "otaku" || searchQuery === SOL_MINT) {
          return Response.json([]);
        }
      }

      return Response.json([
        {
          id: DEX_MEME_MINT,
          name: "Bonk",
          symbol: "BONK",
          icon: "https://cdn.example/bonk.png",
          isVerified: true,
          organicScore: 95,
          usdPrice: 0.002,
          mcap: 1_500_000_000,
          stats24h: { priceChange: 18.4, buyVolume: 25_000_000, sellVolume: 20_000_000 },
        },
        {
          id: SCAM_SUS_MINT,
          name: "Flagged Sus Token",
          symbol: "SUS",
          usdPrice: 1.0,
          mcap: 999_999,
          audit: { isSus: true },
          stats24h: { priceChange: 500, buyVolume: 1_000, sellVolume: 1_000 },
        },
      ]);
    },
  });

  const webhookSecret = "phase3_sol_webhook_secret_minimum_32_characters_long";

  const configResult = parseEnvironment({
    APP_ENV: "test",
    PORT: "0",
    HOST: "127.0.0.1",
    PUBLIC_BASE_URL: "http://127.0.0.1:3000",
    WEBHOOK_PUBLIC_BASE_URL: "https://api.otakufinance.trade",
    SOLANA_RPC_PRIMARY_URL: mockHelius.url.href,
    SOLANA_RPC_FALLBACK_URL: mockHelius.url.href,
    HELIUS_API_KEY: "test_helius_key",
    COINGECKO_API_BASE_URL: `${mockCoinGeckoPro.url.href.replace(/\/+$/u, "")}/api/v3`,
    COINGECKO_API_KEY: "CG-test-pro-key",
    JUPITER_API_BASE_URL: mockJupiterTokens.url.href,
    JWT_ACCESS_SECRET: "phase3_jwt_secret_minimum_32_characters_long_key",
    RPC_TOKEN_SECRET: "phase3_rpc_secret_minimum_32_characters_long_key",
    SOLANA_WEBHOOK_SECRET: webhookSecret,
  });

  if (!configResult.ok) {
    throw configResult.error;
  }

  const baseConfig = configResult.value;

  const config = {
    ...baseConfig,
    coingecko: {
      ...baseConfig.coingecko,
      isPro: true,
    },
    heliusWebhook: {
      enabled: true,
      apiBaseUrl: mockHelius.url.href.replace(/\/+$/u, ""),
      apiKey: "test_helius_key",
      targetWebhookUrl: "https://api.otakufinance.trade/api/v1/webhooks/solana",
    },
  };

  const clock = new ManualClock();
  const cache = new InMemoryKeyValueCache(clock);
  const store = new InMemoryWalletAndReferralStore();
  const revocationStore = new InMemoryAccessTokenRevocationStore(clock);

  const logger = new StructuredJsonLogger((line) => {
    logLines.push(line);
  });

  const heliusClient = new HeliusDasAndWebhookClient(config.solanaRpc, config.heliusWebhook, logger);

  const webhookSync = new HeliusWebhookSyncService({
    enabled: true,
    targetWebhookUrl: config.heliusWebhook.targetWebhookUrl,
    webhookSecret,
    registry: store,
    gateway: heliusClient,
    logger,
    debounceMs: 15,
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
    walletLifecycleHook: webhookSync,
    auditSink: { onAuthFailure() {}, onRefreshTokenReuseDetected() {} },
  });

  const marketClient = new CoinGeckoAndJupiterMarketClient(config.coingecko, config.jupiter, logger);
  const rpcUpstream = new HttpSolanaRpcUpstream(config.solanaRpc, logger);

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
    eventPublisher: {
      publishPortfolioInvalidation(walletId, signature, eventType) {
        invalidatedEvents.push(`${walletId}:${eventType}:${signature}`);
      },
    },
  });

  const marketService = new MarketDiscoveryApplicationService({
    gateway: marketClient,
    cache,
    logger,
    fxRateResolver: portfolioService,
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
      rateLimiter: new InMemoryRateLimiter(clock),
      idempotencyStore: new InMemoryIdempotencyStore(clock),
    },
    trading: {
      portfolioService,
      marketService,
    },
  });

  return {
    server,
    webhookSecret,
    webhookSync,
    heliusClient,
    webhookCalls,
    invalidatedEvents,
    logLines,
    vitalikOwnerBase58,
    getCounters() {
      return { dasCallCount, cgPriceCallCount, cgFxCallCount, cgNftStatsCallCount };
    },
    setFailMarketUpstream(flag: boolean) {
      failMarketUpstream = flag;
    },
    setFailPriceUpstream(flag: boolean) {
      failPriceUpstream = flag;
    },
    store,
    async stopAll() {
      webhookSync.stop();
      await server.stop(true);
      await mockHelius.stop(true);
      await mockCoinGeckoPro.stop(true);
      await mockJupiterTokens.stop(true);
    },
  };
}

describe("Helius Webhooks, Shared CoinGecko Pro Portfolio & NFTs, History, .sol Domains & Market Discovery", () => {
  test("auto-registers new wallets into Helius Enhanced Webhook and removes deleted accounts", async () => {
    const harness = createPhase3Harness();

    try {
      const userA = await registerTestWallet(harness.server.url);

      await harness.webhookSync.syncNow();
      expect(harness.webhookCalls.some((call) => call.method === "POST" && call.path === "/v0/webhooks")).toBe(
        true,
      );

      const userB = await registerTestWallet(harness.server.url);

      await harness.webhookSync.syncNow();

      const updateCall = harness.webhookCalls.findLast(
        (call) => call.method === "PUT" && call.path === "/v0/webhooks/wh_helius_shard_0",
      );

      expect(updateCall?.body.includes(userA.wallet.publicKey)).toBe(true);
      expect(updateCall?.body.includes(userB.wallet.publicKey)).toBe(true);

      const delRes = await fetch(new URL("/api/v1/auth/delete-account", harness.server.url), {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${userB.accessToken}`,
        },
        body: JSON.stringify({ refreshToken: userB.refreshToken }),
      });

      expect(delRes.status).toBe(200);
      await harness.webhookSync.syncNow();

      const lastCall = harness.webhookCalls[harness.webhookCalls.length - 1];

      expect(lastCall?.body.includes(userA.wallet.publicKey)).toBe(true);
      expect(lastCall?.body.includes(userB.wallet.publicKey)).toBe(false);

      expect((await harness.heliusClient.listAllWebhooks()).ok).toBe(true);
      expect((await harness.heliusClient.toggleWebhook("wh_helius_shard_0", true)).ok).toBe(true);
    } finally {
      await harness.stopAll();
    }
  });

  test("fetches Helius DAS holdings & NFTs, shares CoinGecko Pro prices across users, and invalidates on Helius webhook", async () => {
    const harness = createPhase3Harness();

    try {
      const userA = await registerTestWallet(harness.server.url);
      const userB = await registerTestWallet(harness.server.url);

      const portARes = await fetch(new URL("/api/v1/portfolio", harness.server.url), {
        headers: { Authorization: `Bearer ${userA.accessToken}` },
      });

      expect(portARes.status).toBe(200);
      const portA = portfolioEnvelopeSchema.parse(await portARes.json());

      // 2 SOL * $200 + 150 USDC * $1 + 10,000 BONK * $0.002 = $570.00
      expect(portA.data.totalBalance).toBe(570);
      expect(portA.data.collectibles[0]?.collectionCoingeckoId).toBe("mad-lads");
      expect(portA.data.collectibles[0]?.floorPriceUsd).toBe(6200.5);

      const countersAfterA = harness.getCounters();

      expect(countersAfterA.dasCallCount).toBe(1);
      expect(countersAfterA.cgPriceCallCount).toBe(3);
      expect(countersAfterA.cgNftStatsCallCount).toBe(1);

      // User B holds the exact same tokens & NFT collection -> 0 extra CoinGecko price/NFT calls!
      const portBRes = await fetch(new URL("/api/v1/portfolio", harness.server.url), {
        headers: { Authorization: `Bearer ${userB.accessToken}` },
      });

      expect(portBRes.status).toBe(200);
      const countersAfterB = harness.getCounters();

      expect(countersAfterB.dasCallCount).toBe(2);
      expect(countersAfterB.cgPriceCallCount).toBe(3);
      expect(countersAfterB.cgNftStatsCallCount).toBe(1);

      // Repeat call by User A hits 60-minute holdings cache -> 0 extra DAS calls!
      await fetch(new URL("/api/v1/portfolio", harness.server.url), {
        headers: { Authorization: `Bearer ${userA.accessToken}` },
      });
      expect(harness.getCounters().dasCallCount).toBe(2);

      // 7-day balance history & direct NFT collection endpoint
      const histRes = await fetch(new URL("/api/v1/portfolio/balance-history", harness.server.url), {
        headers: { Authorization: `Bearer ${userA.accessToken}` },
      });

      expect(histRes.status).toBe(200);

      const histBody = z
        .object({ data: z.array(z.object({ usdValue: z.number() })), solPrice: z.number() })
        .parse(await histRes.json());

      expect(histBody.data[0]?.usdValue).toBe(570);
      expect(histBody.solPrice).toBe(200);

      const nftColRes = await fetch(new URL("/api/v1/nfts/collections/mad-lads", harness.server.url), {
        headers: { Authorization: `Bearer ${userA.accessToken}` },
      });

      expect(nftColRes.status).toBe(200);

      // Forged webhook secret must be rejected in constant time (OWASP A04 / A08 / A09)
      const forgedWebhook = await fetch(new URL("/api/v1/webhooks/solana", harness.server.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer forged_wrong_webhook_secret_do_not_log",
        },
        body: JSON.stringify([{ signature: "5WebhookSig1111111111111111111111111111111" }]),
      });

      expect(forgedWebhook.status).toBe(401);
      expect(harness.logLines.join("\n").includes("security.webhook_signature_failed")).toBe(true);
      expect(harness.logLines.join("\n").includes("forged_wrong_webhook_secret_do_not_log")).toBe(false);

      // Authentic Helius webhook invalidates User A's 60m holdings cache & emits realtime WS invalidation!
      const webhookPayload = [
        {
          signature: "5RealHeliusWebhookSig11111111111111111111111",
          nativeTransfers: [
            {
              fromUserAccount: "Sender111111111111111111111111111111111111",
              toUserAccount: userA.wallet.publicKey,
            },
          ],
        },
      ];

      const validWebhook = await fetch(new URL("/api/v1/webhooks/solana", harness.server.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${harness.webhookSecret}`,
        },
        body: JSON.stringify(webhookPayload),
      });

      expect(validWebhook.status).toBe(200);
      expect(harness.invalidatedEvents.length).toBe(1);

      // Duplicate webhook delivery of same signature is deduplicated
      const duplicateWebhook = await fetch(new URL("/api/v1/webhooks/solana", harness.server.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${harness.webhookSecret}`,
        },
        body: JSON.stringify(webhookPayload),
      });

      const dupBody = z.object({ invalidatedWallets: z.number() }).parse(await duplicateWebhook.json());

      expect(dupBody.invalidatedWallets).toBe(0);

      // Because User A's cache was invalidated by the webhook, next GET /portfolio refreshes from Helius DAS!
      await fetch(new URL("/api/v1/portfolio", harness.server.url), {
        headers: { Authorization: `Bearer ${userA.accessToken}` },
      });
      expect(harness.getCounters().dasCallCount).toBe(3);
    } finally {
      await harness.stopAll();
    }
  });

  test("serves Helius Parsed Events transaction history, pure-Bun .sol SNS domain resolution, and all 6 Market Discovery feeds", async () => {
    const harness = createPhase3Harness();

    try {
      const user = await registerTestWallet(harness.server.url);
      const authHeader = { Authorization: `Bearer ${user.accessToken}` };

      const txRes = await fetch(new URL("/api/v1/wallet/transactions?limit=10", harness.server.url), {
        headers: authHeader,
      });

      expect(txRes.status).toBe(200);

      const txBody = z
        .object({
          success: z.literal(true),
          count: z.number(),
          nextCursor: z.string().nullable(),
          data: z.array(z.object({ signature: z.string(), type: z.string() })),
        })
        .parse(await txRes.json());

      expect(txBody.count).toBe(1);
      expect(txBody.data[0]?.type).toBe("SWAP");
      expect(txBody.nextCursor).toBe("cursor_page_2");

      const resolvedRes = await fetch(
        new URL("/api/v1/wallet/resolve-domain?domain=VITALIK.SOL", harness.server.url),
        { headers: authHeader },
      );

      expect(resolvedRes.status).toBe(200);
      expect(z.object({ address: z.string() }).parse(await resolvedRes.json()).address).toBe(
        harness.vitalikOwnerBase58,
      );

      const missingDomainRes = await fetch(
        new URL("/api/v1/wallet/resolve-domain?domain=unregistered-nobody.sol", harness.server.url),
        { headers: authHeader },
      );

      expect(missingDomainRes.status).toBe(404);
      expect(z.object({ code: z.string() }).parse(await missingDomainRes.json()).code).toBe(
        "DOMAIN_NOT_FOUND",
      );

      const marketPaths = [
        "/api/v1/market/trending",
        "/api/v1/market/gainers",
        "/api/v1/market/volume",
        "/api/v1/market/stocks",
        "/api/v1/market/market-cap",
        "/api/v1/new-tokens",
      ];

      for (const path of marketPaths) {
        const res = await fetch(new URL(path, harness.server.url), { headers: authHeader });

        expect(res.status).toBe(200);

        const parsed = z
          .object({ data: z.array(z.object({ mint: z.string() })) })
          .parse(await res.json());

        expect(parsed.data.length).toBeGreaterThan(0);
        expect(parsed.data.some((item) => item.mint === SCAM_SUS_MINT)).toBe(false);
      }
    } finally {
      await harness.stopAll();
    }
  });

  test("converts portfolio, balance history, and market discovery across all 11 app currencies using one globally cached CoinGecko FX call", async () => {
    const harness = createPhase3Harness();

    try {
      const user = await registerTestWallet(harness.server.url);
      const authHeader = { Authorization: `Bearer ${user.accessToken}` };

      const ngnRes = await fetch(new URL("/api/v1/portfolio?currency=NGN", harness.server.url), {
        headers: authHeader,
      });

      expect(ngnRes.status).toBe(200);

      const ngnBody = z
        .object({
          data: z.object({
            currency: z.literal("NGN"),
            currencySymbol: z.literal("₦"),
            fxRate: z.literal(1600),
            totalBalance: z.number(),
            items: z.array(z.object({ symbol: z.string(), value: z.string(), numericValue: z.number() })),
          }),
        })
        .parse(await ngnRes.json());

      // USD total is 570 (2 SOL * 200 + 150 USDC + 10000 BONK * 0.002) -> 570 * 1600 = 912,000 NGN
      expect(ngnBody.data.totalBalance).toBeCloseTo(912_000, 1);
      expect(ngnBody.data.items[0]?.value.startsWith("₦")).toBe(true);

      const solCurrencyRes = await fetch(
        new URL("/api/v1/portfolio?currency=SOL", harness.server.url),
        { headers: authHeader },
      );

      expect(solCurrencyRes.status).toBe(200);

      const solBody = z
        .object({
          data: z.object({
            currency: z.literal("SOL"),
            currencySymbol: z.literal("◎"),
            fxRate: z.number(),
            totalBalance: z.number(),
          }),
        })
        .parse(await solCurrencyRes.json());

      // 570 USD / 200 USD per SOL = 2.85 SOL
      expect(solBody.data.totalBalance).toBeCloseTo(2.85, 2);

      // Update user's profile preference to EUR and verify Market Discovery + Balance History inherit it
      await harness.store.updateProfile({ walletId: user.wallet.id, currency: "EUR" });

      const marketEurRes = await fetch(new URL("/api/v1/market/trending", harness.server.url), {
        headers: authHeader,
      });

      expect(marketEurRes.status).toBe(200);

      const marketEurBody = z
        .object({
          currency: z.literal("EUR"),
          currencySymbol: z.literal("€"),
          fxRate: z.literal(0.92),
          data: z.array(z.object({ price: z.number() })),
        })
        .parse(await marketEurRes.json());

      expect(marketEurBody.data[0]?.price).toBeCloseTo(184, 1);

      const historyEurRes = await fetch(
        new URL("/api/v1/portfolio/balance-history", harness.server.url),
        { headers: authHeader },
      );

      expect(historyEurRes.status).toBe(200);

      const historyEurBody = z
        .object({
          currency: z.literal("EUR"),
          currencySymbol: z.literal("€"),
          solPrice: z.number(),
        })
        .parse(await historyEurRes.json());

      expect(historyEurBody.solPrice).toBeCloseTo(184, 1);

      // Only 1 global CoinGecko FX call was made across all 4 currency requests
      expect(harness.getCounters().cgFxCallCount).toBe(1);

      // Reject unsupported currency codes with 400 VALIDATION_ERROR
      const badCurrencyRes = await fetch(
        new URL("/api/v1/portfolio?currency=FAKECOIN", harness.server.url),
        { headers: authHeader },
      );

      expect(badCurrencyRes.status).toBe(400);
    } finally {
      await harness.stopAll();
    }
  });

  test("logs structured errors without leaking API keys when CoinGecko pricing upstreams fail", async () => {
    const harness = createPhase3Harness();

    try {
      const user = await registerTestWallet(harness.server.url);

      harness.setFailPriceUpstream(true);

      const res = await fetch(new URL("/api/v1/portfolio", harness.server.url), {
        headers: { Authorization: `Bearer ${user.accessToken}` },
      });

      expect(res.status).toBe(200);

      const joinedLogs = harness.logLines.join("\n");

      expect(joinedLogs).toContain("coingecko.core_price_http_error");
      expect(joinedLogs).toContain("coingecko.token_price_http_error");
      expect(joinedLogs).toContain("portfolio.shared_prices_upstream_degraded");
      expect(joinedLogs).not.toContain("CG-test-pro-key");
      expect(joinedLogs).not.toContain("test_helius_key");
    } finally {
      await harness.stopAll();
    }
  });

  test("searches Solana tokens by name, $ticker, and exact contract address with CoinGecko fallback and validation", async () => {
    const harness = createPhase3Harness();

    try {
      // Unauthenticated search is rejected (A01:2025)
      const unauthRes = await fetch(new URL("/api/v1/market/search?q=bonk", harness.server.url));

      expect(unauthRes.status).toBe(401);

      const user = await registerTestWallet(harness.server.url);
      const authHeader = { Authorization: `Bearer ${user.accessToken}` };

      // Empty or oversized queries fail validation (A05:2025)
      const emptyRes = await fetch(new URL("/api/v1/market/search?q=", harness.server.url), {
        headers: authHeader,
      });

      expect(emptyRes.status).toBe(400);

      const longRes = await fetch(
        new URL(`/api/v1/market/search?q=${"a".repeat(81)}`, harness.server.url),
        { headers: authHeader },
      );

      expect(longRes.status).toBe(400);

      const searchResponseSchema = z.object({
        success: z.literal(true),
        data: z.array(
          z.object({
            mint: z.string(),
            name: z.string(),
            symbol: z.string(),
            price: z.number(),
          }),
        ),
      });

      // Ticker search strips leading '$' and filters out isSus tokens
      const tickerRes = await fetch(
        new URL("/api/v1/market/search?q=$BONK&limit=10", harness.server.url),
        { headers: authHeader },
      );

      expect(tickerRes.status).toBe(200);

      const tickerBody = searchResponseSchema.parse(await tickerRes.json());

      expect(tickerBody.data.length).toBe(1);
      expect(tickerBody.data[0]?.mint).toBe(DEX_MEME_MINT);
      expect(tickerBody.data[0]?.symbol).toBe("BONK");

      // Exact contract address search still resolves the exact mint even if flagged
      const mintRes = await fetch(
        new URL(`/api/v1/market/search?q=${SCAM_SUS_MINT}&limit=10`, harness.server.url),
        { headers: authHeader },
      );

      expect(mintRes.status).toBe(200);

      const mintBody = searchResponseSchema.parse(await mintRes.json());

      expect(mintBody.data[0]?.mint).toBe(SCAM_SUS_MINT);

      // When Jupiter returns no matches, search falls back cleanly to CoinGecko Pro Onchain
      const fallbackNameRes = await fetch(
        new URL("/api/v1/market/search?q=otaku&limit=10", harness.server.url),
        { headers: authHeader },
      );

      expect(fallbackNameRes.status).toBe(200);

      const fallbackNameBody = searchResponseSchema.parse(await fallbackNameRes.json());

      expect(fallbackNameBody.data[0]?.symbol).toBe("OTAKU");

      const fallbackMintRes = await fetch(
        new URL(`/api/v1/market/search?q=${SOL_MINT}&limit=10`, harness.server.url),
        { headers: authHeader },
      );

      expect(fallbackMintRes.status).toBe(200);

      const fallbackMintBody = searchResponseSchema.parse(await fallbackMintRes.json());

      expect(fallbackMintBody.data[0]?.mint).toBe(SOL_MINT);
      expect(fallbackMintBody.data[0]?.name).toBe("Solana Onchain");
    } finally {
      await harness.stopAll();
    }
  });
});
