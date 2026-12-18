import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { AuthApplicationService } from "@/application/auth/authUseCases.ts";
import { CheckReadinessUseCase } from "@/application/health/checkReadiness.ts";
import { ProfileApplicationService } from "@/application/profile/profileUseCases.ts";
import { ReferralApplicationService } from "@/application/referral/referralUseCases.ts";
import { SolanaRpcProxyService } from "@/application/rpc/rpcProxyService.ts";
import { parseEnvironment } from "@/config/environment.ts";
import type {
  PhoenixUpstreamSubscription,
  UpstreamMarketStreamRelay,
} from "@/domain/realtime/ports.ts";
import {
  DEFAULT_USER_AVATARS,
  normalizeAvatarUrl,
} from "@/domain/profile/defaultAvatars.ts";
import type { JsonRpcUpstreamResponse, SolanaRpcUpstream } from "@/domain/rpc/ports.ts";
import {
  redactSensitiveText,
  StructuredJsonLogger,
} from "@/infrastructure/logging/structuredLogger.ts";
import {
  InMemoryAccessTokenRevocationStore,
  InMemoryChallengeNonceStore,
  InMemoryWalletAndReferralStore,
} from "@/infrastructure/memory/inMemoryAuthAndReferralRepositories.ts";
import { InMemoryAvatarObjectStorage } from "@/infrastructure/memory/inMemoryProfileAndAvatarStores.ts";
import {
  InMemoryIdempotencyStore,
  InMemoryKeyValueCache,
  InMemoryRateLimiter,
  ManualClock,
} from "@/infrastructure/memory/inMemoryStores.ts";
import { HttpSolanaRpcUpstream } from "@/infrastructure/solana/httpSolanaRpcUpstream.ts";
import {
  resolveIncomingTopics,
  type RefCountedSubscription,
} from "@/infrastructure/phoenix/phoenixWsRelay.ts";
import { CloudflareR2AvatarStorage } from "@/infrastructure/storage/r2AvatarStorage.ts";
import { encodeBase58 } from "@/security/base58.ts";
import { WebCryptoEd25519Verifier } from "@/security/ed25519Verifier.ts";
import { JwtAccessService } from "@/security/jwtService.ts";
import { ScopedRpcTokenService } from "@/security/rpcTokenService.ts";
import { CryptoTokenMaterialGenerator } from "@/security/tokenGenerator.ts";
import { AppError } from "@/shared/errors.ts";
import { ok, type Result } from "@/shared/result.ts";
import { createApiServer } from "@/transport/http/createApiServer.ts";
import { RealtimeStreamHub } from "@/transport/ws/realtimeHub.ts";

const authEnvelopeSchema = z.object({
  success: z.literal(true),
  accessToken: z.string(),
  wallet: z.object({ id: z.string(), publicKey: z.string(), username: z.string() }),
});

const challengeSchema = z.object({
  success: z.literal(true),
  challenge: z.object({ nonce: z.string(), message: z.string() }),
});

const profileEnvelopeSchema = z.object({
  success: z.literal(true),
  data: z.object({
    walletId: z.string(),
    publicKey: z.string(),
    username: z.string(),
    displayName: z.string().nullable(),
    avatarUrl: z.string().nullable(),
    language: z.string(),
    currency: z.string(),
    transactionAlerts: z.boolean(),
  }),
});

const presignEnvelopeSchema = z.object({
  success: z.literal(true),
  data: z.object({
    uploadUrl: z.string(),
    objectKey: z.string(),
    publicUrl: z.string(),
    expiresInSeconds: z.number(),
  }),
});

const rpcUrlEnvelopeSchema = z.object({
  success: z.literal(true),
  rpcUrl: z.string(),
  token: z.string(),
  expiresIn: z.number(),
});

class FakeSolanaRpcUpstream implements SolanaRpcUpstream {
  readonly forwardedBodies: string[] = [];

  async forwardJsonRpc(serializedBody: string): Promise<Result<JsonRpcUpstreamResponse, AppError>> {
    this.forwardedBodies.push(serializedBody);

    const parsed = z.object({ id: z.union([z.string(), z.number(), z.null()]), method: z.string() }).parse(
      JSON.parse(serializedBody),
    );

    if (parsed.method === "getLatestBlockhash") {
      return ok({
        statusCode: 200,
        rawBody: JSON.stringify({
          jsonrpc: "2.0",
          id: parsed.id,
          result: { value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 999 } },
        }),
      });
    }

    return ok({
      statusCode: 200,
      rawBody: JSON.stringify({
        jsonrpc: "2.0",
        id: parsed.id,
        result: { method: parsed.method },
      }),
    });
  }
}

class FakePhoenixRelay implements UpstreamMarketStreamRelay {
  readonly retained: PhoenixUpstreamSubscription[] = [];
  readonly released: string[] = [];

  retainSubscription(subscription: PhoenixUpstreamSubscription): void {
    this.retained.push(subscription);
  }

  releaseSubscription(topic: string): void {
    this.released.push(topic);
  }

  close(): void {}
}

async function createSignedWallet() {
  const keyPair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);

  if (!("publicKey" in keyPair)) {
    throw new Error("Expected Ed25519 key pair");
  }

  const publicKey = encodeBase58(new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey)));

  return {
    publicKey,
    async sign(message: string): Promise<string> {
      const bytes = new Uint8Array(
        await crypto.subtle.sign({ name: "Ed25519" }, keyPair.privateKey, new TextEncoder().encode(message)),
      );

      return encodeBase58(bytes);
    },
  };
}

async function registerWallet(baseUrl: URL) {
  const wallet = await createSignedWallet();

  const challengeRes = await fetch(new URL("/api/v1/auth/challenge", baseUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ publicKey: wallet.publicKey }),
  });

  const challenge = challengeSchema.parse(await challengeRes.json()).challenge;
  const signature = await wallet.sign(challenge.message);

  const registerRes = await fetch(new URL("/api/v1/wallet/register", baseUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ publicKey: wallet.publicKey, signature, nonce: challenge.nonce }),
  });

  return authEnvelopeSchema.parse(await registerRes.json());
}

function createHarness() {
  const configResult = parseEnvironment({
    APP_ENV: "test",
    PORT: "0",
    HOST: "127.0.0.1",
    PUBLIC_BASE_URL: "http://127.0.0.1:3000",
    CORS_ALLOWED_ORIGINS: "https://app.otakufinance.trade",
    JWT_ACCESS_SECRET: "phase2_jwt_secret_minimum_32_characters_long_key",
    RPC_TOKEN_SECRET: "phase2_rpc_secret_minimum_32_characters_long_key",
    SOLANA_WEBHOOK_SECRET: "phase2_sol_secret_minimum_32_characters_long_key",
  });

  if (!configResult.ok) {
    throw configResult.error;
  }

  const config = configResult.value;
  const clock = new ManualClock();
  const store = new InMemoryWalletAndReferralStore();
  const avatarStorage = new InMemoryAvatarObjectStorage();
  const rpcUpstream = new FakeSolanaRpcUpstream();
  const phoenixRelay = new FakePhoenixRelay();
  const logger = new StructuredJsonLogger(() => {});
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

  const referralService = new ReferralApplicationService({
    referralRepository: store,
    cache: new InMemoryKeyValueCache(clock),
  });

  const profileService = new ProfileApplicationService({
    profileRepository: store,
    avatarStorage,
  });

  const rpcTokenService = new ScopedRpcTokenService(
    { secret: config.rpcTokenSecret, ttlSeconds: 300 },
    clock,
  );

  const rpcProxyService = new SolanaRpcProxyService({
    publicBaseUrl: config.publicBaseUrl,
    upstream: rpcUpstream,
    tokenService: rpcTokenService,
    clock,
  });

  const realtimeHub = new RealtimeStreamHub({
    accessTokenService,
    revocationStore,
    clock,
    logger,
    phoenixRelay,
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
      profileService,
      rpcProxyService,
      rpcTokenService,
      realtimeHub,
    },
  });

  return { server, clock, avatarStorage, rpcUpstream, phoenixRelay, realtimeHub };
}

describe("User Profile, Cloudflare R2 S3 Avatar Upload, Secured RPC Proxy & Realtime WebSockets", () => {
  test("updates user profile, enforces username uniqueness, and serves gamification stats/rank/leaderboard", async () => {
    const { server } = createHarness();

    try {
      const userA = await registerWallet(server.url);
      const userB = await registerWallet(server.url);

      const patchRes = await fetch(new URL("/api/v1/user/profile", server.url), {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${userA.accessToken}`,
          "Idempotency-Key": "idem_profile_update_01",
        },
        body: JSON.stringify({
          username: "satoshi_sol",
          displayName: "Satoshi",
          language: "ko",
          currency: "EUR",
          transactionAlerts: false,
        }),
      });

      expect(patchRes.status).toBe(200);
      const updated = profileEnvelopeSchema.parse(await patchRes.json());

      expect(updated.data.username).toBe("satoshi_sol");
      expect(updated.data.language).toBe("ko");
      expect(updated.data.currency).toBe("EUR");
      expect(updated.data.transactionAlerts).toBe(false);
      expect(updated.data.avatarUrl ?? "").toMatch(
        /^https:\/\/mobile-app\.otakufinance\.trade\/avatars\/default\/p[1-6]\.png$/u,
      );
      expect(
        normalizeAvatarUrl(
          "https://mksgmowfilwndzebojup.supabase.co/storage/v1/object/public/profile/p3.png",
          userA.wallet.publicKey,
        ),
      ).toBe(DEFAULT_USER_AVATARS[2] ?? "");
      expect(
        normalizeAvatarUrl("javascript:alert(1)", userA.wallet.publicKey),
      ).toStartWith("https://mobile-app.otakufinance.trade/avatars/default/");

      const checkSelf = await fetch(
        new URL("/api/v1/user/username/check?username=satoshi_sol", server.url),
        { headers: { Authorization: `Bearer ${userA.accessToken}` } },
      );

      const selfBody = z.object({ available: z.boolean() }).parse(await checkSelf.json());

      expect(selfBody.available).toBe(true);

      const checkOther = await fetch(
        new URL("/api/v1/user/username/check?username=SATOSHI_SOL", server.url),
        { headers: { Authorization: `Bearer ${userB.accessToken}` } },
      );

      const otherBody = z.object({ available: z.boolean() }).parse(await checkOther.json());

      expect(otherBody.available).toBe(false);

      const checkTaken = await fetch(
        new URL("/api/v1/user/username/check?username=SATOSHI_SOL", server.url),
      );

      const takenBody = z.object({ available: z.boolean() }).parse(await checkTaken.json());

      expect(takenBody.available).toBe(false);

      const duplicateRes = await fetch(new URL("/api/v1/user/profile", server.url), {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${userB.accessToken}`,
        },
        body: JSON.stringify({ username: "satoshi_sol" }),
      });

      expect(duplicateRes.status).toBe(409);

      const statsRes = await fetch(new URL("/api/v1/gamification/stats", server.url), {
        headers: { Authorization: `Bearer ${userA.accessToken}` },
      });

      expect(statsRes.status).toBe(200);

      const rankRes = await fetch(new URL("/api/v1/gamification/rank", server.url), {
        headers: { Authorization: `Bearer ${userA.accessToken}` },
      });

      expect(rankRes.status).toBe(200);

      const leaderboardRes = await fetch(new URL("/api/v1/gamification/leaderboard?limit=10", server.url));

      expect(leaderboardRes.status).toBe(200);
    } finally {
      await server.stop(true);
    }
  });

  test("presigns and confirms Cloudflare R2 avatars, cleans up old avatars, and blocks cross-wallet IDOR (OWASP A01)", async () => {
    const { server, avatarStorage } = createHarness();

    try {
      const userA = await registerWallet(server.url);
      const userB = await registerWallet(server.url);

      const presign1Res = await fetch(new URL("/api/v1/user/avatar/presign", server.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${userA.accessToken}`,
        },
        body: JSON.stringify({ contentType: "image/webp", contentLengthBytes: 120_000 }),
      });

      expect(presign1Res.status).toBe(200);
      const presign1 = presignEnvelopeSchema.parse(await presign1Res.json());

      expect(presign1.data.objectKey.startsWith(`avatars/${userA.wallet.id}/`)).toBe(true);
      avatarStorage.putSimulatedObject(presign1.data.objectKey, 120_000);

      const idorAttempt = await fetch(new URL("/api/v1/user/avatar/confirm", server.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${userB.accessToken}`,
        },
        body: JSON.stringify({ objectKey: presign1.data.objectKey }),
      });

      expect(idorAttempt.status).toBe(403);

      const confirm1Res = await fetch(new URL("/api/v1/user/avatar/confirm", server.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${userA.accessToken}`,
          "Idempotency-Key": "idem_avatar_confirm_01",
        },
        body: JSON.stringify({ objectKey: presign1.data.objectKey }),
      });

      expect(confirm1Res.status).toBe(200);
      const profileAfter1 = profileEnvelopeSchema.parse(await confirm1Res.json());

      expect(profileAfter1.data.avatarUrl).toBe(presign1.data.publicUrl);

      const presign2 = presignEnvelopeSchema.parse(
        await (
          await fetch(new URL("/api/v1/user/avatar/presign", server.url), {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${userA.accessToken}`,
            },
            body: JSON.stringify({ contentType: "image/png", contentLengthBytes: 64_000 }),
          })
        ).json(),
      );

      avatarStorage.putSimulatedObject(presign2.data.objectKey, 64_000);

      const confirm2Res = await fetch(new URL("/api/v1/user/avatar/confirm", server.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${userA.accessToken}`,
        },
        body: JSON.stringify({ objectKey: presign2.data.objectKey }),
      });

      expect(confirm2Res.status).toBe(200);
      expect(avatarStorage.hasObject(presign1.data.objectKey)).toBe(false);
    } finally {
      await server.stop(true);
    }
  });

  test("CloudflareR2AvatarStorage presigns native Bun.S3Client PUT URLs for user-avatar bucket", () => {
    const r2 = new CloudflareR2AvatarStorage({
      endpoint: "https://example-account.r2.cloudflarestorage.com",
      region: "auto",
      bucket: "user-avatar",
      accessKeyId: "test_access_key_id_1234567890",
      secretAccessKey: "test_secret_access_key_1234567890abcdef",
      publicCdnUrl: "https://avatars.otakufinance.trade",
    });

    const objectKey = "avatars/01955555-5555-7555-8555-555555555555/01955555-5555-7555-8555-555555555556.webp";

    const uploadUrl = r2.presignUploadUrl({
      objectKey,
      contentType: "image/webp",
      expiresInSeconds: 120,
    });

    expect(uploadUrl.includes("X-Amz-Signature=")).toBe(true);
    expect(uploadUrl.includes("user-avatar")).toBe(true);
    expect(r2.buildPublicUrl(objectKey)).toBe(`https://avatars.otakufinance.trade/${objectKey}`);
    expect(
      r2.extractOwnedObjectKey(
        `https://avatars.otakufinance.trade/${objectKey}`,
        "01955555-5555-7555-8555-555555555555",
      ),
    ).toEqual({ present: true, value: objectKey });
  });

  test("issues scoped RPC token URL, blocks disallowed methods, enforces SIMD-0385 v1, and coalesces blockhash", async () => {
    const { server, clock, rpcUpstream } = createHarness();

    try {
      const user = await registerWallet(server.url);

      const urlRes = await fetch(new URL("/api/v1/wallet/rpc-url", server.url), {
        headers: { Authorization: `Bearer ${user.accessToken}` },
      });

      expect(urlRes.status).toBe(200);
      const issued = rpcUrlEnvelopeSchema.parse(await urlRes.json());

      expect(issued.rpcUrl.includes("/api/v1/rpc?token=")).toBe(true);
      expect(issued.rpcUrl.includes("helius")).toBe(false);

      const blockedMethodRes = await fetch(new URL(`/api/v1/rpc?token=${encodeURIComponent(issued.token)}`, server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getProgramAccounts", params: [] }),
      });

      expect(blockedMethodRes.status).toBe(403);

      const txRes = await fetch(new URL("/api/v1/rpc", server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-RPC-Token": issued.token },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "getTransaction", params: ["5sigExample"] }),
      });

      expect(txRes.status).toBe(200);
      expect(rpcUpstream.forwardedBodies[0]?.includes('"maxSupportedTransactionVersion":1')).toBe(true);

      const bh1 = await fetch(new URL("/api/v1/rpc", server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-RPC-Token": issued.token },
        body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "getLatestBlockhash" }),
      });

      const bh2 = await fetch(new URL("/api/v1/rpc", server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-RPC-Token": issued.token },
        body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "getLatestBlockhash" }),
      });

      expect(bh1.status).toBe(200);
      expect(bh2.status).toBe(200);
      expect(z.object({ id: z.number() }).parse(await bh2.json()).id).toBe(11);
      expect(rpcUpstream.forwardedBodies.length).toBe(2);

      clock.advanceByMs(500);
      await fetch(new URL("/api/v1/rpc", server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-RPC-Token": issued.token },
        body: JSON.stringify({ jsonrpc: "2.0", id: 12, method: "getLatestBlockhash" }),
      });
      expect(rpcUpstream.forwardedBodies.length).toBe(3);
    } finally {
      await server.stop(true);
    }
  });

  test("HttpSolanaRpcUpstream fails over to fallback RPC on primary 503 and logger redacts api-key query params", async () => {
    const primaryServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        return new Response("upstream down", { status: 503 });
      },
    });

    const fallbackServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        return Response.json({ jsonrpc: "2.0", id: 1, result: 42 });
      },
    });

    try {
      const upstream = new HttpSolanaRpcUpstream(
        {
          cluster: "mainnet-beta",
          primaryUrl: `${primaryServer.url.href}?api-key=secret-helius-key`,
          fallbackUrl: fallbackServer.url.href,
        },
        new StructuredJsonLogger(() => {}),
      );

      const result = await upstream.forwardJsonRpc(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot" }));

      expect(result.ok).toBe(true);
      expect(redactSensitiveText("https://mainnet.helius-rpc.com/?api-key=secret-123&token=abc")).toBe(
        "https://mainnet.helius-rpc.com/?api-key=[REDACTED]&token=[REDACTED]",
      );
    } finally {
      await primaryServer.stop(true);
      await fallbackServer.stop(true);
    }
  });

  test("authenticates WebSockets via otaku.<jwt>, blocks disallowed Origin (CSWSH), replays events, and enforces traderState ownership", async () => {
    const { server, phoenixRelay, realtimeHub } = createHarness();

    try {
      const user = await registerWallet(server.url);
      const wsBase = server.url.href.replace(/^http/u, "ws");

      const unauthRes = await fetch(new URL("/api/v1/realtime/wallet", server.url));

      expect(unauthRes.status).toBe(401);

      const cswshRes = await fetch(new URL("/api/v1/realtime/wallet", server.url), {
        headers: {
          Origin: "https://evil.attacker.example",
          Authorization: `Bearer ${user.accessToken}`,
        },
      });

      expect(cswshRes.status).toBe(403);

      realtimeHub.publishPortfolioInvalidation(user.wallet.id, "sig_1", "swap.executed");
      realtimeHub.publishPortfolioInvalidation(user.wallet.id, "sig_2", "swap.executed");

      const receivedMessages: string[] = [];

      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${wsBase}api/v1/realtime/wallet?lastEventId=unknown_prev`, [
          `otaku.${user.accessToken}`,
        ]);

        const timeout = setTimeout(() => {
          ws.close();
          reject(new Error("Timed out waiting for WebSocket frames"));
        }, 4_000);

        ws.addEventListener("open", () => {
          ws.send("ping");
          ws.send(JSON.stringify({ type: "subscribe", channel: "l2Book", symbol: "SOL-USD" }));
          ws.send(JSON.stringify({ type: "subscribe", channel: "traderState" }));
        });

        ws.addEventListener("message", (event) => {
          const text = String(event.data);

          receivedMessages.push(text);

          if (text.includes('"channel":"traderState"')) {
            realtimeHub.publishMarketChannelUpdate("phoenix:l2Book:SOL", {
              channel: "l2Book",
              coin: "SOL",
              mid: "190.25",
            });
          }

          if (text.includes('"mid":"190.25"')) {
            clearTimeout(timeout);
            ws.close();
            resolve();
          }
        });
      });

      expect(receivedMessages.includes("pong")).toBe(true);
      expect(receivedMessages.some((msg) => msg.includes("sig_1"))).toBe(true);
      expect(receivedMessages.some((msg) => msg.includes("sig_2"))).toBe(true);
      expect(phoenixRelay.retained.some((sub) => sub.topic === "phoenix:l2Book:SOL")).toBe(true);
      expect(
        phoenixRelay.retained.some(
          (sub) =>
            sub.channel === "traderState" && sub.payload["authority"] === user.wallet.publicKey,
        ),
      ).toBe(true);
    } finally {
      await server.stop(true);
    }
  });

  test("routes Phoenix live candle/l2Book/fills/allMids/marketStatsV2 frames accurately and isolates traderState by authority (OWASP A01)", () => {
    const active = new Map<string, RefCountedSubscription>([
      [
        "phoenix:candles:SOL:1m",
        {
          refCount: 1,
          subscription: {
            channel: "candles",
            topic: "phoenix:candles:SOL:1m",
            payload: { channel: "candles", symbol: "SOL", timeframe: "1m" },
          },
        },
      ],
      [
        "phoenix:candles:SOL:15m",
        {
          refCount: 1,
          subscription: {
            channel: "candles",
            topic: "phoenix:candles:SOL:15m",
            payload: { channel: "candles", symbol: "SOL", timeframe: "15m" },
          },
        },
      ],
      [
        "phoenix:l2Book:SOL",
        {
          refCount: 1,
          subscription: {
            channel: "l2Book",
            topic: "phoenix:l2Book:SOL",
            payload: { channel: "l2Book", coin: "SOL", bypassExecutionBand: true },
          },
        },
      ],
      [
        "phoenix:fills:SOL",
        {
          refCount: 1,
          subscription: {
            channel: "fills",
            topic: "phoenix:fills:SOL",
            payload: { channel: "fills", marketSymbol: "SOL" },
          },
        },
      ],
      [
        "phoenix:allMids",
        {
          refCount: 1,
          subscription: {
            channel: "allMids",
            topic: "phoenix:allMids",
            payload: { channel: "allMids" },
          },
        },
      ],
      [
        "phoenix:traderState:WalletA111111111111111111111111111111111",
        {
          refCount: 1,
          subscription: {
            channel: "traderState",
            topic: "phoenix:traderState:WalletA111111111111111111111111111111111",
            payload: {
              channel: "traderState",
              authority: "WalletA111111111111111111111111111111111",
              traderPdaIndex: 0,
            },
          },
        },
      ],
      [
        "phoenix:traderState:WalletB222222222222222222222222222222222",
        {
          refCount: 1,
          subscription: {
            channel: "traderState",
            topic: "phoenix:traderState:WalletB222222222222222222222222222222222",
            payload: {
              channel: "traderState",
              authority: "WalletB222222222222222222222222222222222",
              traderPdaIndex: 0,
            },
          },
        },
      ],
    ]);

    // Phoenix emits singular "candle" for "candles" subscriptions and must isolate by timeframe.
    expect(
      resolveIncomingTopics(
        { channel: "candle", symbol: "SOL", timeframe: "1m", candle: { close: 55.2 } },
        active,
      ),
    ).toEqual(["phoenix:candles:SOL:1m"]);

    expect(
      resolveIncomingTopics(
        { channel: "candle", symbol: "SOL", timeframe: "15m", candle: { close: 55.2 } },
        active,
      ),
    ).toEqual(["phoenix:candles:SOL:15m"]);

    // Live fills frame uses `symbol` at top level and must match normalized marketSymbol.
    expect(
      resolveIncomingTopics(
        { channel: "fills", symbol: "SOL", fills: [{ price: "55.21", baseQty: "2.5" }] },
        active,
      ),
    ).toEqual(["phoenix:fills:SOL"]);

    expect(
      resolveIncomingTopics({ channel: "fills", symbol: "BTC", fills: [] }, active),
    ).toEqual([]);

    // allMids routes to global topic.
    expect(
      resolveIncomingTopics({ channel: "allMids", mids: { SOL: 55.2 } }, active),
    ).toEqual(["phoenix:allMids"]);

    // OWASP A01: traderState strictly routes ONLY to matching authority, never another wallet.
    expect(
      resolveIncomingTopics(
        {
          channel: "traderState",
          authority: "WalletA111111111111111111111111111111111",
          subaccounts: [],
        },
        active,
      ),
    ).toEqual(["phoenix:traderState:WalletA111111111111111111111111111111111"]);

    // Missing authority must drop frame (fail closed).
    expect(
      resolveIncomingTopics({ channel: "traderState", subaccounts: [] }, active),
    ).toEqual([]);
  });

  test("normalizes SOL-PERP symbols for fills/candles and hydrates recent fills on subscribe", async () => {
    const { server, phoenixRelay, realtimeHub } = createHarness();

    try {
      const user = await registerWallet(server.url);
      const wsBase = server.url.href.replace(/^http/u, "ws");

      realtimeHub.publishMarketChannelUpdate("phoenix:fills:SOL", {
        channel: "fills",
        symbol: "SOL",
        fills: [
          {
            marketSymbol: "SOL",
            baseQty: "1.5",
            quoteQty: "-82.8",
            price: "55.20",
            timestamp: "2026-12-18T10:43:42Z",
            transactionSignature: "sigFillHydrate1",
          },
        ],
      });

      const received: string[] = [];

      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${wsBase}api/v1/realtime/wallet`, [`otaku.${user.accessToken}`]);

        const timeout = setTimeout(() => {
          ws.close();
          reject(new Error("Timed out waiting for fills hydration frame"));
        }, 4_000);

        ws.addEventListener("open", () => {
          ws.send(JSON.stringify({ type: "subscribe", channel: "fills", symbol: "SOL-PERP" }));
          ws.send(
            JSON.stringify({
              type: "subscribe",
              channel: "candles",
              symbol: "SOL-PERP",
              timeframe: "1m",
            }),
          );
        });

        ws.addEventListener("message", (event) => {
          const text = String(event.data);

          received.push(text);

          if (text.includes("sigFillHydrate1")) {
            clearTimeout(timeout);
            ws.close();
            resolve();
          }
        });
      });

      expect(received.some((msg) => msg.includes("sigFillHydrate1"))).toBe(true);
      expect(
        phoenixRelay.retained.some(
          (sub) => sub.topic === "phoenix:fills:SOL" && sub.payload["marketSymbol"] === "SOL",
        ),
      ).toBe(true);
      expect(
        phoenixRelay.retained.some(
          (sub) =>
            sub.topic === "phoenix:candles:SOL:1m" &&
            sub.payload["symbol"] === "SOL" &&
            sub.payload["timeframe"] === "1m",
        ),
      ).toBe(true);
    } finally {
      await server.stop(true);
    }
  });
});
