import { AgentApplicationService } from "@/application/agents/agentUseCases.ts";
import { AiChatApplicationService } from "@/application/ai/aiChatUseCases.ts";
import { AuthApplicationService } from "@/application/auth/authUseCases.ts";
import { DappDirectoryApplicationService } from "@/application/dapps/dappUseCases.ts";
import { CheckReadinessUseCase } from "@/application/health/checkReadiness.ts";
import { MarketDiscoveryApplicationService } from "@/application/market/marketUseCases.ts";
import { PerpsApplicationService } from "@/application/perps/perpsUseCases.ts";
import { HeliusWebhookSyncService } from "@/application/portfolio/heliusWebhookSyncService.ts";
import { PortfolioApplicationService } from "@/application/portfolio/portfolioUseCases.ts";
import { PredictionMarketApplicationService } from "@/application/prediction/predictionUseCases.ts";
import { ProfileApplicationService } from "@/application/profile/profileUseCases.ts";
import { PushNotificationApplicationService } from "@/application/push/pushUseCases.ts";
import { ReferralApplicationService } from "@/application/referral/referralUseCases.ts";
import { SolanaRpcProxyService } from "@/application/rpc/rpcProxyService.ts";
import { StudioApplicationService } from "@/application/studio/studioUseCases.ts";
import { TokenCleanupApplicationService } from "@/application/cleanup/cleanupUseCases.ts";
import { SwapApplicationService } from "@/application/swap/swapUseCases.ts";
import { TriggerOrderApplicationService } from "@/application/trigger/triggerUseCases.ts";
import { YieldApplicationService } from "@/application/yield/yieldUseCases.ts";
import { loadEnvironment } from "@/config/environment.ts";
import { SystemClock } from "@/domain/shared/ports.ts";
import { CdpAgentWalletGateway } from "@/infrastructure/agents/cdpAgentWalletGateway.ts";
import { PostgresAgentRepository } from "@/infrastructure/agents/postgresAgentRepository.ts";
import { RedisStreamAgentSignalQueue } from "@/infrastructure/agents/redisAgentSignalQueue.ts";
import { AzureOpenAiEmbeddingClient } from "@/infrastructure/ai/azureOpenAiEmbeddingClient.ts";
import { DeepSeekModelProvider } from "@/infrastructure/ai/deepSeekModelProvider.ts";
import { CoinGeckoHeliusTokenIntelligenceClient } from "@/infrastructure/ai/coingeckoHeliusTokenIntelligenceClient.ts";
import { HttpCryptoNewsAndSocialClient } from "@/infrastructure/ai/cryptoNewsAndSocialClient.ts";
import { ZoomScribeLiveRecognizer } from "@/infrastructure/ai/zoomScribeLiveRecognizer.ts";
import { ZoomTtsSynthesizer } from "@/infrastructure/ai/zoomTtsSynthesizer.ts";
import { HttpJupiterPredictionGateway } from "@/infrastructure/jupiter/jupiterPredictionClient.ts";
import { HttpJupiterStudioGateway } from "@/infrastructure/jupiter/jupiterStudioClient.ts";
import { HttpJupiterSwapGateway } from "@/infrastructure/jupiter/jupiterSwapClient.ts";
import { EncryptedTriggerSessionStore } from "@/infrastructure/jupiter/jupiterTriggerSessionStore.ts";
import { HttpJupiterTriggerV2Gateway } from "@/infrastructure/jupiter/jupiterTriggerV2Client.ts";
import { StructuredJsonLogger } from "@/infrastructure/logging/structuredLogger.ts";
import { CoinGeckoAndJupiterMarketClient } from "@/infrastructure/market/coingeckoAndJupiterMarketClient.ts";
import { SharedSolanaPricePool } from "@/infrastructure/market/sharedSolanaPricePool.ts";
import { HttpRelateMemoryRepository } from "@/infrastructure/memory/httpRelateMemoryRepository.ts";
import { HttpPhoenixPerpsGateway } from "@/infrastructure/phoenix/phoenixPerpsClient.ts";
import { PhoenixWebSocketRelay } from "@/infrastructure/phoenix/phoenixWsRelay.ts";
import { createSqlClient, PostgresHealthProbe } from "@/infrastructure/postgres/createSqlClient.ts";
import {
  PostgresAiMemoryRepository,
  PostgresChatHistoryRepository,
} from "@/infrastructure/postgres/postgresAiRepositories.ts";
import { PostgresAuthWalletRepository } from "@/infrastructure/postgres/postgresAuthWalletRepository.ts";
import {
  PostgresDappVisitRepository,
  PostgresPushTokenRepository,
} from "@/infrastructure/postgres/postgresDappAndPushRepositories.ts";
import {
  PostgresBalanceSnapshotRepository,
  PostgresWebhookAddressRegistryRepository,
} from "@/infrastructure/postgres/postgresPortfolioAndWebhookRepositories.ts";
import { PostgresUserProfileRepository } from "@/infrastructure/postgres/postgresProfileRepository.ts";
import { PostgresReferralRepository } from "@/infrastructure/postgres/postgresReferralRepository.ts";
import { createRedisClient, RedisHealthProbe } from "@/infrastructure/redis/createRedisClient.ts";
import {
  RedisAccessTokenRevocationStore,
  RedisChallengeNonceStore,
} from "@/infrastructure/redis/redisAuthStores.ts";
import { RedisIdempotencyStore } from "@/infrastructure/redis/redisIdempotencyStore.ts";
import { RedisKeyValueCache } from "@/infrastructure/redis/redisKeyValueCache.ts";
import { RedisStreamMemoryExtractionQueue } from "@/infrastructure/redis/redisMemoryQueue.ts";
import { RedisStreamPushNotificationQueue } from "@/infrastructure/redis/redisPushQueue.ts";
import { RedisFixedWindowRateLimiter } from "@/infrastructure/redis/redisRateLimiter.ts";
import { HeliusDasAndWebhookClient } from "@/infrastructure/solana/heliusDasAndWebhookClient.ts";
import { HttpSolanaRpcUpstream } from "@/infrastructure/solana/httpSolanaRpcUpstream.ts";
import { OnChainSnsDomainResolver } from "@/infrastructure/solana/snsDomainResolver.ts";
import { SolanaRpcTokenCleanupGateway } from "@/infrastructure/solana/splBurnCloseBuilder.ts";
import { SolanaRpcTransferBuilder } from "@/infrastructure/solana/solanaTransferBuilder.ts";
import { CloudflareR2AvatarStorage } from "@/infrastructure/storage/r2AvatarStorage.ts";
import { HttpYieldXyzGateway } from "@/infrastructure/yield/yieldXyzClient.ts";
import { WebCryptoEd25519Verifier } from "@/security/ed25519Verifier.ts";
import { JwtAccessService } from "@/security/jwtService.ts";
import { ScopedRpcTokenService } from "@/security/rpcTokenService.ts";
import { CryptoTokenMaterialGenerator } from "@/security/tokenGenerator.ts";
import { createApiServer } from "@/transport/http/createApiServer.ts";
import { RealtimeStreamHub } from "@/transport/ws/realtimeHub.ts";
import { CascadeVoiceHub } from "@/transport/ws/cascadeVoiceHub.ts";
import { VoiceAgentHub } from "@/transport/ws/voiceAgentHub.ts";
import type { VoiceSessionHub } from "@/transport/ws/voiceSocketShared.ts";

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

  const heliusClient = new HeliusDasAndWebhookClient(config.solanaRpc, config.heliusWebhook, logger);
  const webhookRegistry = new PostgresWebhookAddressRegistryRepository(sql);
  const agentRepository = new PostgresAgentRepository(sql);

  const heliusWebhookSync = new HeliusWebhookSyncService({
    enabled: config.heliusWebhook.enabled,
    targetWebhookUrl: config.heliusWebhook.targetWebhookUrl,
    webhookSecret: config.solanaWebhookSecret,
    registry: webhookRegistry,
    getExtraAddresses: () => agentRepository.listAllActiveMonitoredAddresses(),
    gateway: heliusClient,
    logger,
  });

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
    walletLifecycleHook: heliusWebhookSync,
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

  const profileRepository = new PostgresUserProfileRepository(sql);

  const profileService = new ProfileApplicationService({
    profileRepository,
    avatarStorage: new CloudflareR2AvatarStorage(config.s3),
  });

  const solanaRpcUpstream = new HttpSolanaRpcUpstream(config.solanaRpc, logger);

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

  const coingeckoMarketClient = new CoinGeckoAndJupiterMarketClient(
    config.coingecko,
    config.jupiter,
    logger,
  );

  const pricePool = new SharedSolanaPricePool({
    upstream: coingeckoMarketClient,
    cache,
    clock,
    logger,
  });

  const pushQueue = new RedisStreamPushNotificationQueue(redisQueue, logger);

  const portfolioService = new PortfolioApplicationService({
    holdingsGateway: heliusClient,
    priceGateway: pricePool,
    nftCollectionGateway: coingeckoMarketClient,
    historyGateway: heliusClient,
    domainResolver: new OnChainSnsDomainResolver(solanaRpcUpstream, logger),
    snapshotRepository: new PostgresBalanceSnapshotRepository(sql),
    webhookRegistry,
    cache,
    clock,
    logger,
    profileRepository,
    eventPublisher: realtimeHub,
    pushQueue,
  });

  const tokenIntelligenceClient = new CoinGeckoHeliusTokenIntelligenceClient(
    config.coingecko,
    config.jupiter,
    solanaRpcUpstream,
    logger,
  );

  const marketService = new MarketDiscoveryApplicationService({
    gateway: coingeckoMarketClient,
    tokenDetailsGateway: tokenIntelligenceClient,
    cache,
    logger,
    fxRateResolver: portfolioService,
  });

  const dappService = new DappDirectoryApplicationService({
    visitRepository: new PostgresDappVisitRepository(sql),
    cache,
    logger,
  });

  const pushService = new PushNotificationApplicationService({
    tokenRepository: new PostgresPushTokenRepository(sql),
    clock,
    logger,
    profileRepository,
  });

  const swapService = new SwapApplicationService({
    jupiterGateway: new HttpJupiterSwapGateway(config.jupiter),
    transactionBroadcaster: rpcProxyService,
    cache,
    eventPublisher: realtimeHub,
  });

  const studioService = new StudioApplicationService({
    gateway: new HttpJupiterStudioGateway(config.jupiter, logger),
  });

  const cleanupService = new TokenCleanupApplicationService({
    cleanupGateway: new SolanaRpcTokenCleanupGateway(solanaRpcUpstream),
    portfolioService,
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

  const triggerService = new TriggerOrderApplicationService({
    gateway: new HttpJupiterTriggerV2Gateway(config.jupiter, logger),
    sessionStore: new EncryptedTriggerSessionStore(
      new RedisKeyValueCache(redisQueue),
      config.jwtAccessSecret,
    ),
    clock,
    eventPublisher: realtimeHub,
  });

  const yieldService = new YieldApplicationService({
    gateway: new HttpYieldXyzGateway(config.yieldXyz, logger),
    cache,
    walletEvents: realtimeHub,
    logger,
  });

  const relateMemoryGraph =
    config.relate.httpUrl.length > 0
      ? new HttpRelateMemoryRepository(config.relate, logger)
      : undefined;

  if (relateMemoryGraph !== undefined) {
    void relateMemoryGraph.ensureSchema().then((schemaResult) => {
      if (!schemaResult.ok) {
        logger.warn({
          event: "api.relate_schema_init_deferred",
          detail: `code=${schemaResult.error.code} ${schemaResult.error.message}`,
        });
      }
    });
  }

  const aiEmbeddingClient = new AzureOpenAiEmbeddingClient(
    config.ai,
    config.relate.embeddingDimensions,
    logger,
  );

  const memoryExtractionQueue =
    relateMemoryGraph !== undefined
      ? new RedisStreamMemoryExtractionQueue(redisQueue, logger)
      : undefined;

  const solanaTransferBuilder = new SolanaRpcTransferBuilder(solanaRpcUpstream);

  const agentService = new AgentApplicationService({
    agentRepository,
    walletGateway: new CdpAgentWalletGateway(config.cdp, logger),
    signalQueue: new RedisStreamAgentSignalQueue(redisQueue, logger),
    transferBuilder: solanaTransferBuilder,
    transactionBroadcaster: rpcProxyService,
    memoryGraph: relateMemoryGraph,
    onAddressesChanged: () => {
      heliusWebhookSync.scheduleSync();
    },
    eventPublisher: realtimeHub,
    clock,
    logger,
  });

  const aiChatService = new AiChatApplicationService({
    modelProvider: new DeepSeekModelProvider(
      {
        apiBaseUrl: config.deepSeek.apiBaseUrl,
        apiKey: config.deepSeek.apiKey,
        modelId: config.ai.modelId,
        titleModelId: config.ai.titleModelId,
      },
      logger,
    ),
    maxSteps: config.ai.maxSteps,
    chatRepository: new PostgresChatHistoryRepository(sql),
    memoryRepository: new PostgresAiMemoryRepository(sql),
    portfolioService,
    marketService,
    tokenIntelligence: tokenIntelligenceClient,
    swapService,
    studioService,
    cleanupService,
    predictionService,
    perpsService,
    triggerService,
    yieldService,
    transferBuilder: solanaTransferBuilder,
    transactionGateway: heliusClient,
    newsSocialGateway: new HttpCryptoNewsAndSocialClient(config.socialFeed, logger, {
      cache,
      clock,
    }),
    rateLimiter,
    memoryGraph: relateMemoryGraph,
    embeddingGenerator: aiEmbeddingClient.enabled ? aiEmbeddingClient : undefined,
    memoryExtractionQueue,
    clock,
    logger,
  });

  const voiceAgentHub: VoiceSessionHub =
    config.voice.pipeline === "cascade"
      ? new CascadeVoiceHub({
          voiceConfig: config.voice,
          engine: aiChatService,
          recognizer: new ZoomScribeLiveRecognizer(config.voice),
          synthesizer: new ZoomTtsSynthesizer(config.voice),
          accessTokenService,
          revocationStore,
          rateLimiter,
          clock,
          logger,
        })
      : new VoiceAgentHub({
          voiceConfig: config.voice,
          aiChatService,
          accessTokenService,
          revocationStore,
          rateLimiter,
          clock,
          logger,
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
      portfolioService,
      marketService,
      dappService,
      pushService,
      aiChatService,
      rpcProxyService,
      rpcTokenService,
      swapService,
      studioService,
      cleanupService,
      predictionService,
      perpsService,
      triggerService,
      yieldService,
      agentService,
      realtimeHub,
      voiceAgentHub,
    },
  });

  heliusWebhookSync.scheduleSync();

  logger.info({
    event: "api.started",
    detail: `Listening on ${server.url.href}`,
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info({ event: "api.stopping", detail: signal });
    heliusWebhookSync.stop();
    voiceAgentHub.closeAll();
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
