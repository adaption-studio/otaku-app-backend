import type { RedisClient } from "bun";
import { z } from "zod";

import type { PushNotificationJob, PushNotificationQueue } from "@/domain/push/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";

export const PUSH_NOTIFICATION_STREAM_KEY = "stream:push:notifications";

export const PUSH_NOTIFICATION_CONSUMER_GROUP = "otaku-push-workers";

const pushJobSchema = z.object({
  walletId: z.string().min(1),
  title: z.string().min(1).max(120),
  body: z.string().min(1).max(512),
  eventType: z.string().min(1).max(64),
  signature: z.string().optional(),
});

export interface StreamPushEnvelope {
  readonly messageId: string;
  readonly job: PushNotificationJob;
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

export class RedisStreamPushNotificationQueue implements PushNotificationQueue {
  readonly #redis: RedisClient;
  readonly #logger: Logger;

  constructor(redis: RedisClient, logger: Logger) {
    this.#redis = redis;
    this.#logger = logger;
  }

  async enqueue(job: PushNotificationJob): Promise<void> {
    try {
      await this.#redis.send("XADD", [
        PUSH_NOTIFICATION_STREAM_KEY,
        "MAXLEN",
        "~",
        "10000",
        "*",
        "payload",
        JSON.stringify(job),
      ]);
    } catch (error) {
      this.#logger.error({
        event: "push_queue.enqueue_failed",
        detail: `walletId=${job.walletId} ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  async ensureConsumerGroup(): Promise<void> {
    try {
      await this.#redis.send("XGROUP", [
        "CREATE",
        PUSH_NOTIFICATION_STREAM_KEY,
        PUSH_NOTIFICATION_CONSUMER_GROUP,
        "$",
        "MKSTREAM",
      ]);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);

      if (msg.includes("BUSYGROUP")) {
        return;
      }

      this.#logger.error({
        event: "push_queue.group_init_failed",
        detail: msg,
      });
    }
  }

  async readNextBatch(
    consumerName: string,
    count = 20,
    blockMs = 2_000,
  ): Promise<readonly StreamPushEnvelope[]> {
    try {
      const raw = await this.#redis.send("XREADGROUP", [
        "GROUP",
        PUSH_NOTIFICATION_CONSUMER_GROUP,
        consumerName,
        "COUNT",
        String(count),
        "BLOCK",
        String(blockMs),
        "STREAMS",
        PUSH_NOTIFICATION_STREAM_KEY,
        ">",
      ]);

      const parsed = xreadgroupReplySchema.safeParse(raw);

      if (!parsed.success || parsed.data === null) {
        return [];
      }

      const entries: readonly (readonly [string, readonly string[]])[] = Array.isArray(parsed.data)
        ? (parsed.data[0]?.[1] ?? [])
        : (parsed.data[PUSH_NOTIFICATION_STREAM_KEY] ?? []);

      const envelopes: StreamPushEnvelope[] = [];

      for (const [messageId, fields] of entries) {
        const rawPayload = extractPayloadField(fields);

        if (rawPayload === undefined) {
          await this.acknowledge(messageId);
          continue;
        }

        try {
          const decoded = pushJobSchema.safeParse(JSON.parse(rawPayload));

          if (!decoded.success) {
            this.#logger.warn({
              event: "push_queue.invalid_job_dropped",
              detail: `messageId=${messageId}`,
            });
            await this.acknowledge(messageId);
            continue;
          }

          envelopes.push({ messageId, job: decoded.data });
        } catch (error) {
          this.#logger.warn({
            event: "push_queue.corrupt_job_dropped",
            detail: `messageId=${messageId} ${error instanceof Error ? error.message : String(error)}`,
          });
          await this.acknowledge(messageId);
        }
      }

      return envelopes;
    } catch (error) {
      this.#logger.error({
        event: "push_queue.read_failed",
        detail: error instanceof Error ? error.message : String(error),
      });

      return [];
    }
  }

  async acknowledge(messageId: string): Promise<void> {
    try {
      await this.#redis.send("XACK", [
        PUSH_NOTIFICATION_STREAM_KEY,
        PUSH_NOTIFICATION_CONSUMER_GROUP,
        messageId,
      ]);
    } catch (error) {
      this.#logger.warn({
        event: "push_queue.ack_failed",
        detail: `messageId=${messageId} ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
}
