import type {
  CacheWriteEntry,
  Clock,
  IdempotencyClaimInput,
  IdempotencyClaimOutcome,
  IdempotencyCompleteInput,
  IdempotencyStore,
  KeyValueCache,
  RateLimitDecision,
  RateLimiter,
  RateLimitPolicy,
} from "@/domain/shared/ports.ts";
import { none, some, type Option } from "@/shared/result.ts";

export class ManualClock implements Clock {
  #currentMs: number;

  constructor(initialMs = Date.now()) {
    this.#currentMs = initialMs;
  }

  nowMs(): number {
    return this.#currentMs;
  }

  nowDate(): Date {
    return new Date(this.#currentMs);
  }

  advanceByMs(deltaMs: number): void {
    this.#currentMs += deltaMs;
  }
}

interface ExpiringValue<TValue> {
  readonly value: TValue;
  readonly expiresAtMs: number;
}

export class InMemoryKeyValueCache implements KeyValueCache {
  readonly #clock: Clock;
  readonly #entries = new Map<string, ExpiringValue<string>>();

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  async readString(key: string): Promise<Option<string>> {
    const entry = this.#entries.get(key);

    if (entry === undefined) {
      return none();
    }

    if (entry.expiresAtMs <= this.#clock.nowMs()) {
      this.#entries.delete(key);

      return none();
    }

    return some(entry.value);
  }

  async writeString(entry: CacheWriteEntry): Promise<void> {
    this.#entries.set(entry.key, {
      value: entry.value,
      expiresAtMs: this.#clock.nowMs() + entry.ttlSeconds * 1000,
    });
  }

  async remove(key: string): Promise<void> {
    this.#entries.delete(key);
  }
}

export class InMemoryRateLimiter implements RateLimiter {
  readonly #clock: Clock;
  readonly #windows = new Map<string, { count: number; expiresAtMs: number }>();

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  async consume(policy: RateLimitPolicy): Promise<RateLimitDecision> {
    const now = this.#clock.nowMs();
    const existing = this.#windows.get(policy.scopeKey);

    if (existing === undefined || existing.expiresAtMs <= now) {
      const expiresAtMs = now + policy.windowSeconds * 1000;

      this.#windows.set(policy.scopeKey, { count: 1, expiresAtMs });

      return {
        allowed: 1 <= policy.maxRequests,
        remaining: Math.max(0, policy.maxRequests - 1),
        retryAfterSeconds: policy.windowSeconds,
      };
    }

    const nextCount = existing.count + 1;

    existing.count = nextCount;

    const retryAfterSeconds = Math.max(1, Math.ceil((existing.expiresAtMs - now) / 1000));

    return {
      allowed: nextCount <= policy.maxRequests,
      remaining: Math.max(0, policy.maxRequests - nextCount),
      retryAfterSeconds,
    };
  }
}

type StoredMemoryIdempotency =
  | {
      readonly state: "in_progress";
      readonly payloadHash: string;
      readonly expiresAtMs: number;
    }
  | {
      readonly state: "completed";
      readonly payloadHash: string;
      readonly statusCode: number;
      readonly jsonBody: string;
      readonly expiresAtMs: number;
    };

export class InMemoryIdempotencyStore implements IdempotencyStore {
  readonly #clock: Clock;
  readonly #records = new Map<string, StoredMemoryIdempotency>();

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  async claim(input: IdempotencyClaimInput): Promise<IdempotencyClaimOutcome> {
    const compositeKey = `${input.scopeKey}:${input.idempotencyKey}`;
    const now = this.#clock.nowMs();
    const current = this.#records.get(compositeKey);

    if (current === undefined || current.expiresAtMs <= now) {
      this.#records.set(compositeKey, {
        state: "in_progress",
        payloadHash: input.payloadHash,
        expiresAtMs: now + 60_000,
      });

      return { status: "claimed" };
    }

    if (current.payloadHash !== input.payloadHash) {
      return { status: "payload_mismatch" };
    }

    if (current.state === "in_progress") {
      return { status: "in_progress" };
    }

    return {
      status: "completed",
      response: {
        statusCode: current.statusCode,
        jsonBody: current.jsonBody,
      },
    };
  }

  async complete(input: IdempotencyCompleteInput): Promise<void> {
    const compositeKey = `${input.scopeKey}:${input.idempotencyKey}`;

    this.#records.set(compositeKey, {
      state: "completed",
      payloadHash: input.payloadHash,
      statusCode: input.response.statusCode,
      jsonBody: input.response.jsonBody,
      expiresAtMs: this.#clock.nowMs() + input.ttlSeconds * 1000,
    });
  }

  async release(scopeKey: string, idempotencyKey: string): Promise<void> {
    const compositeKey = `${scopeKey}:${idempotencyKey}`;

    this.#records.delete(compositeKey);
  }
}
