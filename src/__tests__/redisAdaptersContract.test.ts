import { describe, expect, test } from "bun:test";

import { ManualClock } from "@/infrastructure/memory/inMemoryStores.ts";
import { RedisHealthProbe } from "@/infrastructure/redis/createRedisClient.ts";
import {
  RedisAccessTokenRevocationStore,
  RedisChallengeNonceStore,
} from "@/infrastructure/redis/redisAuthStores.ts";
import type { RedisCommandDriver } from "@/infrastructure/redis/redisDriver.ts";
import { RedisIdempotencyStore } from "@/infrastructure/redis/redisIdempotencyStore.ts";
import { RedisKeyValueCache } from "@/infrastructure/redis/redisKeyValueCache.ts";
import { RedisFixedWindowRateLimiter } from "@/infrastructure/redis/redisRateLimiter.ts";
import { encodeBase58 } from "@/security/base58.ts";

class FakeRedisCommandDriver implements RedisCommandDriver {
  readonly #clock: ManualClock;
  readonly #store = new Map<string, { value: string; expiresAtMs: number | null }>();
  pingReply = "PONG";

  constructor(clock: ManualClock) {
    this.#clock = clock;
  }

  async ping(): Promise<string> {
    return this.pingReply;
  }

  async get(key: string): Promise<string | null> {
    const entry = this.#readLiveEntry(key);

    return entry === null ? null : entry.value;
  }

  async getdel(key: string): Promise<string | null> {
    const entry = this.#readLiveEntry(key);

    this.#store.delete(key);

    return entry === null ? null : entry.value;
  }

  set(key: string, value: string, ex: "EX", seconds: number): Promise<"OK">;
  set(key: string, value: string, ...options: string[]): Promise<"OK" | string | null>;
  async set(key: string, value: string, ...options: Array<string | number>): Promise<"OK" | string | null> {
    const hasNx = options.includes("NX");

    if (hasNx && this.#readLiveEntry(key) !== null) {
      return null;
    }

    let expiresAtMs: number | null = null;
    const exIndex = options.indexOf("EX");

    if (exIndex !== -1) {
      const rawSeconds = Number(options[exIndex + 1]);

      if (Number.isFinite(rawSeconds) && rawSeconds > 0) {
        expiresAtMs = this.#clock.nowMs() + rawSeconds * 1000;
      }
    }

    this.#store.set(key, { value, expiresAtMs });

    return "OK";
  }

  async del(...keys: string[]): Promise<number> {
    let deleted = 0;

    for (const key of keys) {
      if (this.#store.delete(key)) {
        deleted += 1;
      }
    }

    return deleted;
  }

  async exists(key: string): Promise<boolean> {
    return this.#readLiveEntry(key) !== null;
  }

  async incr(key: string): Promise<number> {
    const entry = this.#readLiveEntry(key);
    const current = entry === null ? 0 : Number(entry.value);
    const next = current + 1;

    this.#store.set(key, {
      value: String(next),
      expiresAtMs: entry === null ? null : entry.expiresAtMs,
    });

    return next;
  }

  async expire(key: string, seconds: number): Promise<number> {
    const entry = this.#readLiveEntry(key);

    if (entry === null) {
      return 0;
    }

    this.#store.set(key, {
      value: entry.value,
      expiresAtMs: this.#clock.nowMs() + seconds * 1000,
    });

    return 1;
  }

  async ttl(key: string): Promise<number> {
    const entry = this.#readLiveEntry(key);

    if (entry === null) {
      return -2;
    }

    if (entry.expiresAtMs === null) {
      return -1;
    }

    return Math.max(1, Math.ceil((entry.expiresAtMs - this.#clock.nowMs()) / 1000));
  }

  #readLiveEntry(key: string): { value: string; expiresAtMs: number | null } | null {
    const entry = this.#store.get(key);

    if (entry === undefined) {
      return null;
    }

    if (entry.expiresAtMs !== null && entry.expiresAtMs <= this.#clock.nowMs()) {
      this.#store.delete(key);

      return null;
    }

    return entry;
  }
}

describe("Native Bun.RedisClient adapters contract suite", () => {
  test("RedisHealthProbe reports healthy PONG and flags unexpected replies", async () => {
    const driver = new FakeRedisCommandDriver(new ManualClock());
    const probe = new RedisHealthProbe("redis-cache", driver);

    expect((await probe.checkHealth()).ok).toBe(true);

    driver.pingReply = "LOADING";
    expect((await probe.checkHealth()).ok).toBe(false);
  });

  test("RedisKeyValueCache writes with TTL, reads Option values, and removes keys", async () => {
    const clock = new ManualClock();
    const cache = new RedisKeyValueCache(new FakeRedisCommandDriver(clock), "otaku");

    await cache.writeString({ key: "price:sol", value: "185.40", ttlSeconds: 10 });
    expect(await cache.readString("price:sol")).toEqual({ present: true, value: "185.40" });

    clock.advanceByMs(11_000);
    expect(await cache.readString("price:sol")).toEqual({ present: false });

    await cache.writeString({ key: "price:jup", value: "1.12", ttlSeconds: 30 });
    await cache.remove("price:jup");
    expect(await cache.readString("price:jup")).toEqual({ present: false });
  });

  test("RedisFixedWindowRateLimiter enforces request ceilings and resets after window expiry", async () => {
    const clock = new ManualClock();
    const limiter = new RedisFixedWindowRateLimiter(new FakeRedisCommandDriver(clock));
    const policy = { scopeKey: "ip:1.2.3.4", maxRequests: 2, windowSeconds: 60 };

    expect((await limiter.consume(policy)).allowed).toBe(true);
    expect((await limiter.consume(policy)).allowed).toBe(true);

    const blocked = await limiter.consume(policy);

    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);

    clock.advanceByMs(61_000);
    expect((await limiter.consume(policy)).allowed).toBe(true);
  });

  test("RedisIdempotencyStore claims with NX, detects in-flight and payload-mismatch conflicts, replays completed responses, and releases", async () => {
    const clock = new ManualClock();
    const store = new RedisIdempotencyStore(new FakeRedisCommandDriver(clock));
    const claimA = { scopeKey: "swap", idempotencyKey: "key-1", payloadHash: "hash-a" };
    const claimB = { scopeKey: "swap", idempotencyKey: "key-1", payloadHash: "hash-b" };

    expect(await store.claim(claimA)).toEqual({ status: "claimed" });
    expect(await store.claim(claimA)).toEqual({ status: "in_progress" });
    expect(await store.claim(claimB)).toEqual({ status: "payload_mismatch" });

    await store.complete({
      scopeKey: "swap",
      idempotencyKey: "key-1",
      payloadHash: "hash-a",
      response: { statusCode: 200, jsonBody: '{"success":true}' },
      ttlSeconds: 86_400,
    });

    expect(await store.claim(claimA)).toEqual({
      status: "completed",
      response: { statusCode: 200, jsonBody: '{"success":true}' },
    });
    expect(await store.claim(claimB)).toEqual({ status: "payload_mismatch" });

    await store.release("swap", "key-1");
    expect(await store.claim(claimA)).toEqual({ status: "claimed" });
  });

  test("RedisChallengeNonceStore consumes nonces atomically via GETDEL and RedisAccessTokenRevocationStore tracks JTIs", async () => {
    const clock = new ManualClock();
    const driver = new FakeRedisCommandDriver(clock);
    const nonceStore = new RedisChallengeNonceStore(driver);
    const revocationStore = new RedisAccessTokenRevocationStore(driver);
    const pubKey = encodeBase58(new Uint8Array(32).fill(9));

    await nonceStore.saveChallenge(
      {
        nonce: "0123456789abcdef0123456789abcdef",
        publicKey: pubKey,
        timestamp: clock.nowMs(),
        expiresAtIso: new Date(clock.nowMs() + 300_000).toISOString(),
        message: "Sign in to Otaku Wallet.",
      },
      300,
    );

    const firstConsume = await nonceStore.consumeChallenge("0123456789abcdef0123456789abcdef");
    const secondConsume = await nonceStore.consumeChallenge("0123456789abcdef0123456789abcdef");

    expect(firstConsume.present).toBe(true);
    expect(secondConsume.present).toBe(false);

    expect(await revocationStore.isTokenRevoked("jti-abc")).toBe(false);
    await revocationStore.revokeTokenId("jti-abc", 60);
    expect(await revocationStore.isTokenRevoked("jti-abc")).toBe(true);

    clock.advanceByMs(61_000);
    expect(await revocationStore.isTokenRevoked("jti-abc")).toBe(false);
  });
});
