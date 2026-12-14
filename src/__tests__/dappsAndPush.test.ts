import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { AuthApplicationService } from "@/application/auth/authUseCases.ts";
import { DappDirectoryApplicationService } from "@/application/dapps/dappUseCases.ts";
import { CheckReadinessUseCase } from "@/application/health/checkReadiness.ts";
import { PushNotificationApplicationService } from "@/application/push/pushUseCases.ts";
import { ReferralApplicationService } from "@/application/referral/referralUseCases.ts";
import { parseEnvironment } from "@/config/environment.ts";
import { CURATED_SOLANA_DAPPS } from "@/domain/dapps/curatedSolanaDapps.ts";
import { StructuredJsonLogger } from "@/infrastructure/logging/structuredLogger.ts";
import {
  InMemoryAccessTokenRevocationStore,
  InMemoryChallengeNonceStore,
  InMemoryWalletAndReferralStore,
} from "@/infrastructure/memory/inMemoryAuthAndReferralRepositories.ts";
import {
  InMemoryDappVisitRepository,
  InMemoryPushTokenRepository,
} from "@/infrastructure/memory/inMemoryDappAndPushStores.ts";
import {
  InMemoryIdempotencyStore,
  InMemoryKeyValueCache,
  InMemoryRateLimiter,
  ManualClock,
} from "@/infrastructure/memory/inMemoryStores.ts";
import { HttpExpoPushDeliveryGateway } from "@/infrastructure/push/expoPushClient.ts";
import { encodeBase58 } from "@/security/base58.ts";
import { WebCryptoEd25519Verifier } from "@/security/ed25519Verifier.ts";
import { JwtAccessService } from "@/security/jwtService.ts";
import { CryptoTokenMaterialGenerator } from "@/security/tokenGenerator.ts";
import { createApiServer } from "@/transport/http/createApiServer.ts";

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

function createDappAndPushHarness() {
  const logLines: string[] = [];
  const expoBatches: { readonly to: string; readonly title: string; readonly body: string }[][] = [];
  let rejectSecondTokenAsUnregistered = false;

  const mockExpoServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      expect(request.headers.get("authorization")).toBe("Bearer expo_test_token_123");

      const body = z
        .array(z.object({ to: z.string(), title: z.string(), body: z.string() }))
        .parse(await request.json());

      expoBatches.push(body);

      const tickets = body.map((_item, idx) => {
        if (rejectSecondTokenAsUnregistered && idx === 1) {
          return {
            status: "error",
            message: "Device not registered",
            details: { error: "DeviceNotRegistered" },
          };
        }

        return { status: "ok", id: `ticket_${idx}` };
      });

      return Response.json({ data: tickets });
    },
  });

  const configResult = parseEnvironment({
    APP_ENV: "test",
    PORT: "0",
    HOST: "127.0.0.1",
    PUBLIC_BASE_URL: "http://127.0.0.1:3000",
    JWT_ACCESS_SECRET: "dapps_push_jwt_secret_minimum_32_characters_long",
    RPC_TOKEN_SECRET: "dapps_push_rpc_secret_minimum_32_characters_long",
    SOLANA_WEBHOOK_SECRET: "dapps_push_sol_secret_minimum_32_characters_long",
    EXPO_PUSH_API_URL: mockExpoServer.url.href,
    EXPO_ACCESS_TOKEN: "expo_test_token_123",
  });

  if (!configResult.ok) {
    throw configResult.error;
  }

  const config = configResult.value;
  const clock = new ManualClock();
  const cache = new InMemoryKeyValueCache(clock);
  const store = new InMemoryWalletAndReferralStore();
  const revocationStore = new InMemoryAccessTokenRevocationStore(clock);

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

  const dappService = new DappDirectoryApplicationService({
    visitRepository: new InMemoryDappVisitRepository(),
    cache,
    logger,
  });

  const pushTokenRepo = new InMemoryPushTokenRepository();
  const pushGateway = new HttpExpoPushDeliveryGateway(config.expoPush, logger);

  const pushService = new PushNotificationApplicationService({
    tokenRepository: pushTokenRepo,
    profileRepository: store,
    deliveryGateway: pushGateway,
    clock,
    logger,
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
      dappService,
      pushService,
    },
  });

  return {
    server,
    store,
    pushService,
    pushTokenRepo,
    expoBatches,
    logLines,
    setRejectSecondToken(flag: boolean) {
      rejectSecondTokenAsUnregistered = flag;
    },
    async stopAll() {
      await server.stop();
      await mockExpoServer.stop();
    },
  };
}

describe("Curated Solana dApp Directory & Expo Push Notifications", () => {
  test("serves curated 46-dApp explore feed, search, categories, and visit-ranked ordering while rejecting untrusted visit URLs", async () => {
    const harness = createDappAndPushHarness();

    try {
      expect(CURATED_SOLANA_DAPPS.length).toBe(46);

      for (const item of CURATED_SOLANA_DAPPS) {
        expect(item.url.includes("utm_source=otaku")).toBe(true);
        expect(item.url.includes("utm_source=phantom")).toBe(false);
      }

      const exploreRes = await fetch(new URL("/api/v1/dapps/explore", harness.server.url));

      expect(exploreRes.status).toBe(200);

      const exploreBody = z
        .object({
          success: z.literal(true),
          country: z.literal("GLOBAL"),
          sections: z.array(
            z.object({
              type: z.enum(["preferred", "global"]),
              label: z.string(),
              dapps: z.array(z.object({ id: z.string(), name: z.string(), icon: z.string(), rank: z.number() })),
            }),
          ),
        })
        .parse(await exploreRes.json());

      expect(exploreBody.sections.length).toBe(2);
      expect(exploreBody.sections[0]?.dapps.length).toBe(10);
      expect(exploreBody.sections[0]?.dapps[0]?.id).toBe("jupiter");

      const searchRes = await fetch(new URL("/api/v1/dapps/list?q=jito", harness.server.url));

      expect(searchRes.status).toBe(200);

      const searchBody = z
        .object({
          total: z.number(),
          data: z.array(z.object({ slug: z.string(), category: z.string() })),
        })
        .parse(await searchRes.json());

      expect(searchBody.total).toBe(1);
      expect(searchBody.data[0]?.slug).toBe("jito");

      const categoriesRes = await fetch(new URL("/api/v1/dapps/categories", harness.server.url));

      expect(categoriesRes.status).toBe(200);

      const categoriesBody = z
        .object({ data: z.array(z.object({ id: z.string(), name: z.string(), count: z.number() })) })
        .parse(await categoriesRes.json());

      expect(categoriesBody.data.some((cat) => cat.name === "DeFi")).toBe(true);
      expect(categoriesBody.data.some((cat) => cat.name === "Staking")).toBe(true);

      // Record 2 visits for Jito (one by slug, one by https URL) -> Jito rises to rank #1
      const visit1 = await fetch(new URL("/api/v1/dapps/visit", harness.server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dapp_id: "jito" }),
      });

      expect(visit1.status).toBe(200);

      const visit2 = await fetch(new URL("/api/v1/dapps/visit", harness.server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://jito.network/staking" }),
      });

      expect(visit2.status).toBe(200);

      const rerankedRes = await fetch(new URL("/api/v1/dapps/explore", harness.server.url));

      const reranked = z
        .object({ sections: z.array(z.object({ dapps: z.array(z.object({ id: z.string(), visits: z.number() })) })) })
        .parse(await rerankedRes.json());

      expect(reranked.sections[0]?.dapps[0]?.id).toBe("jito");
      expect(reranked.sections[0]?.dapps[0]?.visits).toBe(2);

      // Reject unlisted / non-HTTPS URLs (OWASP A05)
      const evilVisit = await fetch(new URL("/api/v1/dapps/visit", harness.server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "javascript:alert(1)" }),
      });

      expect(evilVisit.status).toBe(400);
    } finally {
      await harness.stopAll();
    }
  });

  test("registers/unregisters Expo push tokens securely, delivers via Expo Push API, honors transactionAlerts, and prunes DeviceNotRegistered tokens", async () => {
    const harness = createDappAndPushHarness();

    try {
      // Deny unauthenticated registration (OWASP A01)
      const unauth = await fetch(new URL("/api/v1/push/register", harness.server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pushToken: "ExponentPushToken[secret_device_01]", platform: "expo" }),
      });

      expect(unauth.status).toBe(401);

      const user = await registerWallet(harness.server.url);

      const authHeader = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${user.accessToken}`,
      };

      const token1 = "ExponentPushToken[valid_device_token_1111]";
      const token2 = "ExponentPushToken[stale_device_token_2222]";

      const reg1 = await fetch(new URL("/api/v1/push/register", harness.server.url), {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({ pushToken: token1, platform: "android" }),
      });

      expect(reg1.status).toBe(200);

      const reg1Body = z
        .object({
          success: z.literal(true),
          token_id: z.string(),
          created_at: z.string(),
          updated_at: z.string(),
        })
        .parse(await reg1.json());

      expect(reg1Body.token_id.length).toBeGreaterThan(8);

      const reg2 = await fetch(new URL("/api/v1/push/register", harness.server.url), {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({ pushToken: token2, platform: "ios" }),
      });

      expect(reg2.status).toBe(200);

      // Deliver push job when token2 returns DeviceNotRegistered -> token2 automatically pruned!
      harness.setRejectSecondToken(true);

      const deliver1 = await harness.pushService.deliverNotificationJob({
        walletId: user.wallet.id,
        title: "Wallet Activity",
        body: "Received 1 SOL",
        eventType: "wallet.transaction.confirmed",
        signature: "5TxPushSig1111",
      });

      expect(deliver1.ok).toBe(true);

      if (deliver1.ok) {
        expect(deliver1.value.deliveredCount).toBe(1);
        expect(deliver1.value.prunedTokens).toBe(1);
      }

      const remainingTokens = await harness.pushTokenRepo.listTokensForWallet(user.wallet.id);

      expect(remainingTokens.length).toBe(1);
      expect(remainingTokens[0]?.pushToken).toBe(token1);

      // Disable transactionAlerts in profile -> delivery skips cleanly
      await harness.store.updateProfile({ walletId: user.wallet.id, transactionAlerts: false });

      const deliverSkipped = await harness.pushService.deliverNotificationJob({
        walletId: user.wallet.id,
        title: "Wallet Activity",
        body: "Should be skipped",
        eventType: "wallet.transaction.confirmed",
      });

      expect(deliverSkipped.ok).toBe(true);

      if (deliverSkipped.ok) {
        expect(deliverSkipped.value.deliveredCount).toBe(0);
      }

      // Unregister remaining token
      const unregRes = await fetch(new URL("/api/v1/push/unregister", harness.server.url), {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({ pushToken: token1 }),
      });

      expect(unregRes.status).toBe(200);
      expect((await harness.pushTokenRepo.listTokensForWallet(user.wallet.id)).length).toBe(0);

      // Verify raw push tokens & Expo access token never appear in structured logs (OWASP A09)
      const allLogs = harness.logLines.join("\n");

      expect(allLogs).not.toContain(token1);
      expect(allLogs).not.toContain(token2);
      expect(allLogs).not.toContain("expo_test_token_123");
    } finally {
      await harness.stopAll();
    }
  });
});
