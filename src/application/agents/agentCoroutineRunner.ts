import { generateText, NoObjectGeneratedError, Output, stepCountIs } from "ai";
import { z } from "zod";

import type {
  AgentSignalProcessor,
  SignalProcessingResult,
} from "@/application/agents/agentSignalDispatcher.ts";
import { checkDailyLossCircuitBreaker } from "@/application/agents/agentRiskGuard.ts";
import { createAutonomousAgentTools } from "@/application/agents/createAutonomousAgentTools.ts";
import {
  buildDeepSeekResponsesProviderOptions,
  formatDeepSeekCacheLogFields,
} from "@/application/ai/deepSeekCacheOptions.ts";
import { containsPotentialSecret } from "@/application/ai/memoryExtractionService.ts";
import type { MarketDiscoveryApplicationService } from "@/application/market/marketUseCases.ts";
import type { PerpsApplicationService } from "@/application/perps/perpsUseCases.ts";
import type { PortfolioApplicationService } from "@/application/portfolio/portfolioUseCases.ts";
import type { PredictionMarketApplicationService } from "@/application/prediction/predictionUseCases.ts";
import type { SwapApplicationService } from "@/application/swap/swapUseCases.ts";
import type { TriggerOrderApplicationService } from "@/application/trigger/triggerUseCases.ts";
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
  WebResearchGateway,
} from "@/domain/ai/ports.ts";
import {
  otakuAgentResponseSchema,
  type OtakuAgentResponseContract,
  type OtakuCardContract,
} from "@/domain/ai/schemas.ts";
import type {
  TokenPriceGateway,
  TransactionHistoryGateway,
} from "@/domain/portfolio/ports.ts";
import type { PushNotificationQueue } from "@/domain/push/ports.ts";
import type { Clock, KeyValueCache } from "@/domain/shared/ports.ts";
import type { SignedTransactionBroadcaster } from "@/domain/swap/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { jsonValueSchema, type JsonValue } from "@/shared/json.ts";

const MAX_TOOL_STEPS = 8;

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
  readonly webResearchGateway?: WebResearchGateway | undefined;
  readonly predictionService?: PredictionMarketApplicationService | undefined;
  readonly perpsService?: PerpsApplicationService | undefined;
  readonly triggerService?: TriggerOrderApplicationService | undefined;
  readonly yieldService?: YieldApplicationService | undefined;
  readonly pricePool?: TokenPriceGateway | undefined;
  readonly memoryGraph?: AgentMemoryGraphRepository | undefined;
  readonly embeddingGenerator?: TextEmbeddingGenerator | undefined;
  readonly memoryExtractionQueue?: MemoryExtractionQueue | undefined;
  readonly onAddressesChanged?: (() => void) | undefined;
  readonly cache: KeyValueCache;
  readonly clock: Clock;
  readonly logger: Logger;
}

export interface PriceAlertSweepSummary {
  readonly activeAlerts: number;
  readonly triggeredAlerts: number;
  readonly enqueuedSignals: number;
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

/**
 * 100% static, byte-identical system prompt shared across every autonomous agent and signal.
 *
 * Agent-specific identity, owner instructions, Relate memory, and signal payload are placed
 * in the user `prompt` so DeepSeek's prefix KV-cache reuses the entire `[system + 35 tools + schema]`
 * prefix across all agents, heartbeats, webhook signals, and multi-step tool roundtrips.
 */
export const AUTONOMOUS_AGENT_STATIC_SYSTEM_PROMPT = [
  "You are an autonomous Solana trading & intelligence agent running in Otaku Worker.",
  "Your agent identity, dedicated Coinbase CDP Server Wallet address, owner wallet address, watchlists, owner strategy, and recalled RelateDB memory are provided in the user prompt.",
  "",
  "TOOL & STRUCTURED OUTPUT CONTRACT:",
  "1. Use shared research tools (getMarketData, searchTokens, getTokenDetails, checkTokenSafety, searchTokensByDex, getTokenPnl, getWalletTransactionHistory, getLatestCryptoNews, getSolanaKolPosts, searchTwitter, searchPredictionMarkets, getPerpMarkets, getSolanaYields) plus live web research (searchWeb, fetchWebPage) and your CDP & execution tools (getAgentWalletInfo, getWatchedWalletActivity, getAgentRecentActions, agentLongTermMemory, executeAgentSwap, executeAgentTransfer, createAgentLimitOrder, listAgentLimitOrders, cancelAgentLimitOrder, createAgentDcaOrder, getAgentPredictionPositions, executeAgentPredictionOrder, closeAgentPredictionPosition, claimAgentPredictionWinnings, getAgentPerpPositions, getPerpMarketContext, executeAgentPerpOrder, closeAgentPerpPosition, cancelAgentPerpOrder, setPriceAlert, listPriceAlerts, cancelPriceAlert, manageAgentWatchlist, updateAgentHeartbeat, notifyOwner).",
  "2. Never fabricate prices, holdings, or transaction signatures — rely strictly on verified tool results.",
  "3. Audit token safety/liquidity and verify CDP wallet balance before executing swaps. Keep slippage <= 500 bps. Deterministic pre-trade risk limits enforce maxTradeSol, maxTradePctOfPortfolio, minLiquidityUsd, blockUnsafeTokens, maxPredictionBetUsdc, maxPerpLeverage, maxPerpNotionalUsd, and cooldowns.",
  "4. For Phoenix perpetual futures (e.g. BTC-PERP, SOL-PERP, ETH-PERP): research live macro/news via searchWeb/fetchWebPage + getPerpMarketContext before opening a LONG or SHORT, ALWAYS supply valid stopLossPrice and takeProfitPrice (hitting either closes the trade), and clean up stale conditional orders via cancelAgentPerpOrder once a position closes.",
  "5. After entering or sizing spot positions, protect downside or automate exits with on-chain Jupiter Trigger V2 limit/stop orders (createAgentLimitOrder), recurring buys (createAgentDcaOrder), or lightweight price alerts (setPriceAlert). Tune pacing via updateAgentHeartbeat and curate watchlists via manageAgentWatchlist.",
  "6. Use agentLongTermMemory to save durable trading lessons (whale behavior, macro/news catalysts, prediction resolutions, entry outcomes, tokens to avoid). Never store keys or secrets.",
  "7. Call notifyOwner after executing trades, detecting critical wallet/KOL signals, or completing a profitable trade post-mortem.",
  "8. Always return structured JSON matching OtakuAgentResponse (`content` + `card`):",
  "   - Use `tx_executed` card when you executed an on-chain swap, transfer, Trigger V2 order, perp order, or prediction bet.",
  "   - Use `agent_research` card when summarizing token/market/macro/KOL research, profitable trade post-mortems, or multi-signal analysis.",
  "   - Use `agent_wallet_info` card when reporting wallet holdings/status.",
  "   - Use `agent_alert` card for actionable owner alerts.",
  "   - Use `conversation` only when no structured card applies.",
].join("\n");

function buildAgentIdentityPrefix(agent: AutonomousAgent): string {
  const watchedWalletsLine =
    agent.watchWallets.length > 0 ? agent.watchWallets.join(", ") : "none configured";

  const watchedTwitterLine =
    agent.watchTwitter.length > 0
      ? agent.watchTwitter.map((handle) => `@${handle}`).join(", ")
      : "none configured";

  return [
    "AGENT IDENTITY & STRATEGY:",
    `Agent Name: "${agent.name}"`,
    `Dedicated Coinbase CDP Solana Server Wallet address: ${agent.cdpWalletAddress}`,
    `Owner Solana wallet address (exclusive transfer recipient): ${agent.ownerPublicKey}`,
    `Watched Solana wallets: ${watchedWalletsLine}`,
    `Watched X (Twitter) handles: ${watchedTwitterLine}`,
    "",
    "OWNER STRATEGY / INSTRUCTIONS:",
    agent.systemInstruction,
  ].join("\n");
}

function buildAgentSignalTail(
  recalledFacts: readonly RecalledMemoryFact[],
  job: AgentSignalJob,
): string {
  const signalGuidance =
    job.type === "TRADE_POSTMORTEM"
      ? [
          "",
          "PROFITABLE TRADE POST-MORTEM PROTOCOL:",
          "- Investigate WHY this closed/reduced trade was profitable by checking:",
          "  1) Live web & breaking macro/event catalysts (`searchWeb` / `fetchWebPage` / `getLatestCryptoNews`),",
          "  2) Solana KOL / X chatter (`getSolanaKolPosts` / `searchTwitter`),",
          "  3) Token & creator/dev safety + top holder data (`getTokenDetails`, `checkTokenSafety`) for spot trades or `getPerpMarketContext` for perps,",
          "  4) Recent on-chain transaction flow (`getWalletTransactionHistory` / `getWatchedWalletActivity`).",
          "- Save the verified winning pattern (narrative, macro catalyst, dev behavior, liquidity/holder signal, or trader wallet) in Relate via `agentLongTermMemory` (`action: 'save'`).",
          "- Return an `agent_research` card summarizing the profitable exit and key causal drivers.",
        ]
      : job.type === "PRICE_TRIGGER"
        ? [
            "",
            "PRICE ALERT TRIGGER PROTOCOL:",
            "- Verify current price, safety, and wallet holdings before acting on the crossed price threshold.",
            "- Execute a trade, place/adjust a Trigger V2 order, or notify the owner based on your strategy.",
          ]
        : [];

  return [
    "LONG-TERM AGENT MEMORY (Relate by Neo4j):",
    formatRecalledFactsBlock(recalledFacts),
    "",
    "INCOMING SIGNAL:",
    `Signal Type: ${job.type}`,
    `Signal ID: ${job.signalId}`,
    `Attempt: ${String(job.attempt ?? 1)} of ${String(job.maxAttempts ?? 3)}`,
    `Timestamp (ms): ${String(job.createdAtMs)}`,
    `Summary: ${job.summary}`,
    `Payload JSON: ${JSON.stringify(job.payload)}`,
    ...signalGuidance,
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

    const circuitBreaker = await checkDailyLossCircuitBreaker({
      agent,
      agentRepository: this.#deps.agentRepository,
      portfolioService: this.#deps.portfolioService,
      pushQueue: this.#deps.pushQueue,
      cache: this.#deps.cache,
      clock: this.#deps.clock,
      logger: this.#deps.logger,
    });

    if (circuitBreaker.tripped) {
      return {
        processed: false,
        retryable: false,
        reason: "circuit_breaker_tripped",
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
      signalQueue: this.#deps.signalQueue,
      portfolioService: this.#deps.portfolioService,
      marketService: this.#deps.marketService,
      tokenIntelligence: this.#deps.tokenIntelligence,
      swapService: this.#deps.swapService,
      transactionBroadcaster: this.#deps.transactionBroadcaster,
      pushQueue: this.#deps.pushQueue,
      transferBuilder: this.#deps.transferBuilder,
      transactionGateway: this.#deps.transactionGateway,
      newsSocialGateway: this.#deps.newsSocialGateway,
      webResearchGateway: this.#deps.webResearchGateway,
      predictionService: this.#deps.predictionService,
      perpsService: this.#deps.perpsService,
      triggerService: this.#deps.triggerService,
      yieldService: this.#deps.yieldService,
      pricePool: this.#deps.pricePool,
      memoryGraph: this.#deps.memoryGraph,
      embeddingGenerator: this.#deps.embeddingGenerator,
      cache: this.#deps.cache,
      onAddressesChanged: this.#deps.onAddressesChanged,
      onToolCardProduced: (card) => {
        latestToolCard = card;
      },
      clock: this.#deps.clock,
      logger: this.#deps.logger,
    });

    try {
      const response = await generateText({
        model: modelResult.value,
        instructions: AUTONOMOUS_AGENT_STATIC_SYSTEM_PROMPT,
        messages: [
          { role: "user", content: buildAgentIdentityPrefix(agent) },
          { role: "user", content: buildAgentSignalTail(recalledFacts, job) },
        ],
        tools,
        stopWhen: stepCountIs(MAX_TOOL_STEPS),
        timeout: {
          totalMs: 90_000,
          stepMs: 30_000,
          toolMs: 15_000,
        },
        providerOptions: buildDeepSeekResponsesProviderOptions("agent", agent.id),
        output: Output.object({
          name: "OtakuAgentResponse",
          description:
            "Structured autonomous agent evaluation response containing a narrative summary and typed UI card.",
          schema: otakuAgentResponseSchema,
        }),
      });

      totalStepsUsed = response.steps.length;

      this.#deps.logger.info({
        event: "agent.signal_llm_completed",
        detail: `agentId=${agent.id} signalId=${job.signalId} steps=${totalStepsUsed} ${formatDeepSeekCacheLogFields(response.totalUsage)}`,
      });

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

  async evaluatePriceAlerts(): Promise<PriceAlertSweepSummary> {
    if (this.#deps.pricePool === undefined) {
      return { activeAlerts: 0, triggeredAlerts: 0, enqueuedSignals: 0 };
    }

    const alerts = await this.#deps.agentRepository.listAllActivePriceAlerts();

    if (alerts.length === 0) {
      return { activeAlerts: 0, triggeredAlerts: 0, enqueuedSignals: 0 };
    }

    const mintSet = new Set<string>();

    for (const alert of alerts) {
      mintSet.add(alert.mintAddress);
    }

    const pricesResult = await this.#deps.pricePool.fetchTokenPrices(Array.from(mintSet));

    if (!pricesResult.ok) {
      this.#deps.logger.warn({
        event: "agent.price_alert_sweep_fetch_failed",
        detail: pricesResult.error.message,
      });

      return { activeAlerts: alerts.length, triggeredAlerts: 0, enqueuedSignals: 0 };
    }

    let triggeredAlerts = 0;
    let enqueuedSignals = 0;
    const nowMs = this.#deps.clock.nowMs();
    const nowIso = this.#deps.clock.nowDate().toISOString();

    for (const alert of alerts) {
      const quote = pricesResult.value.get(alert.mintAddress);

      if (quote === undefined || !Number.isFinite(quote.priceUsd) || quote.priceUsd <= 0) {
        continue;
      }

      const crossed =
        alert.direction === "above"
          ? quote.priceUsd >= alert.targetPriceUsd
          : quote.priceUsd <= alert.targetPriceUsd;

      if (!crossed) {
        continue;
      }

      const marked = await this.#deps.agentRepository.markPriceAlertTriggered({
        alertId: alert.id,
        triggeredPriceUsd: quote.priceUsd,
        triggeredAtIso: nowIso,
      });

      if (!marked) {
        continue;
      }

      triggeredAlerts += 1;

      await this.#deps.signalQueue.enqueue({
        signalId: Bun.randomUUIDv7(),
        agentId: alert.agentId,
        ownerWalletId: alert.ownerWalletId,
        type: "PRICE_TRIGGER",
        summary: `Price alert triggered for ${alert.symbol} (${alert.mintAddress}): live price $${quote.priceUsd.toFixed(6)} crossed ${alert.direction} target $${alert.targetPriceUsd.toFixed(6)}. Note: ${alert.note || "none"}`,
        payload: {
          alertId: alert.id,
          mintAddress: alert.mintAddress,
          symbol: alert.symbol,
          direction: alert.direction,
          targetPriceUsd: alert.targetPriceUsd,
          triggeredPriceUsd: quote.priceUsd,
          priceChange24hPct: quote.priceChange24hPct,
          note: alert.note,
        },
        createdAtMs: nowMs,
      });

      enqueuedSignals += 1;
    }

    return {
      activeAlerts: alerts.length,
      triggeredAlerts,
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
