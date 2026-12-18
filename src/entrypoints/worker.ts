import { AgentCoroutineRunnerService } from "@/application/agents/agentCoroutineRunner.ts";
import { AgentSignalDispatcher } from "@/application/agents/agentSignalDispatcher.ts";
import { AgentMemoryExtractionService } from "@/application/ai/memoryExtractionService.ts";
import { MarketDiscoveryApplicationService } from "@/application/market/marketUseCases.ts";
import { PerpsApplicationService } from "@/application/perps/perpsUseCases.ts";
import { HeliusWebhookSyncService } from "@/application/portfolio/heliusWebhookSyncService.ts";
import { PortfolioApplicationService } from "@/application/portfolio/portfolioUseCases.ts";
import { PredictionMarketApplicationService } from "@/application/prediction/predictionUseCases.ts";
import { PushNotificationApplicationService } from "@/application/push/pushUseCases.ts";
import { SolanaRpcProxyService } from "@/application/rpc/rpcProxyService.ts";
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
import { HttpDeepSeekWebResearchClient } from "@/infrastructure/ai/deepSeekWebResearchClient.ts";
import { HttpJupiterPredictionGateway } from "@/infrastructure/jupiter/jupiterPredictionClient.ts";
import { HttpJupiterSwapGateway } from "@/infrastructure/jupiter/jupiterSwapClient.ts";
import { EncryptedTriggerSessionStore } from "@/infrastructure/jupiter/jupiterTriggerSessionStore.ts";
import { HttpJupiterTriggerV2Gateway } from "@/infrastructure/jupiter/jupiterTriggerV2Client.ts";
import { StructuredJsonLogger } from "@/infrastructure/logging/structuredLogger.ts";
import { CoinGeckoAndJupiterMarketClient } from "@/infrastructure/market/coingeckoAndJupiterMarketClient.ts";
import { SharedSolanaPricePool } from "@/infrastructure/market/sharedSolanaPricePool.ts";
import { HttpRelateMemoryRepository } from "@/infrastructure/memory/httpRelateMemoryRepository.ts";
import { HttpPhoenixPerpsGateway } from "@/infrastructure/phoenix/phoenixPerpsClient.ts";
import { createSqlClient } from "@/infrastructure/postgres/createSqlClient.ts";
import { PostgresPushTokenRepository } from "@/infrastructure/postgres/postgresDappAndPushRepositories.ts";
import {
  PostgresBalanceSnapshotRepository,
  PostgresWebhookAddressRegistryRepository,
} from "@/infrastructure/postgres/postgresPortfolioAndWebhookRepositories.ts";
import { PostgresUserProfileRepository } from "@/infrastructure/postgres/postgresProfileRepository.ts";
import { HttpExpoPushDeliveryGateway } from "@/infrastructure/push/expoPushClient.ts";
import { createRedisClient } from "@/infrastructure/redis/createRedisClient.ts";
import { RedisKeyValueCache } from "@/infrastructure/redis/redisKeyValueCache.ts";
import { RedisStreamMemoryExtractionQueue } from "@/infrastructure/redis/redisMemoryQueue.ts";
import { RedisStreamPushNotificationQueue } from "@/infrastructure/redis/redisPushQueue.ts";
import { HeliusDasAndWebhookClient } from "@/infrastructure/solana/heliusDasAndWebhookClient.ts";
import { HttpSolanaRpcUpstream } from "@/infrastructure/solana/httpSolanaRpcUpstream.ts";
import { OnChainSnsDomainResolver } from "@/infrastructure/solana/snsDomainResolver.ts";
import { SolanaRpcTransferBuilder } from "@/infrastructure/solana/solanaTransferBuilder.ts";
import { HttpYieldXyzGateway } from "@/infrastructure/yield/yieldXyzClient.ts";
import { ScopedRpcTokenService } from "@/security/rpcTokenService.ts";

function bootWorker(): void {
  const logger = new StructuredJsonLogger();
  const configResult = loadEnvironment();

  if (!configResult.ok) {
    logger.error({
      event: "worker.boot_failed",
      detail: configResult.error.message,
    });
    process.exit(1);
  }

  const config = configResult.value;
  const clock = new SystemClock();

  const sql = createSqlClient({
    databaseUrl: config.databaseUrl,
    maxConnections: Math.min(10, config.databaseMaxConnections),
    applicationName: "otaku-worker",
  });

  const redisCache = createRedisClient({
    url: config.redisCacheUrl,
    roleName: "redis-cache-worker",
    logger,
  });

  const redisQueue = createRedisClient({
    url: config.redisQueueUrl,
    roleName: "redis-queue-worker",
    logger,
  });

  const cache = new RedisKeyValueCache(redisCache);

  const socialFeedClient = new HttpCryptoNewsAndSocialClient(config.socialFeed, logger, {
    cache,
    clock,
  });

  const pushQueue = new RedisStreamPushNotificationQueue(redisQueue, logger);
  const pushDeliveryGateway = new HttpExpoPushDeliveryGateway(config.expoPush, logger);

  const pushService = new PushNotificationApplicationService({
    tokenRepository: new PostgresPushTokenRepository(sql),
    profileRepository: new PostgresUserProfileRepository(sql),
    deliveryGateway: pushDeliveryGateway,
    clock,
    logger,
  });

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

  const profileRepository = new PostgresUserProfileRepository(sql);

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
    pushQueue,
  });

  const tokenIntelligence = new CoinGeckoHeliusTokenIntelligenceClient(
    config.coingecko,
    config.jupiter,
    solanaRpcUpstream,
    logger,
  );

  const marketService = new MarketDiscoveryApplicationService({
    gateway: coingeckoMarketClient,
    tokenDetailsGateway: tokenIntelligence,
    cache,
    logger,
    fxRateResolver: portfolioService,
  });

  const swapService = new SwapApplicationService({
    jupiterGateway: new HttpJupiterSwapGateway(config.jupiter),
    transactionBroadcaster: rpcProxyService,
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

  const yieldService = new YieldApplicationService({
    gateway: new HttpYieldXyzGateway(config.yieldXyz, logger),
    cache,
    logger,
  });

  const triggerService = new TriggerOrderApplicationService({
    gateway: new HttpJupiterTriggerV2Gateway(config.jupiter, logger),
    sessionStore: new EncryptedTriggerSessionStore(
      new RedisKeyValueCache(redisQueue),
      config.jwtAccessSecret,
    ),
    clock,
  });

  const relateMemoryGraph =
    config.relate.httpUrl.length > 0
      ? new HttpRelateMemoryRepository(config.relate, logger)
      : undefined;

  const embeddingClient =
    relateMemoryGraph !== undefined
      ? new AzureOpenAiEmbeddingClient(config.ai, config.relate.embeddingDimensions, logger)
      : undefined;

  const memoryQueue =
    relateMemoryGraph !== undefined
      ? new RedisStreamMemoryExtractionQueue(redisQueue, logger)
      : undefined;

  const webResearchGateway = new HttpDeepSeekWebResearchClient(config.deepSeek, logger, cache);

  const agentSignalQueue = new RedisStreamAgentSignalQueue(redisQueue, logger);

  const aiModelProvider = new DeepSeekModelProvider(
    {
      apiBaseUrl: config.deepSeek.apiBaseUrl,
      apiKey: config.deepSeek.apiKey,
      modelId: config.ai.modelId,
      titleModelId: config.ai.titleModelId,
    },
    logger,
  );

  const agentRunner = new AgentCoroutineRunnerService({
    agentRepository,
    walletGateway: new CdpAgentWalletGateway(config.cdp, logger),
    signalQueue: agentSignalQueue,
    modelProvider: aiModelProvider,
    portfolioService,
    marketService,
    tokenIntelligence,
    swapService,
    transactionBroadcaster: rpcProxyService,
    pushQueue,
    transferBuilder: new SolanaRpcTransferBuilder(solanaRpcUpstream),
    transactionGateway: heliusClient,
    newsSocialGateway: socialFeedClient,
    webResearchGateway,
    predictionService,
    perpsService,
    triggerService,
    yieldService,
    pricePool,
    memoryGraph: relateMemoryGraph,
    embeddingGenerator:
      embeddingClient !== undefined && embeddingClient.enabled ? embeddingClient : undefined,
    memoryExtractionQueue: memoryQueue,
    onAddressesChanged: () => {
      heliusWebhookSync.scheduleSync();
    },
    cache,
    clock,
    logger,
  });

  const agentDispatcher = new AgentSignalDispatcher({
    signalQueue: agentSignalQueue,
    processor: agentRunner,
    clock,
    logger,
    maxConcurrentAgents: 5,
    defaultMaxAttempts: 3,
    stalePendingMinIdleMs: 60_000,
  });

  let running = true;
  const consumerName = `worker-${Bun.randomUUIDv7().slice(0, 8)}`;

  const runPushConsumerLoop = async (): Promise<void> => {
    await pushQueue.ensureConsumerGroup();

    while (running) {
      const batch = await pushQueue.readNextBatch(consumerName, 20, 2_000);

      for (const envelope of batch) {
        const outcome = await pushService.deliverNotificationJob(envelope.job);

        if (outcome.ok) {
          await pushQueue.acknowledge(envelope.messageId);
          logger.info({
            event: "worker.push_job_processed",
            detail: `walletId=${envelope.job.walletId} delivered=${outcome.value.deliveredCount} pruned=${outcome.value.prunedTokens}`,
          });
        } else {
          logger.warn({
            event: "worker.push_job_failed",
            detail: `messageId=${envelope.messageId} reason=${outcome.error.message}`,
          });
        }
      }
    }
  };

  void runPushConsumerLoop().catch((error) => {
    logger.error({
      event: "worker.push_consumer_crashed",
      detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    });
  });

  if (relateMemoryGraph !== undefined && memoryQueue !== undefined) {
    const memoryExtractionService = new AgentMemoryExtractionService({
      modelProvider: aiModelProvider,
      memoryGraph: relateMemoryGraph,
      embeddingGenerator:
        embeddingClient !== undefined && embeddingClient.enabled ? embeddingClient : undefined,
      clock,
      logger,
    });

    const runMemoryExtractionLoop = async (): Promise<void> => {
      await relateMemoryGraph.ensureSchema();
      await memoryQueue.ensureConsumerGroup();

      while (running) {
        const batch = await memoryQueue.readNextBatch(consumerName, 10, 2_000);

        for (const envelope of batch) {
          const outcome = await memoryExtractionService.processJob(envelope.job);

          if (outcome.ok) {
            await memoryQueue.acknowledge(envelope.messageId);
            logger.info({
              event: "worker.memory_job_processed",
              detail: `walletId=${envelope.job.walletId} facts=${outcome.value}`,
            });
          } else {
            if (outcome.error.code === "VALIDATION_ERROR") {
              await memoryQueue.acknowledge(envelope.messageId);
            }

            logger.warn({
              event: "worker.memory_job_failed",
              detail: `messageId=${envelope.messageId} code=${outcome.error.code}`,
            });
          }
        }
      }
    };

    void runMemoryExtractionLoop().catch((error) => {
      logger.error({
        event: "worker.memory_consumer_crashed",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });
    });
  }

  const runAgentSignalLoop = async (): Promise<void> => {
    await agentSignalQueue.ensureConsumerGroup();
    await agentDispatcher.recoverStalePending(consumerName, 10);

    let lastPendingSweepMs = clock.nowMs();

    while (running) {
      const batch = await agentSignalQueue.readNextBatch(consumerName, 15, 2_000);

      if (batch.length > 0) {
        await agentDispatcher.dispatchBatch(batch);
      }

      const nowMs = clock.nowMs();

      if (nowMs - lastPendingSweepMs >= 30_000) {
        lastPendingSweepMs = nowMs;
        await agentDispatcher.recoverStalePending(consumerName, 10);
      }
    }
  };

  void runAgentSignalLoop().catch((error) => {
    logger.error({
      event: "worker.agent_signal_consumer_crashed",
      detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    });
  });

  const agentTwitterCron = Bun.cron(
    "*/5 * * * *",
    async () => {
      if (config.socialFeed.twitterProxyUrl.length === 0) {
        return;
      }

      try {
        const summary = await agentRunner.pollWatchedTwitterAccounts();

        if (summary.enqueuedSignals > 0) {
          logger.info({
            event: "worker.agent_twitter_polled",
            detail: `agents=${String(summary.polledAgents)} handles=${String(summary.polledHandles)} signals=${String(summary.enqueuedSignals)}`,
          });
        }
      } catch (error) {
        logger.warn({
          event: "worker.agent_twitter_poll_failed",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    },
    { tz: "UTC" },
  );

  const agentHeartbeatCron = Bun.cron(
    "*/5 * * * *",
    async () => {
      try {
        const summary = await agentRunner.enqueueStrategyHeartbeats();

        if (summary.enqueuedSignals > 0) {
          logger.info({
            event: "worker.agent_heartbeats_enqueued",
            context: {
              activeAgents: summary.activeAgents,
              enqueuedSignals: summary.enqueuedSignals,
            },
          });
        }
      } catch (error) {
        logger.warn({
          event: "worker.agent_heartbeat_sweep_failed",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    },
    { tz: "UTC" },
  );

  const agentPriceAlertCron = Bun.cron(
    "* * * * *",
    async () => {
      try {
        await pricePool.refreshHotRing();

        const summary = await agentRunner.evaluatePriceAlerts();

        if (summary.triggeredAlerts > 0) {
          logger.info({
            event: "worker.agent_price_alerts_triggered",
            context: {
              activeAlerts: summary.activeAlerts,
              triggeredAlerts: summary.triggeredAlerts,
              enqueuedSignals: summary.enqueuedSignals,
            },
          });
        }
      } catch (error) {
        logger.warn({
          event: "worker.agent_price_alert_sweep_failed",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    },
    { tz: "UTC" },
  );

  const heartbeatCron = Bun.cron(
    "*/5 * * * *",
    () => {
      logger.info({ event: "worker.heartbeat" });
    },
    { tz: "UTC" },
  );

  const maintenanceCron = Bun.cron(
    "15 * * * *",
    async () => {
      try {
        await sql`
          delete from auth_sessions
          where expires_at < now() - interval '7 days'
        `;
        await sql`
          delete from portfolio_balance_snapshots
          where recorded_at < now() - interval '30 days'
        `;
        logger.info({ event: "worker.db_maintenance_completed" });
      } catch (error) {
        logger.error({
          event: "worker.db_maintenance_failed",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    },
    { tz: "UTC" },
  );

  const webhookReconcileCron = Bun.cron(
    "0 */6 * * *",
    async () => {
      await heliusWebhookSync.syncNow();
    },
    { tz: "UTC" },
  );

  const newsRefreshCron = Bun.cron(
    "*/30 * * * *",
    async () => {
      if (config.socialFeed.twitterProxyUrl.length === 0) {
        return;
      }

      try {
        await socialFeedClient.refreshCuratedNewsCache();
      } catch (error) {
        logger.warn({
          event: "worker.news_refresh_failed",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    },
    { tz: "UTC" },
  );

  const kolRefreshCron = Bun.cron(
    "10 */2 * * *",
    async () => {
      if (config.socialFeed.twitterProxyUrl.length === 0) {
        return;
      }

      try {
        await socialFeedClient.refreshCuratedKolCache();
      } catch (error) {
        logger.warn({
          event: "worker.kol_refresh_failed",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    },
    { tz: "UTC" },
  );

  const memoryPruneCron = Bun.cron(
    "30 3 * * *",
    async () => {
      if (relateMemoryGraph === undefined) {
        return;
      }

      const pruned = await relateMemoryGraph.pruneStaleMemories({
        maxActiveFactsPerWallet: 200,
        maxClosedAgeDays: 30,
        now: clock.nowDate(),
      });

      if (pruned.ok) {
        logger.info({
          event: "worker.relate_memory_pruned",
          detail: `removed=${pruned.value}`,
        });
      } else {
        logger.warn({
          event: "worker.relate_memory_prune_failed",
          detail: `code=${pruned.error.code} ${pruned.error.message}`,
        });
      }
    },
    { tz: "UTC" },
  );

  logger.info({
    event: "worker.started",
    detail: `Environment=${config.appEnv} consumer=${consumerName}`,
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info({ event: "worker.stopping", detail: signal });
    running = false;
    heartbeatCron.stop();
    maintenanceCron.stop();
    webhookReconcileCron.stop();
    newsRefreshCron.stop();
    kolRefreshCron.stop();
    memoryPruneCron.stop();
    agentTwitterCron.stop();
    agentHeartbeatCron.stop();
    agentPriceAlertCron.stop();
    heliusWebhookSync.stop();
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
  bootWorker();
}
