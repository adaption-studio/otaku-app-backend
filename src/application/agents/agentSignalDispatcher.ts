import type {
  AgentSignalJob,
  AgentSignalQueue,
  StreamAgentSignalEnvelope,
} from "@/domain/agents/ports.ts";
import type { Clock } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";

export interface SignalProcessingResult {
  readonly processed: boolean;
  readonly retryable: boolean;
  readonly reason: string;
  readonly cardType: string;
  readonly stepsUsed: number;
}

export interface AgentSignalProcessor {
  processSignal(job: AgentSignalJob): Promise<SignalProcessingResult>;
}

export interface AgentSignalDispatcherDependencies {
  readonly signalQueue: AgentSignalQueue;
  readonly processor: AgentSignalProcessor;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly maxConcurrentAgents?: number | undefined;
  readonly defaultMaxAttempts?: number | undefined;
  readonly stalePendingMinIdleMs?: number | undefined;
}

export interface SignalDispatchSummary {
  readonly received: number;
  readonly acked: number;
  readonly retried: number;
  readonly deadLettered: number;
}

const DEFAULT_MAX_CONCURRENT_AGENTS = 5;

const DEFAULT_MAX_ATTEMPTS = 3;

const DEFAULT_STALE_MIN_IDLE_MS = 60_000;

export class AgentSignalDispatcher {
  readonly #signalQueue: AgentSignalQueue;
  readonly #processor: AgentSignalProcessor;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #maxConcurrentAgents: number;
  readonly #defaultMaxAttempts: number;
  readonly #staleMinIdleMs: number;

  constructor(deps: AgentSignalDispatcherDependencies) {
    this.#signalQueue = deps.signalQueue;
    this.#processor = deps.processor;
    this.#clock = deps.clock;
    this.#logger = deps.logger;
    this.#maxConcurrentAgents = Math.max(
      1,
      Math.min(16, deps.maxConcurrentAgents ?? DEFAULT_MAX_CONCURRENT_AGENTS),
    );
    this.#defaultMaxAttempts = Math.max(1, deps.defaultMaxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    this.#staleMinIdleMs = Math.max(5_000, deps.stalePendingMinIdleMs ?? DEFAULT_STALE_MIN_IDLE_MS);
  }

  async dispatchBatch(
    batch: readonly StreamAgentSignalEnvelope[],
  ): Promise<SignalDispatchSummary> {
    if (batch.length === 0) {
      return { received: 0, acked: 0, retried: 0, deadLettered: 0 };
    }

    // Group signals by agentId so each CDP wallet's state transitions execute strictly serially,
    // while independent agents run concurrently up to maxConcurrentAgents.
    const queuesByAgent = new Map<string, StreamAgentSignalEnvelope[]>();

    for (const envelope of batch) {
      const list = queuesByAgent.get(envelope.job.agentId) ?? [];

      list.push(envelope);
      queuesByAgent.set(envelope.job.agentId, list);
    }

    const agentGroups = [...queuesByAgent.values()];
    const workerCount = Math.min(this.#maxConcurrentAgents, agentGroups.length);

    let nextGroupIndex = 0;
    let acked = 0;
    let retried = 0;
    let deadLettered = 0;

    const runWorker = async (): Promise<void> => {
      for (;;) {
        const index = nextGroupIndex;

        nextGroupIndex += 1;

        const group = agentGroups[index];

        if (group === undefined) {
          return;
        }

        for (const envelope of group) {
          const outcome = await this.#processOneEnvelope(envelope);

          acked += 1;

          if (outcome === "retried") {
            retried += 1;
          } else if (outcome === "dlq") {
            deadLettered += 1;
          }
        }
      }
    };

    const workers: Promise<void>[] = [];

    for (let idx = 0; idx < workerCount; idx += 1) {
      workers.push(runWorker());
    }

    await Promise.all(workers);

    return {
      received: batch.length,
      acked,
      retried,
      deadLettered,
    };
  }

  async recoverStalePending(
    consumerName: string,
    count = 10,
  ): Promise<SignalDispatchSummary> {
    const claimed = await this.#signalQueue.claimStalePending(
      consumerName,
      this.#staleMinIdleMs,
      count,
    );

    if (claimed.length === 0) {
      return { received: 0, acked: 0, retried: 0, deadLettered: 0 };
    }

    return this.dispatchBatch(claimed);
  }

  async #processOneEnvelope(
    envelope: StreamAgentSignalEnvelope,
  ): Promise<"completed" | "retried" | "dlq"> {
    const startedMs = this.#clock.nowMs();
    const attempt = envelope.job.attempt ?? 1;
    const maxAttempts = envelope.job.maxAttempts ?? this.#defaultMaxAttempts;
    const queueLagMs = Math.max(0, startedMs - envelope.job.createdAtMs);

    const result = await this.#processor.processSignal(envelope.job);
    const durationMs = Math.max(0, this.#clock.nowMs() - startedMs);

    if (result.processed || !result.retryable) {
      await this.#signalQueue.acknowledge(envelope.messageId);

      this.#logger.info({
        event: "worker.agent_signal_dispatched",
        durationMs,
        context: {
          agentId: envelope.job.agentId,
          signalId: envelope.job.signalId,
          signalType: envelope.job.type,
          attempt,
          queueLagMs,
          processed: result.processed,
          reason: result.reason,
          cardType: result.cardType,
          stepsUsed: result.stepsUsed,
        },
      });

      return "completed";
    }

    if (attempt < maxAttempts) {
      await this.#signalQueue.requeueForRetry(envelope.job, result.reason);
      await this.#signalQueue.acknowledge(envelope.messageId);

      this.#logger.warn({
        event: "worker.agent_signal_retried",
        durationMs,
        context: {
          agentId: envelope.job.agentId,
          signalId: envelope.job.signalId,
          signalType: envelope.job.type,
          attempt,
          maxAttempts,
          queueLagMs,
          reason: result.reason,
        },
      });

      return "retried";
    }

    await this.#signalQueue.moveToDeadLetter(envelope.job, result.reason);
    await this.#signalQueue.acknowledge(envelope.messageId);

    this.#logger.error({
      event: "worker.agent_signal_dead_lettered",
      durationMs,
      context: {
        agentId: envelope.job.agentId,
        signalId: envelope.job.signalId,
        signalType: envelope.job.type,
        attempts: attempt,
        queueLagMs,
        reason: result.reason,
      },
    });

    return "dlq";
  }
}
