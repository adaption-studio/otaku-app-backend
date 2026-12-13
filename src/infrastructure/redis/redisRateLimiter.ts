import type {
  RateLimitDecision,
  RateLimiter,
  RateLimitPolicy,
} from "@/domain/shared/ports.ts";
import type { RedisCommandDriver } from "@/infrastructure/redis/redisDriver.ts";

export class RedisFixedWindowRateLimiter implements RateLimiter {
  readonly #redis: RedisCommandDriver;

  constructor(redis: RedisCommandDriver) {
    this.#redis = redis;
  }

  async consume(policy: RateLimitPolicy): Promise<RateLimitDecision> {
    const key = `ratelimit:${policy.scopeKey}`;
    const count = await this.#redis.incr(key);

    if (count === 1) {
      await this.#redis.expire(key, policy.windowSeconds);
    }

    const ttl = await this.#redis.ttl(key);

    if (ttl < 0) {
      await this.#redis.expire(key, policy.windowSeconds);
    }

    const retryAfterSeconds = ttl > 0 ? ttl : policy.windowSeconds;

    return {
      allowed: count <= policy.maxRequests,
      remaining: Math.max(0, policy.maxRequests - count),
      retryAfterSeconds,
    };
  }
}
