import type { Option } from "@/shared/result.ts";

export interface Clock {
  nowMs(): number;
  nowDate(): Date;
}

export class SystemClock implements Clock {
  nowMs(): number {
    return Date.now();
  }

  nowDate(): Date {
    return new Date();
  }
}

export interface CacheWriteEntry {
  readonly key: string;
  readonly value: string;
  readonly ttlSeconds: number;
}

export interface KeyValueCache {
  readString(key: string): Promise<Option<string>>;
  writeString(entry: CacheWriteEntry): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface RateLimitPolicy {
  readonly scopeKey: string;
  readonly maxRequests: number;
  readonly windowSeconds: number;
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterSeconds: number;
}

export interface RateLimiter {
  consume(policy: RateLimitPolicy): Promise<RateLimitDecision>;
}

export interface CachedIdempotentResponse {
  readonly statusCode: number;
  readonly jsonBody: string;
}

export interface IdempotencyClaimInput {
  readonly scopeKey: string;
  readonly idempotencyKey: string;
  readonly payloadHash: string;
}

export type IdempotencyClaimOutcome =
  | { readonly status: "claimed" }
  | { readonly status: "in_progress" }
  | { readonly status: "payload_mismatch" }
  | { readonly status: "completed"; readonly response: CachedIdempotentResponse };

export interface IdempotencyCompleteInput {
  readonly scopeKey: string;
  readonly idempotencyKey: string;
  readonly payloadHash: string;
  readonly response: CachedIdempotentResponse;
  readonly ttlSeconds: number;
}

export interface IdempotencyStore {
  claim(input: IdempotencyClaimInput): Promise<IdempotencyClaimOutcome>;
  complete(input: IdempotencyCompleteInput): Promise<void>;
  release(scopeKey: string, idempotencyKey: string): Promise<void>;
}
