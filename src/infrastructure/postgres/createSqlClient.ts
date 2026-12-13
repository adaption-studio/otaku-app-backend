import { SQL } from "bun";

import type { DependencyProbe, ProbeMeasurement } from "@/domain/health/ports.ts";
import { err, ok, type Result } from "@/shared/result.ts";

export interface SqlClientConfig {
  readonly databaseUrl: string;
  readonly maxConnections: number;
  readonly applicationName: string;
}

export function createSqlClient(config: SqlClientConfig): SQL {
  return new SQL(config.databaseUrl, {
    max: config.maxConnections,
    idleTimeout: 30,
    maxLifetime: 3600,
    connectionTimeout: 10,
    prepare: true,
    connection: {
      application_name: config.applicationName,
    },
  });
}

export class PostgresHealthProbe implements DependencyProbe {
  readonly name = "postgres";
  readonly #sql: SQL;

  constructor(sql: SQL) {
    this.#sql = sql;
  }

  async checkHealth(): Promise<Result<ProbeMeasurement, string>> {
    const startedAt = performance.now();

    try {
      const sql = this.#sql;

      await sql`SELECT 1 AS alive`;

      return ok({ latencyMs: Math.round(performance.now() - startedAt) });
    } catch (error) {
      const detail = error instanceof Error ? error.message : "PostgreSQL ping failed";

      return err(detail);
    }
  }
}
