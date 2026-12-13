import { loadEnvironment } from "@/config/environment.ts";
import { StructuredJsonLogger } from "@/infrastructure/logging/structuredLogger.ts";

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

  const heartbeatCron = Bun.cron(
    "*/5 * * * *",
    () => {
      logger.info({ event: "worker.heartbeat" });
    },
    { tz: "UTC" },
  );

  logger.info({
    event: "worker.started",
    detail: `Environment=${configResult.value.appEnv}`,
  });

  const shutdown = (signal: string): void => {
    logger.info({ event: "worker.stopping", detail: signal });
    heartbeatCron.stop();
    process.exit(0);
  };

  process.on("SIGINT", () => {
    shutdown("SIGINT");
  });

  process.on("SIGTERM", () => {
    shutdown("SIGTERM");
  });
}

if (import.meta.main) {
  bootWorker();
}
