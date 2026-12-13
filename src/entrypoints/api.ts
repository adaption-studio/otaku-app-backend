import { CheckReadinessUseCase } from "@/application/health/checkReadiness.ts";
import { loadEnvironment } from "@/config/environment.ts";
import { StructuredJsonLogger } from "@/infrastructure/logging/structuredLogger.ts";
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

  const checkReadiness = new CheckReadinessUseCase([]);

  const server = createApiServer({
    config: configResult.value,
    logger,
    checkReadiness,
  });

  logger.info({
    event: "api.started",
    detail: `Listening on ${server.url.href}`,
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info({ event: "api.stopping", detail: signal });
    await server.stop();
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
