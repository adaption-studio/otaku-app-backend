import type { CacheWriteEntry, KeyValueCache } from "@/domain/shared/ports.ts";
import type { RedisCommandDriver } from "@/infrastructure/redis/redisDriver.ts";
import { fromNullable, type Option } from "@/shared/result.ts";

export class RedisKeyValueCache implements KeyValueCache {
  readonly #redis: RedisCommandDriver;
  readonly #keyPrefix: string;

  constructor(redis: RedisCommandDriver, keyPrefix = "cache") {
    this.#redis = redis;
    this.#keyPrefix = keyPrefix;
  }

  async readString(key: string): Promise<Option<string>> {
    const raw = await this.#redis.get(this.#formatKey(key));

    return fromNullable(raw);
  }

  async writeString(entry: CacheWriteEntry): Promise<void> {
    await this.#redis.set(
      this.#formatKey(entry.key),
      entry.value,
      "EX",
      Math.max(1, Math.floor(entry.ttlSeconds)),
    );
  }

  async remove(key: string): Promise<void> {
    await this.#redis.del(this.#formatKey(key));
  }

  #formatKey(key: string): string {
    return `${this.#keyPrefix}:${key}`;
  }
}
