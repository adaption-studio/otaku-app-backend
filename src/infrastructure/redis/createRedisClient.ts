import { RedisClient } from "bun";

import type { DependencyProbe, ProbeMeasurement } from "@/domain/health/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import type { RedisCommandDriver } from "@/infrastructure/redis/redisDriver.ts";
import { err, ok, type Result } from "@/shared/result.ts";

export interface RedisConnectionConfig {
  readonly url: string;
  readonly roleName: string;
  readonly logger: Logger;
}

export function createRedisClient(config: RedisConnectionConfig): RedisClient {
  const client = new RedisClient(config.url, {
    connectionTimeout: 5000,
    autoReconnect: true,
    maxRetries: 15,
    enableOfflineQueue: true,
    enableAutoPipelining: true,
  });

  client.onconnect = () => {
    config.logger.info({
      event: "redis.connected",
      detail: config.roleName,
    });
  };

  client.onclose = (fault: Error) => {
    config.logger.warn({
      event: "redis.disconnected",
      detail: `${config.roleName}: ${fault.message}`,
    });
  };

  return client;
}

export class RedisHealthProbe implements DependencyProbe {
  readonly name: string;
  readonly #redis: Pick<RedisCommandDriver, "ping">;

  constructor(name: string, redis: Pick<RedisCommandDriver, "ping">) {
    this.name = name;
    this.#redis = redis;
  }

  async checkHealth(): Promise<Result<ProbeMeasurement, string>> {
    const startedAt = performance.now();

    try {
      const reply = await this.#redis.ping();

      if (reply !== "PONG") {
        return err(`Unexpected Redis ping reply: ${reply}`);
      }

      return ok({ latencyMs: Math.round(performance.now() - startedAt) });
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Redis ping failed";

      return err(detail);
    }
  }
}
