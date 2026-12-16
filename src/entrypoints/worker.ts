import { HeliusWebhookSyncService } from "@/application/portfolio/heliusWebhookSyncService.ts";
import { PushNotificationApplicationService } from "@/application/push/pushUseCases.ts";
import { loadEnvironment } from "@/config/environment.ts";
import { SystemClock } from "@/domain/shared/ports.ts";
import { HttpCryptoNewsAndSocialClient } from "@/infrastructure/ai/cryptoNewsAndSocialClient.ts";
import { StructuredJsonLogger } from "@/infrastructure/logging/structuredLogger.ts";
import { createSqlClient } from "@/infrastructure/postgres/createSqlClient.ts";
import { PostgresPushTokenRepository } from "@/infrastructure/postgres/postgresDappAndPushRepositories.ts";
import { PostgresWebhookAddressRegistryRepository } from "@/infrastructure/postgres/postgresPortfolioAndWebhookRepositories.ts";
import { PostgresUserProfileRepository } from "@/infrastructure/postgres/postgresProfileRepository.ts";
import { HttpExpoPushDeliveryGateway } from "@/infrastructure/push/expoPushClient.ts";
import { createRedisClient } from "@/infrastructure/redis/createRedisClient.ts";
import { RedisKeyValueCache } from "@/infrastructure/redis/redisKeyValueCache.ts";
import { RedisStreamPushNotificationQueue } from "@/infrastructure/redis/redisPushQueue.ts";
import { HeliusDasAndWebhookClient } from "@/infrastructure/solana/heliusDasAndWebhookClient.ts";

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

  const heliusWebhookSync = new HeliusWebhookSyncService({
    enabled: config.heliusWebhook.enabled,
    targetWebhookUrl: config.heliusWebhook.targetWebhookUrl,
    webhookSecret: config.solanaWebhookSecret,
    registry: webhookRegistry,
    gateway: heliusClient,
    logger,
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
          delete from refresh_sessions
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
