import { z } from "zod";

import type {
  IdempotencyClaimInput,
  IdempotencyClaimOutcome,
  IdempotencyCompleteInput,
  IdempotencyStore,
} from "@/domain/shared/ports.ts";
import type { RedisCommandDriver } from "@/infrastructure/redis/redisDriver.ts";

const IN_PROGRESS_TTL_SECONDS = 60;

const storedRecordSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("in_progress"),
    payloadHash: z.string().min(1),
  }),
  z.object({
    state: z.literal("completed"),
    payloadHash: z.string().min(1),
    statusCode: z.number().int().min(100).max(599),
    jsonBody: z.string(),
  }),
]);

function formatIdempotencyKey(scopeKey: string, idempotencyKey: string): string {
  return `idem:${scopeKey}:${idempotencyKey}`;
}

export class RedisIdempotencyStore implements IdempotencyStore {
  readonly #redis: RedisCommandDriver;

  constructor(redis: RedisCommandDriver) {
    this.#redis = redis;
  }

  async claim(input: IdempotencyClaimInput): Promise<IdempotencyClaimOutcome> {
    const key = formatIdempotencyKey(input.scopeKey, input.idempotencyKey);

    const inProgressValue = JSON.stringify({
      state: "in_progress",
      payloadHash: input.payloadHash,
    });

    const acquired = await this.#redis.set(
      key,
      inProgressValue,
      "EX",
      String(IN_PROGRESS_TTL_SECONDS),
      "NX",
    );

    if (acquired === "OK") {
      return { status: "claimed" };
    }

    const existingRaw = await this.#redis.get(key);

    if (existingRaw === null) {
      const retryAcquire = await this.#redis.set(
        key,
        inProgressValue,
        "EX",
        String(IN_PROGRESS_TTL_SECONDS),
        "NX",
      );

      if (retryAcquire === "OK") {
        return { status: "claimed" };
      }

      return { status: "in_progress" };
    }

    try {
      const parsed = storedRecordSchema.safeParse(JSON.parse(existingRaw));

      if (!parsed.success) {
        return { status: "in_progress" };
      }

      if (parsed.data.payloadHash !== input.payloadHash) {
        return { status: "payload_mismatch" };
      }

      if (parsed.data.state === "in_progress") {
        return { status: "in_progress" };
      }

      return {
        status: "completed",
        response: {
          statusCode: parsed.data.statusCode,
          jsonBody: parsed.data.jsonBody,
        },
      };
    } catch {
      return { status: "in_progress" };
    }
  }

  async complete(input: IdempotencyCompleteInput): Promise<void> {
    const key = formatIdempotencyKey(input.scopeKey, input.idempotencyKey);

    const serialized = JSON.stringify({
      state: "completed",
      payloadHash: input.payloadHash,
      statusCode: input.response.statusCode,
      jsonBody: input.response.jsonBody,
    });

    await this.#redis.set(
      key,
      serialized,
      "EX",
      Math.max(1, Math.floor(input.ttlSeconds)),
    );
  }

  async release(scopeKey: string, idempotencyKey: string): Promise<void> {
    const key = formatIdempotencyKey(scopeKey, idempotencyKey);

    await this.#redis.del(key);
  }
}
