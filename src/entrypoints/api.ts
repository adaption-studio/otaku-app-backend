import { AuthApplicationService } from "@/application/auth/authUseCases.ts";
import { CheckReadinessUseCase } from "@/application/health/checkReadiness.ts";
import { ReferralApplicationService } from "@/application/referral/referralUseCases.ts";
import { loadEnvironment } from "@/config/environment.ts";
import { SystemClock } from "@/domain/shared/ports.ts";
import { StructuredJsonLogger } from "@/infrastructure/logging/structuredLogger.ts";
import { createSqlClient, PostgresHealthProbe } from "@/infrastructure/postgres/createSqlClient.ts";
import { PostgresAuthWalletRepository } from "@/infrastructure/postgres/postgresAuthWalletRepository.ts";
import { PostgresReferralRepository } from "@/infrastructure/postgres/postgresReferralRepository.ts";
import { createRedisClient, RedisHealthProbe } from "@/infrastructure/redis/createRedisClient.ts";
import {
  RedisAccessTokenRevocationStore,
  RedisChallengeNonceStore,
} from "@/infrastructure/redis/redisAuthStores.ts";
import { RedisIdempotencyStore } from "@/infrastructure/redis/redisIdempotencyStore.ts";
import { RedisKeyValueCache } from "@/infrastructure/redis/redisKeyValueCache.ts";
import { RedisFixedWindowRateLimiter } from "@/infrastructure/redis/redisRateLimiter.ts";
import { WebCryptoEd25519Verifier } from "@/security/ed25519Verifier.ts";
import { JwtAccessService } from "@/security/jwtService.ts";
import { CryptoTokenMaterialGenerator } from "@/security/tokenGenerator.ts";
import { createApiServer } from "@/transport/http/createApiServer.ts";

function bootApi(): void {
  const logger = new StructuredJsonLogger();
  const configResult = loadEnvironment();

  if (!configResult.ok) {
    logger.error({
      event: "api.boot_failed",
      detail: configResult.error.message,
    });
    process.exit(1);
  }

  const config = configResult.value;
  const clock = new SystemClock();

  const sql = createSqlClient({
    databaseUrl: config.databaseUrl,
    maxConnections: config.databaseMaxConnections,
    applicationName: "otaku-api",
  });

  const redisCache = createRedisClient({
    url: config.redisCacheUrl,
    roleName: "redis-cache",
    logger,
  });

  const redisQueue = createRedisClient({
    url: config.redisQueueUrl,
    roleName: "redis-queue",
    logger,
  });

  const checkReadiness = new CheckReadinessUseCase([
    new PostgresHealthProbe(sql),
    new RedisHealthProbe("redis-cache", redisCache),
    new RedisHealthProbe("redis-queue", redisQueue),
  ]);

  const cache = new RedisKeyValueCache(redisCache);
  const rateLimiter = new RedisFixedWindowRateLimiter(redisQueue);
  const idempotencyStore = new RedisIdempotencyStore(redisQueue);
  const nonceStore = new RedisChallengeNonceStore(redisQueue);
  const revocationStore = new RedisAccessTokenRevocationStore(redisQueue);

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
    walletRepository: new PostgresAuthWalletRepository(sql),
    signatureVerifier: new WebCryptoEd25519Verifier(),
    accessTokenService,
    tokenMaterial: new CryptoTokenMaterialGenerator(),
    auditSink: {
      onAuthFailure(reason: string): void {
        logger.warn({ event: "security.auth_failed", detail: reason });
      },
      onRefreshTokenReuseDetected(walletId: string, familyId: string): void {
        logger.error({
          event: "security.refresh_token_reuse_detected",
          detail: `walletId=${walletId} familyId=${familyId}`,
        });
      },
    },
  });

  const referralService = new ReferralApplicationService({
    referralRepository: new PostgresReferralRepository(sql),
    cache,
  });

  const server = createApiServer({
    config,
    logger,
    checkReadiness,
    phase1: {
      authService,
      referralService,
      accessTokenService,
      revocationStore,
      rateLimiter,
      idempotencyStore,
    },
  });

  logger.info({
    event: "api.started",
    detail: `Listening on ${server.url.href}`,
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info({ event: "api.stopping", detail: signal });
    await server.stop();
    redisCache.close();
    redisQueue.close();
    await sql.close();
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });

  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

if (import.meta.main) {
  bootApi();
}
