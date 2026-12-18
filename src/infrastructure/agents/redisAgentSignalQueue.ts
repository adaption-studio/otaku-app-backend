import type { RedisClient } from "bun";
import { z } from "zod";

import type {
  AgentSignalJob,
  AgentSignalQueue,
  StreamAgentSignalEnvelope,
} from "@/domain/agents/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { jsonObjectSchema, jsonValueSchema } from "@/shared/json.ts";

export const AGENT_SIGNAL_STREAM_KEY = "stream:agents:signals";

export const AGENT_SIGNAL_DLQ_STREAM_KEY = "stream:agents:signals:dlq";

export const AGENT_SIGNAL_CONSUMER_GROUP = "otaku-agent-runners";

const MAX_ACTIVE_STREAM_LEN = "20000";

const MAX_DLQ_STREAM_LEN = "5000";

const agentSignalJobSchema = z.object({
  signalId: z.string().min(1),
  agentId: z.string().min(1),
  ownerWalletId: z.string().min(1),
  type: z.enum([
    "AGENT_BOOT",
    "WALLET_ACTIVITY",
    "TWITTER_POST",
    "STRATEGY_HEARTBEAT",
    "PRICE_TRIGGER",
    "TRADE_POSTMORTEM",
    "USER_MESSAGE",
    "MANUAL_PROMPT",
    "CORRECTION",
    "STOP",
    "RESUME",
  ]),
  summary: z.string().max(1_000),
  payload: jsonObjectSchema,
  createdAtMs: z.number(),
  attempt: z.number().int().min(1).optional(),
  maxAttempts: z.number().int().min(1).optional(),
  lastError: z.string().max(500).optional(),
});

const xreadgroupEntrySchema = z.tuple([z.string(), z.array(z.string())]);

const xreadgroupStreamSchema = z.tuple([z.string(), z.array(xreadgroupEntrySchema)]);

const xreadgroupReplySchema = z.union([
  z.null(),
  z.array(xreadgroupStreamSchema),
  z.record(z.string(), z.array(xreadgroupEntrySchema)),
]);

const xautoclaimReplySchema = z.array(jsonValueSchema).min(2);

const xautoclaimEntriesSchema = z.array(xreadgroupEntrySchema);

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
    const normalizedJob: AgentSignalJob = {
      ...job,
      attempt: job.attempt ?? 1,
      maxAttempts: job.maxAttempts ?? 3,
    };

    try {
      await this.#redis.send("XADD", [
        AGENT_SIGNAL_STREAM_KEY,
        "MAXLEN",
        "~",
        MAX_ACTIVE_STREAM_LEN,
        "*",
        "payload",
        JSON.stringify(normalizedJob),
      ]);
    } catch (error) {
      this.#logger.error({
        event: "agent_queue.enqueue_failed",
        context: {
          agentId: job.agentId,
          signalId: job.signalId,
          signalType: job.type,
        },
        detail: error instanceof Error ? error.message : String(error),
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

      return this.#decodeStreamEntries(entries);
    } catch (error) {
      this.#logger.warn({
        event: "agent_queue.read_failed",
        detail: error instanceof Error ? error.message : String(error),
      });

      return [];
    }
  }

  async claimStalePending(
    consumerName: string,
    minIdleMs: number,
    count = 10,
  ): Promise<readonly StreamAgentSignalEnvelope[]> {
    try {
      const raw = await this.#redis.send("XAUTOCLAIM", [
        AGENT_SIGNAL_STREAM_KEY,
        AGENT_SIGNAL_CONSUMER_GROUP,
        consumerName,
        String(Math.max(1_000, Math.trunc(minIdleMs))),
        "0-0",
        "COUNT",
        String(Math.max(1, Math.min(50, Math.trunc(count)))),
      ]);

      const outer = xautoclaimReplySchema.safeParse(raw);

      if (!outer.success) {
        return [];
      }

      const entriesParsed = xautoclaimEntriesSchema.safeParse(outer.data[1]);

      if (!entriesParsed.success || entriesParsed.data.length === 0) {
        return [];
      }

      const envelopes = await this.#decodeStreamEntries(entriesParsed.data);

      if (envelopes.length > 0) {
        this.#logger.warn({
          event: "agent_queue.stale_pending_claimed",
          context: {
            consumerName,
            claimedCount: envelopes.length,
          },
        });
      }

      return envelopes;
    } catch (error) {
      this.#logger.warn({
        event: "agent_queue.claim_failed",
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
        context: { messageId },
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async requeueForRetry(job: AgentSignalJob, errorReason: string): Promise<void> {
    const nextAttempt = (job.attempt ?? 1) + 1;

    await this.enqueue({
      ...job,
      attempt: nextAttempt,
      lastError: errorReason.slice(0, 400),
    });

    this.#logger.warn({
      event: "agent_queue.requeued_for_retry",
      context: {
        agentId: job.agentId,
        signalId: job.signalId,
        signalType: job.type,
        nextAttempt,
        maxAttempts: job.maxAttempts ?? 3,
      },
      detail: errorReason.slice(0, 200),
    });
  }

  async moveToDeadLetter(job: AgentSignalJob, errorReason: string): Promise<void> {
    const deadLetterRecord: AgentSignalJob = {
      ...job,
      lastError: errorReason.slice(0, 400),
    };

    try {
      await this.#redis.send("XADD", [
        AGENT_SIGNAL_DLQ_STREAM_KEY,
        "MAXLEN",
        "~",
        MAX_DLQ_STREAM_LEN,
        "*",
        "payload",
        JSON.stringify(deadLetterRecord),
      ]);

      this.#logger.error({
        event: "agent_queue.moved_to_dlq",
        context: {
          agentId: job.agentId,
          signalId: job.signalId,
          signalType: job.type,
          attempts: job.attempt ?? 1,
        },
        detail: errorReason.slice(0, 200),
      });
    } catch (error) {
      this.#logger.error({
        event: "agent_queue.dlq_write_failed",
        context: { agentId: job.agentId, signalId: job.signalId },
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async #decodeStreamEntries(
    entries: readonly (readonly [string, readonly string[]])[],
  ): Promise<readonly StreamAgentSignalEnvelope[]> {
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
            context: { messageId },
          });
          await this.acknowledge(messageId);
          continue;
        }

        envelopes.push({
          messageId,
          job: decoded.data,
        });
      } catch {
        this.#logger.warn({
          event: "agent_queue.malformed_json_dropped",
          context: { messageId },
        });
        await this.acknowledge(messageId);
      }
    }

    return envelopes;
  }
}
