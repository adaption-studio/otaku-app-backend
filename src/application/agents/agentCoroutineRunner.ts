import { generateText, NoObjectGeneratedError, Output, stepCountIs } from "ai";
import { z } from "zod";

import type {
  AgentSignalProcessor,
  SignalProcessingResult,
} from "@/application/agents/agentSignalDispatcher.ts";
import { createAutonomousAgentTools } from "@/application/agents/createAutonomousAgentTools.ts";
import { containsPotentialSecret } from "@/application/ai/memoryExtractionService.ts";
import type { MarketDiscoveryApplicationService } from "@/application/market/marketUseCases.ts";
import type { PerpsApplicationService } from "@/application/perps/perpsUseCases.ts";
import type { PortfolioApplicationService } from "@/application/portfolio/portfolioUseCases.ts";
import type { PredictionMarketApplicationService } from "@/application/prediction/predictionUseCases.ts";
import type { SwapApplicationService } from "@/application/swap/swapUseCases.ts";
import type { YieldApplicationService } from "@/application/yield/yieldUseCases.ts";
import type {
  AgentRepository,
  AgentSignalJob,
  AgentSignalQueue,
  AgentWalletGateway,
  AutonomousAgent,
} from "@/domain/agents/ports.ts";
import type {
  AgentMemoryGraphRepository,
  AiLanguageModelProvider,
  CryptoNewsAndSocialGateway,
  MemoryExtractionQueue,
  RecalledMemoryFact,
  SolanaTransferBuilder,
  TextEmbeddingGenerator,
  TokenIntelligenceGateway,
} from "@/domain/ai/ports.ts";
import {
  otakuAgentResponseSchema,
  type OtakuAgentResponseContract,
  type OtakuCardContract,
} from "@/domain/ai/schemas.ts";
import type { TransactionHistoryGateway } from "@/domain/portfolio/ports.ts";
import type { PushNotificationQueue } from "@/domain/push/ports.ts";
import type { Clock, KeyValueCache } from "@/domain/shared/ports.ts";
import type { SignedTransactionBroadcaster } from "@/domain/swap/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { jsonValueSchema, type JsonValue } from "@/shared/json.ts";

const MAX_TOOL_STEPS = 5;

const TWITTER_LAST_ID_TTL_SECONDS = 86_400 * 7;

const DEFAULT_HEARTBEAT_MINUTES = 15;

const heartbeatMinutesSchema = z.number().int().min(0).max(1_440);

export interface AgentCoroutineRunnerDependencies {
  readonly agentRepository: AgentRepository;
  readonly walletGateway: AgentWalletGateway;
  readonly signalQueue: AgentSignalQueue;
  readonly modelProvider: AiLanguageModelProvider;
  readonly portfolioService: PortfolioApplicationService;
  readonly marketService: MarketDiscoveryApplicationService;
  readonly tokenIntelligence: TokenIntelligenceGateway;
  readonly swapService: SwapApplicationService;
  readonly transactionBroadcaster: SignedTransactionBroadcaster;
  readonly pushQueue: PushNotificationQueue;
  readonly transferBuilder?: SolanaTransferBuilder | undefined;
  readonly transactionGateway?: TransactionHistoryGateway | undefined;
  readonly newsSocialGateway?: CryptoNewsAndSocialGateway | undefined;
  readonly predictionService?: PredictionMarketApplicationService | undefined;
  readonly perpsService?: PerpsApplicationService | undefined;
  readonly yieldService?: YieldApplicationService | undefined;
  readonly memoryGraph?: AgentMemoryGraphRepository | undefined;
  readonly embeddingGenerator?: TextEmbeddingGenerator | undefined;
  readonly memoryExtractionQueue?: MemoryExtractionQueue | undefined;
  readonly cache: KeyValueCache;
  readonly clock: Clock;
  readonly logger: Logger;
}

export interface TwitterPollSummary {
  readonly polledAgents: number;
  readonly polledHandles: number;
  readonly enqueuedSignals: number;
}

export interface HeartbeatSweepSummary {
  readonly activeAgents: number;
  readonly enqueuedSignals: number;
}

function resolveHeartbeatIntervalMinutes(agent: AutonomousAgent): number {
  const checked = heartbeatMinutesSchema.safeParse(agent.taskConfig["heartbeatMinutes"]);

  return checked.success ? checked.data : DEFAULT_HEARTBEAT_MINUTES;
}

function formatRecalledFactsBlock(facts: readonly RecalledMemoryFact[]): string {
  if (facts.length === 0) {
    return "No prior long-term memories recorded yet.";
  }

  const lines: string[] = [];

  for (const fact of facts) {
    lines.push(`- (${fact.slot} | ${fact.recordedAt}): ${fact.text}`);
  }

  return lines.join("\n");
}

function toStoredCardJson(card: OtakuCardContract): JsonValue {
  return jsonValueSchema.parse(JSON.parse(JSON.stringify(card)));
}

function buildAgentSystemPrompt(
  agent: AutonomousAgent,
  recalledFacts: readonly RecalledMemoryFact[],
): string {
  const watchedWalletsLine =
    agent.watchWallets.length > 0 ? agent.watchWallets.join(", ") : "none configured";

  const watchedTwitterLine =
    agent.watchTwitter.length > 0
      ? agent.watchTwitter.map((handle) => `@${handle}`).join(", ")
      : "none configured";

  return [
    `You are "${agent.name}", an autonomous Solana trading & intelligence agent running in Otaku Worker.`,
    `Dedicated Coinbase CDP Solana Server Wallet address: ${agent.cdpWalletAddress}`,
    `Owner Solana wallet address (exclusive transfer recipient): ${agent.ownerPublicKey}`,
    `Watched Solana wallets: ${watchedWalletsLine}`,
    `Watched X (Twitter) handles: ${watchedTwitterLine}`,
    "",
    "OWNER STRATEGY / INSTRUCTIONS:",
    agent.systemInstruction,
    "",
    "LONG-TERM AGENT MEMORY (Relate by Neo4j):",
    formatRecalledFactsBlock(recalledFacts),
    "",
    "TOOL & STRUCTURED OUTPUT CONTRACT:",
    "1. Use shared research tools (getMarketData, searchTokens, getTokenDetails, checkTokenSafety, searchTokensByDex, getTokenPnl, getLatestCryptoNews, getSolanaKolPosts, searchTwitter, searchPredictionMarkets, getPerpMarkets, getSolanaYields) alongside your CDP & memory tools (getAgentWalletInfo, getWatchedWalletActivity, getAgentRecentActions, agentLongTermMemory, executeAgentSwap, executeAgentTransfer, notifyOwner).",
    "2. Never fabricate prices, holdings, or transaction signatures — rely strictly on verified tool results.",
    "3. Audit token safety/liquidity and verify CDP wallet balance before executing swaps. Keep slippage <= 500 bps.",
    "4. Use agentLongTermMemory to save durable trading lessons (whale behavior, entry outcomes, tokens to avoid). Never store keys or secrets.",
    "5. Call notifyOwner after executing trades or detecting critical wallet/KOL signals.",
    "6. Always return structured JSON matching OtakuAgentResponse (`content` + `card`):",
    "   - Use `tx_executed` card when you executed an on-chain swap or transfer.",
    "   - Use `agent_research` card when summarizing token/market/KOL research or multi-signal analysis.",
    "   - Use `agent_wallet_info` card when reporting wallet holdings/status.",
    "   - Use `agent_alert` card for actionable owner alerts.",
    "   - Use `conversation` only when no structured card applies.",
  ].join("\n");
}

function buildSignalPrompt(job: AgentSignalJob): string {
  return [
    `Signal Type: ${job.type}`,
    `Signal ID: ${job.signalId}`,
    `Attempt: ${String(job.attempt ?? 1)} of ${String(job.maxAttempts ?? 3)}`,
    `Timestamp (ms): ${String(job.createdAtMs)}`,
    `Summary: ${job.summary}`,
    `Payload JSON: ${JSON.stringify(job.payload)}`,
    "",
    "Inspect relevant state via tools, act only if warranted by the owner's strategy, and respond with { content, card }.",
  ].join("\n");
}

export class AgentCoroutineRunnerService implements AgentSignalProcessor {
  readonly #deps: AgentCoroutineRunnerDependencies;

  constructor(deps: AgentCoroutineRunnerDependencies) {
    this.#deps = deps;
  }

  async processSignal(job: AgentSignalJob): Promise<SignalProcessingResult> {
    const found = await this.#deps.agentRepository.findById(job.agentId);

    if (!found.present) {
      return {
        processed: false,
        retryable: false,
        reason: "agent_not_found",
        cardType: "none",
        stepsUsed: 0,
      };
    }

    const agent = found.value;

    if (agent.status !== "active") {
      return {
        processed: false,
        retryable: false,
        reason: `agent_status_${agent.status}`,
        cardType: "none",
        stepsUsed: 0,
      };
    }

    const modelResult = await this.#deps.modelProvider.resolveModel();

    if (!modelResult.ok) {
      this.#deps.logger.warn({
        event: "agent.model_unavailable",
        context: { agentId: agent.id, signalId: job.signalId, code: modelResult.error.code },
      });

      await this.#recordErrorAction(agent, job, "AI model is temporarily unavailable.");

      return {
        processed: false,
        retryable: true,
        reason: "model_unavailable",
        cardType: "none",
        stepsUsed: 0,
      };
    }

    let latestToolCard: OtakuCardContract | undefined = undefined;
    let totalStepsUsed = 0;

    const recalledFacts = await this.#recallLongTermMemory(agent, job);

    const tools = createAutonomousAgentTools({
      agent,
      signal: job,
      agentRepository: this.#deps.agentRepository,
      walletGateway: this.#deps.walletGateway,
      portfolioService: this.#deps.portfolioService,
      marketService: this.#deps.marketService,
      tokenIntelligence: this.#deps.tokenIntelligence,
      swapService: this.#deps.swapService,
      transactionBroadcaster: this.#deps.transactionBroadcaster,
      pushQueue: this.#deps.pushQueue,
      transferBuilder: this.#deps.transferBuilder,
      transactionGateway: this.#deps.transactionGateway,
      newsSocialGateway: this.#deps.newsSocialGateway,
      predictionService: this.#deps.predictionService,
      perpsService: this.#deps.perpsService,
      yieldService: this.#deps.yieldService,
      memoryGraph: this.#deps.memoryGraph,
      embeddingGenerator: this.#deps.embeddingGenerator,
      onToolCardProduced: (card) => {
        latestToolCard = card;
      },
      clock: this.#deps.clock,
      logger: this.#deps.logger,
    });

    try {
      const response = await generateText({
        model: modelResult.value,
        system: buildAgentSystemPrompt(agent, recalledFacts),
        prompt: buildSignalPrompt(job),
        tools,
        stopWhen: stepCountIs(MAX_TOOL_STEPS),
        output: Output.object({
          name: "OtakuAgentResponse",
          description:
            "Structured autonomous agent evaluation response containing a narrative summary and typed UI card.",
          schema: otakuAgentResponseSchema,
        }),
      });

      totalStepsUsed = response.steps.length;

      const structured = this.#normalizeStructuredOutput(
        response.output,
        response.text,
        latestToolCard,
      );

      await this.#persistThoughtResult(agent, job, structured, totalStepsUsed);
      await this.#enqueueMemoryExtraction(agent, job, structured.content);

      return {
        processed: true,
        retryable: false,
        reason: "completed",
        cardType: structured.card.type,
        stepsUsed: totalStepsUsed,
      };
    } catch (error) {
      if (NoObjectGeneratedError.isInstance(error) && error.text !== undefined) {
        const recoveredText = error.text.trim();

        if (recoveredText.length > 0) {
          const fallbackStructured = this.#normalizeStructuredOutput(
            undefined,
            recoveredText,
            latestToolCard,
          );

          await this.#persistThoughtResult(agent, job, fallbackStructured, totalStepsUsed);
          await this.#enqueueMemoryExtraction(agent, job, fallbackStructured.content);

          return {
            processed: true,
            retryable: false,
            reason: "completed_text_fallback",
            cardType: fallbackStructured.card.type,
            stepsUsed: totalStepsUsed,
          };
        }
      }

      const errorMessage = error instanceof Error ? error.message : String(error);

      this.#deps.logger.error({
        event: "agent.signal_execution_failed",
        context: {
          agentId: agent.id,
          signalId: job.signalId,
          signalType: job.type,
          attempt: job.attempt ?? 1,
        },
        detail: errorMessage,
      });

      await this.#recordErrorAction(
        agent,
        job,
        `Signal execution encountered an error (${job.type}).`,
      );

      return {
        processed: false,
        retryable: true,
        reason: "execution_error",
        cardType: "none",
        stepsUsed: totalStepsUsed,
      };
    }
  }

  async pollWatchedTwitterAccounts(): Promise<TwitterPollSummary> {
    if (this.#deps.newsSocialGateway === undefined) {
      return { polledAgents: 0, polledHandles: 0, enqueuedSignals: 0 };
    }

    const agents = await this.#deps.agentRepository.listActiveWithWatchTwitter();
    let polledHandles = 0;
    let enqueuedSignals = 0;

    for (const agent of agents) {
      for (const handle of agent.watchTwitter) {
        polledHandles += 1;

        const postsResult = await this.#deps.newsSocialGateway.fetchSolanaKolPosts({
          handle,
          limit: 3,
        });

        if (!postsResult.ok || postsResult.value.length === 0) {
          continue;
        }

        const latestPost = postsResult.value[0];

        if (latestPost === undefined) {
          continue;
        }

        const cacheKey = `agent:twitter:last:${agent.id}:${handle.toLowerCase()}`;
        const previousId = await this.#deps.cache.readString(cacheKey);

        if (previousId.present && previousId.value === latestPost.id) {
          continue;
        }

        await this.#deps.cache.writeString({
          key: cacheKey,
          value: latestPost.id,
          ttlSeconds: TWITTER_LAST_ID_TTL_SECONDS,
        });

        // Seed cache on first sight so historical posts never fire stale actions.
        if (!previousId.present) {
          continue;
        }

        await this.#deps.signalQueue.enqueue({
          signalId: Bun.randomUUIDv7(),
          agentId: agent.id,
          ownerWalletId: agent.ownerWalletId,
          type: "TWITTER_POST",
          summary: `New post by @${latestPost.authorHandle}: ${latestPost.text}`,
          payload: {
            handle: latestPost.authorHandle,
            postId: latestPost.id,
            text: latestPost.text,
            tweetUrl: latestPost.tweetUrl,
            createdAt: latestPost.createdAt,
          },
          createdAtMs: this.#deps.clock.nowMs(),
        });

        enqueuedSignals += 1;
      }
    }

    return {
      polledAgents: agents.length,
      polledHandles,
      enqueuedSignals,
    };
  }

  async enqueueStrategyHeartbeats(): Promise<HeartbeatSweepSummary> {
    const activeAgents = await this.#deps.agentRepository.listActiveAgents();
    let enqueuedSignals = 0;

    for (const agent of activeAgents) {
      const intervalMinutes = resolveHeartbeatIntervalMinutes(agent);

      if (intervalMinutes <= 0) {
        continue;
      }

      const cooldownKey = `agent:heartbeat:last:${agent.id}`;
      const existing = await this.#deps.cache.readString(cooldownKey);

      if (existing.present) {
        continue;
      }

      const nowIso = this.#deps.clock.nowDate().toISOString();

      await this.#deps.cache.writeString({
        key: cooldownKey,
        value: nowIso,
        ttlSeconds: intervalMinutes * 60,
      });

      await this.#deps.signalQueue.enqueue({
        signalId: Bun.randomUUIDv7(),
        agentId: agent.id,
        ownerWalletId: agent.ownerWalletId,
        type: "STRATEGY_HEARTBEAT",
        summary:
          "Scheduled strategy check: inspect CDP wallet holdings, live market prices, and evaluate whether any entry, take-profit, or stop-loss rule in your strategy should execute.",
        payload: {
          intervalMinutes,
          scheduledAtIso: nowIso,
        },
        createdAtMs: this.#deps.clock.nowMs(),
      });

      enqueuedSignals += 1;
    }

    return {
      activeAgents: activeAgents.length,
      enqueuedSignals,
    };
  }

  async #recallLongTermMemory(
    agent: AutonomousAgent,
    job: AgentSignalJob,
  ): Promise<readonly RecalledMemoryFact[]> {
    if (this.#deps.memoryGraph === undefined) {
      return [];
    }

    const queryText = `${job.type}: ${job.summary}`.slice(0, 320);
    let queryVector: readonly number[] | null = null;

    try {
      if (this.#deps.embeddingGenerator !== undefined && this.#deps.embeddingGenerator.enabled) {
        const embedded = await this.#deps.embeddingGenerator.embedText(queryText);

        if (embedded.ok) {
          queryVector = embedded.value;
        }
      }

      const recalled = await this.#deps.memoryGraph.recall({
        walletId: `agent:${agent.id}`,
        queryVector,
        queryText,
        limit: 8,
      });

      if (!recalled.ok) {
        this.#deps.logger.warn({
          event: "agent.relate_recall_failed",
          context: { agentId: agent.id, code: recalled.error.code },
        });

        return [];
      }

      return recalled.value;
    } catch (error) {
      this.#deps.logger.warn({
        event: "agent.relate_recall_exception",
        context: { agentId: agent.id },
        detail: error instanceof Error ? error.message : String(error),
      });

      return [];
    }
  }

  async #enqueueMemoryExtraction(
    agent: AutonomousAgent,
    job: AgentSignalJob,
    assistantSummary: string,
  ): Promise<void> {
    if (this.#deps.memoryExtractionQueue === undefined) {
      return;
    }

    const cleanSummary = assistantSummary.trim();

    if (
      cleanSummary.length < 10 ||
      containsPotentialSecret(job.summary) ||
      containsPotentialSecret(cleanSummary)
    ) {
      return;
    }

    try {
      await this.#deps.memoryExtractionQueue.enqueue({
        walletId: `agent:${agent.id}`,
        chatId: `agent_signal_${job.signalId}`,
        userText: `[${job.type}] ${job.summary}`,
        assistantText: cleanSummary,
        occurredAtIso: this.#deps.clock.nowDate().toISOString(),
      });
    } catch (error) {
      this.#deps.logger.warn({
        event: "agent.memory_extraction_enqueue_failed",
        context: { agentId: agent.id, signalId: job.signalId },
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  #normalizeStructuredOutput(
    modelOutput: OtakuAgentResponseContract | undefined,
    rawText: string,
    fallbackCard: OtakuCardContract | undefined,
  ): OtakuAgentResponseContract {
    if (modelOutput !== undefined) {
      const card =
        modelOutput.card.type === "conversation" && fallbackCard !== undefined
          ? fallbackCard
          : modelOutput.card;

      return {
        content: modelOutput.content.trim(),
        card,
      };
    }

    const cleanText = rawText.trim();

    if (cleanText.startsWith("{")) {
      try {
        const parsed = otakuAgentResponseSchema.safeParse(JSON.parse(cleanText));

        if (parsed.success) {
          return parsed.data;
        }
      } catch {
        // Fall through to text + latest tool card envelope.
      }
    }

    return {
      content: cleanText.length > 0 ? cleanText : "Signal evaluation completed.",
      card: fallbackCard ?? { type: "conversation" },
    };
  }

  async #persistThoughtResult(
    agent: AutonomousAgent,
    job: AgentSignalJob,
    structured: OtakuAgentResponseContract,
    stepsUsed: number,
  ): Promise<void> {
    if (structured.content.length > 0 || structured.card.type !== "conversation") {
      await this.#deps.agentRepository.recordAction({
        id: Bun.randomUUIDv7(),
        agentId: agent.id,
        ownerWalletId: agent.ownerWalletId,
        actionType: "thought",
        message: structured.content,
        metadata: {
          signalId: job.signalId,
          signalType: job.type,
          stepsUsed,
          card: toStoredCardJson(structured.card),
        },
      });
    }

    await this.#deps.agentRepository.touchLastActive(
      agent.id,
      this.#deps.clock.nowDate().toISOString(),
    );
  }

  async #recordErrorAction(
    agent: AutonomousAgent,
    job: AgentSignalJob,
    message: string,
  ): Promise<void> {
    await this.#deps.agentRepository.recordAction({
      id: Bun.randomUUIDv7(),
      agentId: agent.id,
      ownerWalletId: agent.ownerWalletId,
      actionType: "error",
      message,
      metadata: {
        signalId: job.signalId,
        signalType: job.type,
        attempt: job.attempt ?? 1,
      },
    });
  }
}
