import type { RedisClient } from "bun";
import { z } from "zod";

import type { MemoryExtractionJob, MemoryExtractionQueue } from "@/domain/ai/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";

export const MEMORY_EXTRACTION_STREAM_KEY = "stream:ai:memory_extract";

export const MEMORY_EXTRACTION_CONSUMER_GROUP = "otaku-memory-workers";

const memoryJobSchema = z.object({
  walletId: z.string().min(1),
  chatId: z.string().min(1),
  userText: z.string().min(1).max(4_000),
  assistantText: z.string().min(1).max(4_000),
  occurredAtIso: z.string().min(1),
});

export interface StreamMemoryEnvelope {
  readonly messageId: string;
  readonly job: MemoryExtractionJob;
}

const xreadgroupEntrySchema = z.tuple([z.string(), z.array(z.string())]);

const xreadgroupStreamSchema = z.tuple([z.string(), z.array(xreadgroupEntrySchema)]);

const xreadgroupReplySchema = z.union([
  z.null(),
  z.array(xreadgroupStreamSchema),
  z.record(z.string(), z.array(xreadgroupEntrySchema)),
]);

function extractPayloadField(fields: readonly string[]): string | undefined {
  for (let idx = 0; idx + 1 < fields.length; idx += 2) {
    if (fields[idx] === "payload") {
      return fields[idx + 1];
    }
  }

  return undefined;
}

export class RedisStreamMemoryExtractionQueue implements MemoryExtractionQueue {
  readonly #redis: RedisClient;
  readonly #logger: Logger;

  constructor(redis: RedisClient, logger: Logger) {
    this.#redis = redis;
    this.#logger = logger;
  }

  async enqueue(job: MemoryExtractionJob): Promise<void> {
    try {
      await this.#redis.send("XADD", [
        MEMORY_EXTRACTION_STREAM_KEY,
        "MAXLEN",
        "~",
        "5000",
        "*",
        "payload",
        JSON.stringify({
          walletId: job.walletId,
          chatId: job.chatId,
          userText: job.userText.slice(0, 4_000),
          assistantText: job.assistantText.slice(0, 4_000),
          occurredAtIso: job.occurredAtIso,
        }),
      ]);
    } catch (error) {
      this.#logger.warn({
        event: "memory_queue.enqueue_failed",
        detail: `walletId=${job.walletId} ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  async ensureConsumerGroup(): Promise<void> {
    try {
      await this.#redis.send("XGROUP", [
        "CREATE",
        MEMORY_EXTRACTION_STREAM_KEY,
        MEMORY_EXTRACTION_CONSUMER_GROUP,
        "$",
        "MKSTREAM",
      ]);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);

      if (msg.includes("BUSYGROUP")) {
        return;
      }

      this.#logger.error({
        event: "memory_queue.group_init_failed",
        detail: msg,
      });
    }
  }

  async readNextBatch(
    consumerName: string,
    count = 10,
    blockMs = 2_000,
  ): Promise<readonly StreamMemoryEnvelope[]> {
    try {
      const raw = await this.#redis.send("XREADGROUP", [
        "GROUP",
        MEMORY_EXTRACTION_CONSUMER_GROUP,
        consumerName,
        "COUNT",
        String(count),
        "BLOCK",
        String(blockMs),
        "STREAMS",
        MEMORY_EXTRACTION_STREAM_KEY,
        ">",
      ]);

      const parsed = xreadgroupReplySchema.safeParse(raw);

      if (!parsed.success || parsed.data === null) {
        return [];
      }

      const entries: readonly (readonly [string, readonly string[]])[] = Array.isArray(parsed.data)
        ? (parsed.data[0]?.[1] ?? [])
        : (parsed.data[MEMORY_EXTRACTION_STREAM_KEY] ?? []);

      const envelopes: StreamMemoryEnvelope[] = [];

      for (const [messageId, fields] of entries) {
        const rawPayload = extractPayloadField(fields);

        if (rawPayload === undefined) {
          await this.acknowledge(messageId);
          continue;
        }

        try {
          const decoded = memoryJobSchema.safeParse(JSON.parse(rawPayload));

          if (decoded.success) {
            envelopes.push({ messageId, job: decoded.data });
          } else {
            await this.acknowledge(messageId);
          }
        } catch {
          await this.acknowledge(messageId);
        }
      }

      return envelopes;
    } catch (error) {
      this.#logger.warn({
        event: "memory_queue.read_failed",
        detail: error instanceof Error ? error.message : String(error),
      });

      return [];
    }
  }

  async acknowledge(messageId: string): Promise<void> {
    try {
      await this.#redis.send("XACK", [
        MEMORY_EXTRACTION_STREAM_KEY,
        MEMORY_EXTRACTION_CONSUMER_GROUP,
        messageId,
      ]);
    } catch (error) {
      this.#logger.warn({
        event: "memory_queue.ack_failed",
        detail: `messageId=${messageId} ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
}
