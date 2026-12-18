import type { RedisClient } from "bun";
import { z } from "zod";

import type {
  AgentSignalJob,
  AgentSignalQueue,
  StreamAgentSignalEnvelope,
} from "@/domain/agents/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { jsonObjectSchema } from "@/shared/json.ts";

export const AGENT_SIGNAL_STREAM_KEY = "stream:agents:signals";

export const AGENT_SIGNAL_CONSUMER_GROUP = "otaku-agent-runners";

const agentSignalJobSchema = z.object({
  signalId: z.string().min(1),
  agentId: z.string().min(1),
  ownerWalletId: z.string().min(1),
  type: z.enum([
    "AGENT_BOOT",
    "WALLET_ACTIVITY",
    "TWITTER_POST",
    "USER_MESSAGE",
    "MANUAL_PROMPT",
    "CORRECTION",
    "STOP",
    "RESUME",
  ]),
  summary: z.string().max(1_000),
  payload: jsonObjectSchema,
  createdAtMs: z.number(),
});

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

export class RedisStreamAgentSignalQueue implements AgentSignalQueue {
  readonly #redis: RedisClient;
  readonly #logger: Logger;

  constructor(redis: RedisClient, logger: Logger) {
    this.#redis = redis;
    this.#logger = logger;
  }

  async enqueue(job: AgentSignalJob): Promise<void> {
    try {
      await this.#redis.send("XADD", [
        AGENT_SIGNAL_STREAM_KEY,
        "MAXLEN",
        "~",
        "20000",
        "*",
        "payload",
        JSON.stringify(job),
      ]);
    } catch (error) {
      this.#logger.error({
        event: "agent_queue.enqueue_failed",
        detail: `agentId=${job.agentId} ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  async ensureConsumerGroup(): Promise<void> {
    try {
      await this.#redis.send("XGROUP", [
        "CREATE",
        AGENT_SIGNAL_STREAM_KEY,
        AGENT_SIGNAL_CONSUMER_GROUP,
        "$",
        "MKSTREAM",
      ]);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);

      if (msg.includes("BUSYGROUP")) {
        return;
      }

      this.#logger.error({
        event: "agent_queue.group_init_failed",
        detail: msg,
      });
    }
  }

  async readNextBatch(
    consumerName: string,
    count = 15,
    blockMs = 2_000,
  ): Promise<readonly StreamAgentSignalEnvelope[]> {
    try {
      const raw = await this.#redis.send("XREADGROUP", [
        "GROUP",
        AGENT_SIGNAL_CONSUMER_GROUP,
        consumerName,
        "COUNT",
        String(count),
        "BLOCK",
        String(blockMs),
        "STREAMS",
        AGENT_SIGNAL_STREAM_KEY,
        ">",
      ]);

      const parsed = xreadgroupReplySchema.safeParse(raw);

      if (!parsed.success || parsed.data === null) {
        return [];
      }

      const entries: readonly (readonly [string, readonly string[]])[] = Array.isArray(parsed.data)
        ? (parsed.data[0]?.[1] ?? [])
        : (parsed.data[AGENT_SIGNAL_STREAM_KEY] ?? []);

      const envelopes: StreamAgentSignalEnvelope[] = [];

      for (const [messageId, fields] of entries) {
        const rawPayload = extractPayloadField(fields);

        if (rawPayload === undefined) {
          await this.acknowledge(messageId);
          continue;
        }

        try {
          const decoded = agentSignalJobSchema.safeParse(JSON.parse(rawPayload));

          if (!decoded.success) {
            this.#logger.warn({
              event: "agent_queue.invalid_job_dropped",
              detail: `messageId=${messageId}`,
            });
            await this.acknowledge(messageId);
            continue;
          }

          envelopes.push({
            messageId,
            job: decoded.data,
          });
        } catch {
          await this.acknowledge(messageId);
        }
      }

      return envelopes;
    } catch (error) {
      this.#logger.warn({
        event: "agent_queue.read_failed",
        detail: error instanceof Error ? error.message : String(error),
      });

      return [];
    }
  }

  async acknowledge(messageId: string): Promise<void> {
    try {
      await this.#redis.send("XACK", [
        AGENT_SIGNAL_STREAM_KEY,
        AGENT_SIGNAL_CONSUMER_GROUP,
        messageId,
      ]);
    } catch (error) {
      this.#logger.warn({
        event: "agent_queue.ack_failed",
        detail: `messageId=${messageId} ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
}
