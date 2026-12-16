import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { AuthApplicationService } from "@/application/auth/authUseCases.ts";
import { CheckReadinessUseCase } from "@/application/health/checkReadiness.ts";
import { ReferralApplicationService } from "@/application/referral/referralUseCases.ts";
import { parseEnvironment } from "@/config/environment.ts";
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
import { encodeBase58 } from "@/security/base58.ts";
import { WebCryptoEd25519Verifier } from "@/security/ed25519Verifier.ts";
import { JwtAccessService } from "@/security/jwtService.ts";
import { CryptoTokenMaterialGenerator } from "@/security/tokenGenerator.ts";
import { createApiServer } from "@/transport/http/createApiServer.ts";

const challengeEnvelopeSchema = z.object({
  success: z.literal(true),
  challenge: z.object({
    nonce: z.string(),
    timestamp: z.number(),
    expiresAt: z.string(),
    message: z.string(),
  }),
});

const siwsChallengeEnvelopeSchema = z.object({
  success: z.literal(true),
  siwsPayload: z.object({
    domain: z.string(),
    statement: z.string(),
    uri: z.string(),
    version: z.literal("1"),
    chainId: z.string(),
    nonce: z.string(),
    issuedAt: z.string(),
    expirationTime: z.string(),
  }),
});

const authSessionEnvelopeSchema = z.object({
  success: z.literal(true),
  accessToken: z.string(),
  refreshToken: z.string(),
  expiresIn: z.number(),
  wallet: z.object({
    id: z.string(),
    publicKey: z.string(),
    username: z.string(),
    displayName: z.string().nullable(),
    avatarUrl: z.string().nullable(),
  }),
});

const errorEnvelopeSchema = z.object({
  success: z.literal(false),
  error: z.string(),
  code: z.string(),
});

const referralValidateSuccessSchema = z.object({
  success: z.literal(true),
  valid: z.literal(true),
  code: z.string(),
  referrer: z.object({
    referralCode: z.string(),
    publicKey: z.string(),
  }),
});

const referralMeEnvelopeSchema = z.object({
  success: z.literal(true),
  data: z.object({
    referralCode: z.string(),
    totalReferrals: z.number(),
    earnedPoints: z.number(),
    referredBy: z
      .object({
        referralCode: z.string(),
        publicKey: z.string(),
      })
      .nullable(),
  }),
});

async function createTestWallet() {
  const keyPair = await crypto.subtle.generateKey(
    "Ed25519",
    true,
    ["sign", "verify"],
  );

  if (!("publicKey" in keyPair)) {
    throw new Error("Expected Ed25519 CryptoKeyPair");
  }

  const rawPubKey = new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey));
  const publicKey = encodeBase58(rawPubKey);

  return {
    publicKey,
    async signChallenge(message: string): Promise<string> {
      const signatureBytes = new Uint8Array(
        await crypto.subtle.sign(
          { name: "Ed25519" },
          keyPair.privateKey,
          new TextEncoder().encode(message),
        ),
      );

      return encodeBase58(signatureBytes);
    },
  };
}

function startPhase1TestHarness() {
  const configResult = parseEnvironment({
    APP_ENV: "test",
    PORT: "0",
    HOST: "127.0.0.1",
    PUBLIC_BASE_URL: "http://127.0.0.1:3000",
    JWT_ACCESS_SECRET: "phase1_jwt_secret_minimum_32_characters_long_key",
    RPC_TOKEN_SECRET: "phase1_rpc_secret_minimum_32_characters_long_key",
    SOLANA_WEBHOOK_SECRET: "phase1_sol_secret_minimum_32_characters_long_key",
  });

  if (!configResult.ok) {
    throw configResult.error;
  }

  const config = configResult.value;
  const clock = new ManualClock();
  const store = new InMemoryWalletAndReferralStore();
  const nonceStore = new InMemoryChallengeNonceStore(clock);
  const revocationStore = new InMemoryAccessTokenRevocationStore(clock);
  const cache = new InMemoryKeyValueCache(clock);
  const rateLimiter = new InMemoryRateLimiter(clock);
  const idempotencyStore = new InMemoryIdempotencyStore(clock);
  const reuseAlerts: string[] = [];
  const logLines: string[] = [];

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
    nonceStore,
    revocationStore,
    walletRepository: store,
    signatureVerifier: new WebCryptoEd25519Verifier(),
    accessTokenService,
    tokenMaterial: new CryptoTokenMaterialGenerator(),
    auditSink: {
      onAuthFailure() {},
      onRefreshTokenReuseDetected(walletId, familyId) {
        reuseAlerts.push(`${walletId}:${familyId}`);
      },
    },
  });

  const referralService = new ReferralApplicationService({
    referralRepository: store,
    cache,
  });

  const server = createApiServer({
    config,
    logger: new StructuredJsonLogger((line) => {
      logLines.push(line);
    }),
    checkReadiness: new CheckReadinessUseCase([]),
    phase1: {
      authService,
      referralService,
      accessTokenService,
      revocationStore,
      rateLimiter,
      idempotencyStore,
    },
  });

  return { server, clock, reuseAlerts, logLines };
}

async function signInOrRegisterOnServer(
  baseUrl: URL,
  wallet: { publicKey: string; signChallenge(msg: string): Promise<string> },
  endpointPath: "/api/v1/wallet/register" | "/api/v1/auth/verify",
) {
  const challengeRes = await fetch(new URL("/api/v1/auth/challenge", baseUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ publicKey: wallet.publicKey }),
  });

  expect(challengeRes.status).toBe(200);
  const challengeEnv = challengeEnvelopeSchema.parse(await challengeRes.json());
  const signature = await wallet.signChallenge(challengeEnv.challenge.message);

  return await fetch(new URL(endpointPath, baseUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      publicKey: wallet.publicKey,
      signature,
      nonce: challengeEnv.challenge.nonce,
    }),
  });
}

describe("Phase 1 E2E HTTP Integration: SIWS Auth, Token Rotation & Referrals", () => {
  test("supports WALLET_NOT_FOUND fallback, registration, single-use nonces, and returning verify", async () => {
    const { server } = startPhase1TestHarness();

    try {
      const wallet = await createTestWallet();

      const firstVerifyRes = await signInOrRegisterOnServer(server.url, wallet, "/api/v1/auth/verify");

      expect(firstVerifyRes.status).toBe(404);
      const notFoundBody = errorEnvelopeSchema.parse(await firstVerifyRes.json());

      expect(notFoundBody.code).toBe("WALLET_NOT_FOUND");

      const registerRes = await signInOrRegisterOnServer(server.url, wallet, "/api/v1/wallet/register");

      expect(registerRes.status).toBe(200);
      const registered = authSessionEnvelopeSchema.parse(await registerRes.json());

      expect(registered.wallet.publicKey).toBe(wallet.publicKey);
      expect(registered.expiresIn).toBe(900);

      const secondVerifyRes = await signInOrRegisterOnServer(server.url, wallet, "/api/v1/auth/verify");

      expect(secondVerifyRes.status).toBe(200);
      const verified = authSessionEnvelopeSchema.parse(await secondVerifyRes.json());

      expect(verified.wallet.id).toBe(registered.wallet.id);
    } finally {
      await server.stop(true);
    }
  });

  test("rotates refresh tokens and revokes entire session family on token replay (OWASP A07)", async () => {
    const { server, reuseAlerts } = startPhase1TestHarness();

    try {
      const wallet = await createTestWallet();
      const registerRes = await signInOrRegisterOnServer(server.url, wallet, "/api/v1/wallet/register");
      const initial = authSessionEnvelopeSchema.parse(await registerRes.json());

      const rotateRes = await fetch(new URL("/api/v1/auth/refresh", server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: initial.refreshToken }),
      });

      expect(rotateRes.status).toBe(200);
      const rotated = authSessionEnvelopeSchema.parse(await rotateRes.json());

      expect(rotated.refreshToken).not.toBe(initial.refreshToken);

      const replayRes = await fetch(new URL("/api/v1/auth/refresh", server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: initial.refreshToken }),
      });

      expect(replayRes.status).toBe(401);
      expect(reuseAlerts.length).toBe(1);

      const compromisedFamilyAttempt = await fetch(new URL("/api/v1/auth/refresh", server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: rotated.refreshToken }),
      });

      expect(compromisedFamilyAttempt.status).toBe(401);
    } finally {
      await server.stop(true);
    }
  });

  test("validates referrals, enforces Idempotency-Key replay, awards points, and deletes accounts", async () => {
    const { server } = startPhase1TestHarness();

    try {
      const referrerWallet = await createTestWallet();
      const newWallet = await createTestWallet();

      const referrerSession = authSessionEnvelopeSchema.parse(
        await (await signInOrRegisterOnServer(server.url, referrerWallet, "/api/v1/wallet/register")).json(),
      );

      const newSession = authSessionEnvelopeSchema.parse(
        await (await signInOrRegisterOnServer(server.url, newWallet, "/api/v1/wallet/register")).json(),
      );

      const referrerMeBefore = referralMeEnvelopeSchema.parse(
        await (
          await fetch(new URL("/api/v1/referral/me", server.url), {
            headers: { Authorization: `Bearer ${referrerSession.accessToken}` },
          })
        ).json(),
      );

      const referralCode = referrerMeBefore.data.referralCode;

      const invalidCodeRes = await fetch(new URL("/api/v1/referral/validate", server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: "ZZZZ9999" }),
      });

      expect(invalidCodeRes.status).toBe(404);

      const validCodeRes = await fetch(new URL("/api/v1/referral/validate", server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: referralCode.toLowerCase() }),
      });

      expect(validCodeRes.status).toBe(200);
      const validated = referralValidateSuccessSchema.parse(await validCodeRes.json());

      expect(validated.referrer.publicKey).toBe(referrerWallet.publicKey);

      const selfReferralRes = await fetch(new URL("/api/v1/referral/register", server.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${referrerSession.accessToken}`,
        },
        body: JSON.stringify({ code: referralCode }),
      });

      expect(selfReferralRes.status).toBe(400);

      const idempotencyKey = "idem_referral_claim_0001";

      const claimRes1 = await fetch(new URL("/api/v1/referral/register", server.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${newSession.accessToken}`,
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify({ code: referralCode }),
      });

      expect(claimRes1.status).toBe(200);

      const claimRes2 = await fetch(new URL("/api/v1/referral/register", server.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${newSession.accessToken}`,
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify({ code: referralCode }),
      });

      expect(claimRes2.status).toBe(200);
      expect(claimRes2.headers.get("x-idempotent-replay")).toBe("true");

      const referrerMeAfter = referralMeEnvelopeSchema.parse(
        await (
          await fetch(new URL("/api/v1/referral/me", server.url), {
            headers: { Authorization: `Bearer ${referrerSession.accessToken}` },
          })
        ).json(),
      );

      expect(referrerMeAfter.data.totalReferrals).toBe(1);
      expect(referrerMeAfter.data.earnedPoints).toBe(250);

      const logoutRes = await fetch(new URL("/api/v1/auth/logout", server.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${referrerSession.accessToken}`,
          "Idempotency-Key": "idem_logout_referrer_01",
        },
        body: JSON.stringify({ refreshToken: referrerSession.refreshToken }),
      });

      expect(logoutRes.status).toBe(200);

      const postLogoutAttempt = await fetch(new URL("/api/v1/referral/me", server.url), {
        headers: { Authorization: `Bearer ${referrerSession.accessToken}` },
      });

      expect(postLogoutAttempt.status).toBe(401);

      const deleteRes = await fetch(new URL("/api/v1/auth/delete-account", server.url), {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${newSession.accessToken}`,
        },
        body: JSON.stringify({ refreshToken: newSession.refreshToken }),
      });

      expect(deleteRes.status).toBe(200);

      const afterDeleteMe = await fetch(new URL("/api/v1/referral/me", server.url), {
        headers: { Authorization: `Bearer ${newSession.accessToken}` },
      });

      expect(afterDeleteMe.status).toBe(401);
    } finally {
      await server.stop(true);
    }
  });

  test("enforces per-pubkey challenge rate limits with 429 and Retry-After header", async () => {
    const { server } = startPhase1TestHarness();

    try {
      const wallet = await createTestWallet();
      let lastStatus = 200;
      let retryAfter: string | null = null;

      for (let attempt = 1; attempt <= 11; attempt += 1) {
        const res = await fetch(new URL("/api/v1/auth/challenge", server.url), {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": `10.0.0.${attempt}`,
          },
          body: JSON.stringify({ publicKey: wallet.publicKey }),
        });

        lastStatus = res.status;
        retryAfter = res.headers.get("retry-after");
      }

      expect(lastStatus).toBe(429);
      expect(retryAfter).not.toBeNull();
    } finally {
      await server.stop(true);
    }
  });

  test("ignores spoofed proxy IP headers when TRUST_PROXY_HEADERS is false (OWASP A01 / A06)", async () => {
    const { server } = startPhase1TestHarness();

    try {
      let lastStatus = 200;

      for (let attempt = 1; attempt <= 16; attempt += 1) {
        const freshWallet = await createTestWallet();

        const res = await fetch(new URL("/api/v1/auth/challenge", server.url), {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": `203.0.113.${attempt}`,
            "X-Forwarded-For": `198.51.100.${attempt}`,
          },
          body: JSON.stringify({ publicKey: freshWallet.publicKey }),
        });

        lastStatus = res.status;
      }

      expect(lastStatus).toBe(429);
    } finally {
      await server.stop(true);
    }
  });

  test("rejects oversized JSON bodies above 64 KB with 413 PAYLOAD_TOO_LARGE (OWASP A02 / A10)", async () => {
    const { server } = startPhase1TestHarness();

    try {
      const oversizedCode = "A".repeat(70_000);

      const res = await fetch(new URL("/api/v1/referral/validate", server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: oversizedCode }),
      });

      expect(res.status).toBe(413);
      const parsed = errorEnvelopeSchema.parse(await res.json());

      expect(parsed.code).toBe("PAYLOAD_TOO_LARGE");
    } finally {
      await server.stop(true);
    }
  });

  test("rejects Idempotency-Key reuse with a different request payload via 409 CONFLICT (OWASP A06 / A08)", async () => {
    const { server } = startPhase1TestHarness();

    try {
      const referrerOne = await createTestWallet();
      const referrerTwo = await createTestWallet();
      const claimant = await createTestWallet();

      const referrerOneSession = authSessionEnvelopeSchema.parse(
        await (await signInOrRegisterOnServer(server.url, referrerOne, "/api/v1/wallet/register")).json(),
      );

      const referrerTwoSession = authSessionEnvelopeSchema.parse(
        await (await signInOrRegisterOnServer(server.url, referrerTwo, "/api/v1/wallet/register")).json(),
      );

      const claimantSession = authSessionEnvelopeSchema.parse(
        await (await signInOrRegisterOnServer(server.url, claimant, "/api/v1/wallet/register")).json(),
      );

      const codeOne = referralMeEnvelopeSchema.parse(
        await (
          await fetch(new URL("/api/v1/referral/me", server.url), {
            headers: { Authorization: `Bearer ${referrerOneSession.accessToken}` },
          })
        ).json(),
      ).data.referralCode;

      const codeTwo = referralMeEnvelopeSchema.parse(
        await (
          await fetch(new URL("/api/v1/referral/me", server.url), {
            headers: { Authorization: `Bearer ${referrerTwoSession.accessToken}` },
          })
        ).json(),
      ).data.referralCode;

      const idempotencyKey = "idem_payload_binding_check_01";

      const firstClaim = await fetch(new URL("/api/v1/referral/register", server.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${claimantSession.accessToken}`,
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify({ code: codeOne }),
      });

      expect(firstClaim.status).toBe(200);

      const tamperedReplay = await fetch(new URL("/api/v1/referral/register", server.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${claimantSession.accessToken}`,
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify({ code: codeTwo }),
      });

      expect(tamperedReplay.status).toBe(409);
      const conflictBody = errorEnvelopeSchema.parse(await tamperedReplay.json());

      expect(conflictBody.code).toBe("CONFLICT");
    } finally {
      await server.stop(true);
    }
  });

  test("emits structured security.access_denied and security.rate_limited events without leaking Bearer secrets (OWASP A09)", async () => {
    const { server, logLines } = startPhase1TestHarness();

    try {
      const secretForgedToken = "forged_super_secret_jwt_payload_do_not_log";

      const unauthorizedRes = await fetch(new URL("/api/v1/referral/me", server.url), {
        headers: { Authorization: `Bearer ${secretForgedToken}` },
      });

      expect(unauthorizedRes.status).toBe(401);

      const wallet = await createTestWallet();

      for (let attempt = 1; attempt <= 11; attempt += 1) {
        await fetch(new URL("/api/v1/auth/challenge", server.url), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ publicKey: wallet.publicKey }),
        });
      }

      const combinedLogs = logLines.join("\n");

      expect(combinedLogs.includes("security.access_denied")).toBe(true);
      expect(combinedLogs.includes("security.rate_limited")).toBe(true);
      expect(combinedLogs.includes(secretForgedToken)).toBe(false);
    } finally {
      await server.stop(true);
    }
  });

  test("supports 1-tap Solana Mobile SIWS challenge + verify with replay and field-tampering protection (OWASP A07)", async () => {
    const { server } = startPhase1TestHarness();

    try {
      const wallet = await createTestWallet();

      const chRes1 = await fetch(new URL("/api/v1/auth/siws/challenge", server.url), {
        method: "POST",
      });

      expect(chRes1.status).toBe(200);
      const { siwsPayload } = siwsChallengeEnvelopeSchema.parse(await chRes1.json());

      const builtMessage = [
        `${siwsPayload.domain} wants you to sign in with your Solana account:`,
        wallet.publicKey,
        "",
        siwsPayload.statement,
        "",
        `URI: ${siwsPayload.uri}`,
        `Version: ${siwsPayload.version}`,
        `Chain ID: solana:${siwsPayload.chainId}`,
        `Nonce: ${siwsPayload.nonce}`,
        `Issued At: ${siwsPayload.issuedAt}`,
        `Expiration Time: ${siwsPayload.expirationTime}`,
      ].join("\n");

      const signedMessageBase64 = Buffer.from(builtMessage, "utf-8").toString("base64");
      const signature = await wallet.signChallenge(builtMessage);

      // Cross-endpoint isolation: SIWS nonce must fail against legacy /api/v1/auth/verify.
      const crossRes = await fetch(new URL("/api/v1/auth/verify", server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          publicKey: wallet.publicKey,
          signature,
          nonce: siwsPayload.nonce,
        }),
      });

      expect(crossRes.status).toBe(401);

      const verifyRes = await fetch(new URL("/api/v1/auth/siws/verify", server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          publicKey: wallet.publicKey,
          signedMessageBase64,
          signature,
          nonce: siwsPayload.nonce,
        }),
      });

      expect(verifyRes.status).toBe(200);
      const session1 = authSessionEnvelopeSchema.parse(await verifyRes.json());

      expect(session1.wallet.publicKey).toBe(wallet.publicKey);

      // Single-use nonce replay must fail with 401 INVALID_NONCE.
      const replayRes = await fetch(new URL("/api/v1/auth/siws/verify", server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          publicKey: wallet.publicKey,
          signedMessageBase64,
          signature,
          nonce: siwsPayload.nonce,
        }),
      });

      expect(replayRes.status).toBe(401);

      // Returning 1-tap SIWS preserves existing wallet profile and blocks tampered domain/signature.
      const chRes2 = await fetch(new URL("/api/v1/auth/siws/challenge", server.url), {
        method: "POST",
      });

      const { siwsPayload: payload2 } = siwsChallengeEnvelopeSchema.parse(await chRes2.json());

      const tamperedMessage = [
        "evil.phishing.example wants you to sign in with your Solana account:",
        wallet.publicKey,
        "",
        payload2.statement,
        "",
        `URI: ${payload2.uri}`,
        `Version: ${payload2.version}`,
        `Nonce: ${payload2.nonce}`,
        `Issued At: ${payload2.issuedAt}`,
        `Expiration Time: ${payload2.expirationTime}`,
      ].join("\n");

      const tamperedSig = await wallet.signChallenge(tamperedMessage);

      const tamperedRes = await fetch(new URL("/api/v1/auth/siws/verify", server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          publicKey: wallet.publicKey,
          signedMessageBase64: Buffer.from(tamperedMessage, "utf-8").toString("base64"),
          signature: tamperedSig,
          nonce: payload2.nonce,
        }),
      });

      expect(tamperedRes.status).toBe(401);

      const chRes3 = await fetch(new URL("/api/v1/auth/siws/challenge", server.url), {
        method: "POST",
      });

      const { siwsPayload: payload3 } = siwsChallengeEnvelopeSchema.parse(await chRes3.json());

      const returningMsg = [
        `${payload3.domain} wants you to sign in with your Solana account:`,
        wallet.publicKey,
        "",
        payload3.statement,
        "",
        `URI: ${payload3.uri}`,
        `Version: ${payload3.version}`,
        `Chain ID: ${payload3.chainId}`,
        `Nonce: ${payload3.nonce}`,
        `Issued At: ${payload3.issuedAt}`,
        `Expiration Time: ${payload3.expirationTime}`,
      ].join("\n");

      const returningRes = await fetch(new URL("/api/v1/auth/siws/verify", server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          publicKey: wallet.publicKey,
          signedMessageBase64: Buffer.from(returningMsg, "utf-8").toString("base64"),
          signature: await wallet.signChallenge(returningMsg),
          nonce: payload3.nonce,
        }),
      });

      expect(returningRes.status).toBe(200);
      const session2 = authSessionEnvelopeSchema.parse(await returningRes.json());

      expect(session2.wallet.id).toBe(session1.wallet.id);
      expect(session2.wallet.username).toBe(session1.wallet.username);
    } finally {
      await server.stop(true);
    }
  });
});
