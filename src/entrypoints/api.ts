import { AuthApplicationService } from "@/application/auth/authUseCases.ts";
import { CheckReadinessUseCase } from "@/application/health/checkReadiness.ts";
import { PerpsApplicationService } from "@/application/perps/perpsUseCases.ts";
import { PredictionMarketApplicationService } from "@/application/prediction/predictionUseCases.ts";
import { ProfileApplicationService } from "@/application/profile/profileUseCases.ts";
import { ReferralApplicationService } from "@/application/referral/referralUseCases.ts";
import { SolanaRpcProxyService } from "@/application/rpc/rpcProxyService.ts";
import { SwapApplicationService } from "@/application/swap/swapUseCases.ts";
import { loadEnvironment } from "@/config/environment.ts";
import { SystemClock } from "@/domain/shared/ports.ts";
import { HttpJupiterPredictionGateway } from "@/infrastructure/jupiter/jupiterPredictionClient.ts";
import { HttpJupiterSwapGateway } from "@/infrastructure/jupiter/jupiterSwapClient.ts";
import { StructuredJsonLogger } from "@/infrastructure/logging/structuredLogger.ts";
import { HttpPhoenixPerpsGateway } from "@/infrastructure/phoenix/phoenixPerpsClient.ts";
import { PhoenixWebSocketRelay } from "@/infrastructure/phoenix/phoenixWsRelay.ts";
import { createSqlClient, PostgresHealthProbe } from "@/infrastructure/postgres/createSqlClient.ts";
import { PostgresAuthWalletRepository } from "@/infrastructure/postgres/postgresAuthWalletRepository.ts";
import { PostgresUserProfileRepository } from "@/infrastructure/postgres/postgresProfileRepository.ts";
import { PostgresReferralRepository } from "@/infrastructure/postgres/postgresReferralRepository.ts";
import { createRedisClient, RedisHealthProbe } from "@/infrastructure/redis/createRedisClient.ts";
import {
  RedisAccessTokenRevocationStore,
  RedisChallengeNonceStore,
} from "@/infrastructure/redis/redisAuthStores.ts";
import { RedisIdempotencyStore } from "@/infrastructure/redis/redisIdempotencyStore.ts";
import { RedisKeyValueCache } from "@/infrastructure/redis/redisKeyValueCache.ts";
import { RedisFixedWindowRateLimiter } from "@/infrastructure/redis/redisRateLimiter.ts";
import { HttpSolanaRpcUpstream } from "@/infrastructure/solana/httpSolanaRpcUpstream.ts";
import { CloudflareR2AvatarStorage } from "@/infrastructure/storage/r2AvatarStorage.ts";
import { WebCryptoEd25519Verifier } from "@/security/ed25519Verifier.ts";
import { JwtAccessService } from "@/security/jwtService.ts";
import { ScopedRpcTokenService } from "@/security/rpcTokenService.ts";
import { CryptoTokenMaterialGenerator } from "@/security/tokenGenerator.ts";
import { createApiServer } from "@/transport/http/createApiServer.ts";
import { RealtimeStreamHub } from "@/transport/ws/realtimeHub.ts";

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

  const realtimeHub = new RealtimeStreamHub({
    accessTokenService,
    revocationStore,
    clock,
    logger,
  });

  const phoenixWsRelay = new PhoenixWebSocketRelay({
    wsUrl: config.phoenix.wsUrl,
    logger,
    onChannelPayload(topic, payload) {
      realtimeHub.publishMarketChannelUpdate(topic, payload);
    },
  });

  realtimeHub.attachPhoenixRelay(phoenixWsRelay);

  const profileService = new ProfileApplicationService({
    profileRepository: new PostgresUserProfileRepository(sql),
    avatarStorage: new CloudflareR2AvatarStorage(config.s3),
  });

  const rpcTokenService = new ScopedRpcTokenService(
    { secret: config.rpcTokenSecret, ttlSeconds: 300 },
    clock,
  );

  const rpcProxyService = new SolanaRpcProxyService({
    publicBaseUrl: config.publicBaseUrl,
    upstream: new HttpSolanaRpcUpstream(config.solanaRpc, logger),
    tokenService: rpcTokenService,
    clock,
  });

  const swapService = new SwapApplicationService({
    jupiterGateway: new HttpJupiterSwapGateway(config.jupiter),
    transactionBroadcaster: rpcProxyService,
    cache,
    eventPublisher: realtimeHub,
  });

  const predictionService = new PredictionMarketApplicationService({
    gateway: new HttpJupiterPredictionGateway(config.jupiter),
    cache,
    eventPublisher: realtimeHub,
  });

  const perpsService = new PerpsApplicationService({
    gateway: new HttpPhoenixPerpsGateway(config.phoenix),
    cache,
    eventPublisher: realtimeHub,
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
    trading: {
      profileService,
      rpcProxyService,
      rpcTokenService,
      swapService,
      predictionService,
      perpsService,
      realtimeHub,
    },
  });

  logger.info({
    event: "api.started",
    detail: `Listening on ${server.url.href}`,
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info({ event: "api.stopping", detail: signal });
    phoenixWsRelay.close();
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
