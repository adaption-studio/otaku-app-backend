import { loadEnvironment } from "@/config/environment.ts";
import { StructuredJsonLogger } from "@/infrastructure/logging/structuredLogger.ts";
import { createSqlClient } from "@/infrastructure/postgres/createSqlClient.ts";
import { loadBundledMigrations, runMigrations } from "@/infrastructure/postgres/migrator.ts";

async function executeMigrations(): Promise<void> {
  const logger = new StructuredJsonLogger();
  const configResult = loadEnvironment();

  if (!configResult.ok) {
    logger.error({
      event: "db.migrate.config_invalid",
      detail: configResult.error.message,
    });
    process.exit(1);
  }

  const sql = createSqlClient({
    databaseUrl: configResult.value.databaseUrl,
    maxConnections: 2,
    applicationName: "otaku-migrator",
  });

  try {
    const migrations = await loadBundledMigrations();
    const summary = await runMigrations(sql, migrations);

    logger.info({
      event: "db.migrate.completed",
      detail: `Applied=${summary.appliedVersions.length}, Skipped=${summary.skippedVersions.length}`,
    });
  } catch (error) {
    logger.error({
      event: "db.migrate.failed",
      detail: error instanceof Error ? error.message : "Migration execution failed",
    });
    process.exit(1);
  } finally {
    await sql.close();
  }
}

if (import.meta.main) {
  void executeMigrations();
}
