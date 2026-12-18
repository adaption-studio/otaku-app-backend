import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { CheckReadinessUseCase } from "@/application/health/checkReadiness.ts";
import {
  parseEnvironment,
  type AppConfig,
  type EnvironmentVariablesInput,
} from "@/config/environment.ts";
import type { DependencyProbe } from "@/domain/health/ports.ts";
import { StructuredJsonLogger } from "@/infrastructure/logging/structuredLogger.ts";
import { computeHmacSha256Hex, verifyHmacSha256Hex } from "@/security/hmacVerifier.ts";
import { AppError } from "@/shared/errors.ts";
import { err, fromNullable, none, ok, some } from "@/shared/result.ts";
import { createApiServer } from "@/transport/http/createApiServer.ts";

const VALID_TEST_ENV: EnvironmentVariablesInput = {
  APP_ENV: "test",
  PORT: "0",
  HOST: "127.0.0.1",
  PUBLIC_BASE_URL: "http://127.0.0.1:3000",
  CORS_ALLOWED_ORIGINS: "https://app.otakufinance.trade, *",
  JWT_ACCESS_SECRET: "test_jwt_secret_with_at_least_32_characters_entropy",
  RPC_TOKEN_SECRET: "test_rpc_secret_with_at_least_32_characters_entropy",
  SOLANA_WEBHOOK_SECRET: "test_sol_secret_with_at_least_32_characters_entropy",
  S3_ACCESS_KEY_ID: "test_s3_access_key_id_non_placeholder",
  S3_SECRET_ACCESS_KEY: "test_s3_secret_access_key_non_placeholder_entropy",
};

function buildTestConfig(overrides: Partial<EnvironmentVariablesInput> = {}): AppConfig {
  const result = parseEnvironment({
    ...VALID_TEST_ENV,
    ...overrides,
  });

  if (!result.ok) {
    throw result.error;
  }

  return result.value;
}

const healthLiveSchema = z.object({
  success: z.literal(true),
  status: z.literal("alive"),
  requestId: z.string().min(8),
});

const healthReadySchema = z.object({
  success: z.boolean(),
  ready: z.boolean(),
  requestId: z.string().min(8),
  dependencies: z.array(
    z.object({
      name: z.string(),
      healthy: z.boolean(),
      latencyMs: z.number(),
      failureReason: z.string().optional(),
    }),
  ),
});

const errorEnvelopeSchema = z.object({
  success: z.literal(false),
  error: z.string(),
  code: z.string(),
  requestId: z.string().min(8),
});

describe("Result and Option primitives", () => {
  test("constructs discriminated ok and err results", () => {
    const success = ok(42);
    const failure = err("invalid");

    expect(success.ok).toBe(true);
    expect(success.value).toBe(42);
    expect(failure.ok).toBe(false);
    expect(failure.error).toBe("invalid");
  });

  test("converts nullable values into explicit Option variants", () => {
    expect(fromNullable("solana")).toEqual(some("solana"));
    expect(fromNullable(null)).toEqual(none());
    expect(fromNullable(undefined)).toEqual(none());
  });
});

describe("Environment configuration & OWASP A02/A04 secret hygiene", () => {
  test("parses valid environment, resolves REDIS_URL fallbacks, and strips wildcard CORS origins", () => {
    const config = buildTestConfig({
      REDIS_URL: "redis://shared-redis:6379/0",
      REDIS_QUEUE_URL: "redis://dedicated-queue:6380/0",
    });

    expect(config.appEnv).toBe("test");
    expect(config.redisCacheUrl).toBe("redis://shared-redis:6379/0");
    expect(config.redisQueueUrl).toBe("redis://dedicated-queue:6380/0");
    expect(config.corsAllowedOrigins.has("https://app.otakufinance.trade")).toBe(true);
    expect(config.corsAllowedOrigins.has("*")).toBe(false);
  });

  test("rejects secrets shorter than 32 characters", () => {
    const outcome = parseEnvironment({
      ...VALID_TEST_ENV,
      JWT_ACCESS_SECRET: "too_short",
    });

    expect(outcome.ok).toBe(false);
  });

  test("rejects placeholder secrets in production", () => {
    const outcome = parseEnvironment({
      ...VALID_TEST_ENV,
      APP_ENV: "production",
      JWT_ACCESS_SECRET: "change_me_production_secret_that_is_long_enough",
    });

    expect(outcome.ok).toBe(false);
  });
});

describe("Constant-time HMAC verification (OWASP A04/A08)", () => {
  const secret = "webhook_signing_secret_minimum_32_chars_long";
  const body = '{"event":"cg.coin.price.moved","symbol":"SOL"}';

  test("verifies authentic HMAC-SHA256 signatures", () => {
    const signature = computeHmacSha256Hex(secret, body);

    expect(
      verifyHmacSha256Hex({
        secret,
        payload: body,
        providedHexSignature: signature,
      }),
    ).toBe(true);
  });

  test("rejects tampered payloads and malformed signatures", () => {
    const signature = computeHmacSha256Hex(secret, body);

    expect(
      verifyHmacSha256Hex({
        secret,
        payload: '{"event":"tampered"}',
        providedHexSignature: signature,
      }),
    ).toBe(false);

    expect(
      verifyHmacSha256Hex({
        secret,
        payload: body,
        providedHexSignature: "not-a-valid-hex-digest",
      }),
    ).toBe(false);
  });
});

describe("Structured JSON logging & token redaction (OWASP A09)", () => {
  test("redacts Bearer JWTs and otaku WebSocket subprotocol tokens", () => {
    const lines: string[] = [];

    const logger = new StructuredJsonLogger((line) => {
      lines.push(line);
    });

    logger.warn({
      event: "auth.rejected",
      requestId: "req-12345678",
      statusCode: 401,
      detail: "Header Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig and otaku.eyJabc.def.ghi",
    });

    expect(lines.length).toBe(1);
    const firstLine = lines[0] ?? "";

    expect(firstLine).toContain("Bearer [REDACTED]");
    expect(firstLine).toContain("otaku.[REDACTED]");
    expect(firstLine).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(firstLine).not.toContain("eyJabc");
  });

  test("recursively redacts sensitive keys and Bearer tokens inside structured context objects", () => {
    const lines: string[] = [];

    const logger = new StructuredJsonLogger((line) => {
      lines.push(line);
    });

    logger.info({
      event: "worker.agent_audit",
      context: {
        agentId: "agent-01",
        apiKey: "cg_secret_live_key_123",
        nested: {
          seedPhrase: "abandon abandon abandon",
          authHeader: "Bearer super_secret_jwt_value",
        },
      },
    });

    expect(lines.length).toBe(1);
    const parsedLine = lines[0] ?? "";

    expect(parsedLine).toContain('"agentId":"agent-01"');
    expect(parsedLine).not.toContain("cg_secret_live_key_123");
    expect(parsedLine).not.toContain("abandon");
    expect(parsedLine).not.toContain("super_secret_jwt_value");
    expect(parsedLine).toContain("[REDACTED]");
  });
});

describe("AppError factory catalogue", () => {
  test("maps domain errors to accurate HTTP status codes without leaking internal details", () => {
    const upstreamFault = AppError.upstream("Market data unavailable.", "Jupiter 429 internal key xyz");

    expect(upstreamFault.httpStatus).toBe(502);
    expect(upstreamFault.code).toBe("UPSTREAM_UNAVAILABLE");
    expect(upstreamFault.publicMessage).toBe("Market data unavailable.");
    expect(upstreamFault.message).toContain("Jupiter 429");
    expect(AppError.walletNotFound().code).toBe("WALLET_NOT_FOUND");
    expect(AppError.unauthorized().httpStatus).toBe(401);
    expect(AppError.invalidNonce().code).toBe("INVALID_NONCE");
    expect(AppError.forbidden().httpStatus).toBe(403);
    expect(AppError.conflict("Duplicate referral").httpStatus).toBe(409);
    expect(AppError.payloadTooLarge().httpStatus).toBe(413);
    expect(AppError.rateLimited().httpStatus).toBe(429);
    expect(AppError.internal("DB timeout").httpStatus).toBe(500);
  });
});

describe("Pure Bun.serve HTTP transport, readiness probes & security headers", () => {
  test("serves /health/live with OWASP security headers and allowlisted CORS", async () => {
    const logger = new StructuredJsonLogger(() => {});
    const checkReadiness = new CheckReadinessUseCase([]);

    const server = createApiServer({
      config: buildTestConfig({ APP_ENV: "production", JWT_ACCESS_SECRET: "prod_jwt_secret_with_at_least_32_characters_entropy", RPC_TOKEN_SECRET: "prod_rpc_secret_with_at_least_32_characters_entropy", SOLANA_WEBHOOK_SECRET: "prod_sol_secret_with_at_least_32_characters_entropy" }),
      logger,
      checkReadiness,
    });

    try {
      const response = await fetch(new URL("/health/live", server.url), {
        headers: {
          Origin: "https://app.otakufinance.trade",
          "X-Request-Id": "req_health_check_01",
        },
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(response.headers.get("strict-transport-security")).toContain("max-age=63072000");
      expect(response.headers.get("access-control-allow-origin")).toBe("https://app.otakufinance.trade");

      const body = healthLiveSchema.parse(await response.json());

      expect(body.requestId).toBe("req_health_check_01");
    } finally {
      await server.stop(true);
    }
  });

  test("reports 503 when a dependency probe fails and 404 envelope on unknown routes", async () => {
    const healthyProbe: DependencyProbe = {
      name: "valkey-cache",
      async checkHealth() {
        return ok({ latencyMs: 1 });
      },
    };

    const failingProbe: DependencyProbe = {
      name: "postgres",
      async checkHealth() {
        return err("Connection refused");
      },
    };

    const server = createApiServer({
      config: buildTestConfig(),
      logger: new StructuredJsonLogger(() => {}),
      checkReadiness: new CheckReadinessUseCase([healthyProbe, failingProbe]),
    });

    try {
      const readyRes = await fetch(new URL("/health/ready", server.url));

      expect(readyRes.status).toBe(503);
      const readyPayload = healthReadySchema.parse(await readyRes.json());

      expect(readyPayload.ready).toBe(false);
      expect(readyPayload.dependencies.length).toBe(2);

      const preflightRes = await fetch(new URL("/api/v1/unknown", server.url), {
        method: "OPTIONS",
        headers: { Origin: "https://evil.example.com" },
      });

      expect(preflightRes.status).toBe(204);
      expect(preflightRes.headers.get("access-control-allow-origin")).toBeNull();

      const missingRes = await fetch(new URL("/api/v1/unknown", server.url));

      expect(missingRes.status).toBe(404);
      const errorPayload = errorEnvelopeSchema.parse(await missingRes.json());

      expect(errorPayload.code).toBe("NOT_FOUND");
    } finally {
      await server.stop(true);
    }
  });
});
