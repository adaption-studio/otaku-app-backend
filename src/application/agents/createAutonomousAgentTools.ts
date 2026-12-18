import { tool } from "ai";
import { z } from "zod";

import { createAgentPerpsAndPredictionTools } from "@/application/agents/agentPerpsAndPredictionTools.ts";
import {
  evaluateSwapRiskGuard,
  recordTokenCooldown,
} from "@/application/agents/agentRiskGuard.ts";
import { createAgentTriggerTools } from "@/application/agents/agentTriggerTools.ts";
import { createSharedResearchTools } from "@/application/ai/createOtakuAiTools.ts";
import {
  containsPotentialSecret,
  recordExplicitGraphMemory,
} from "@/application/ai/memoryExtractionService.ts";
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
  AiMemoryRepository,
  CryptoNewsAndSocialGateway,
  SolanaTransferBuilder,
  TextEmbeddingGenerator,
  TokenIntelligenceGateway,
  WebResearchGateway,
} from "@/domain/ai/ports.ts";
import type {
  AgentAlertCardContract,
  AgentWalletInfoCardContract,
  TxExecutedCardContract,
} from "@/domain/ai/schemas.ts";
import type { TokenPriceGateway, TransactionHistoryGateway } from "@/domain/portfolio/ports.ts";
import type { PushNotificationQueue } from "@/domain/push/ports.ts";
import type { Clock, KeyValueCache } from "@/domain/shared/ports.ts";
import type { SignedTransactionBroadcaster } from "@/domain/swap/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import {
  parseDecimalToBaseUnits,
  SOL_MINT_ADDRESS,
} from "@/infrastructure/solana/solanaTransferBuilder.ts";
import { decodeSolanaPublicKey } from "@/security/base58.ts";
import { AppError } from "@/shared/errors.ts";
import type { JsonObject, JsonValue } from "@/shared/json.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const USDC_MINT_ADDRESS = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const MAX_AGENT_SLIPPAGE_BPS = 500;

const MIN_AGENT_SLIPPAGE_BPS = 10;

const MAX_ACTIVE_PRICE_ALERTS = 15;

const MAX_WATCHLIST_SIZE = 10;

const TWITTER_HANDLE_PATTERN = /^[A-Za-z0-9_]{1,30}$/u;

class NullAiMemoryRepository implements AiMemoryRepository {
  async getAll(_walletId: string): Promise<JsonObject> {
    return {};
  }

  async setKey(_walletId: string, _key: string, _value: JsonValue, _now: Date): Promise<void> {}

  async deleteKey(_walletId: string, _key: string): Promise<boolean> {
    return false;
  }

  async clearAll(_walletId: string): Promise<void> {}
}

export interface AutonomousAgentToolDependencies {
  readonly agent: AutonomousAgent;
  readonly signal: AgentSignalJob;
  readonly agentRepository: AgentRepository;
  readonly walletGateway: AgentWalletGateway;
  readonly signalQueue?: AgentSignalQueue | undefined;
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
  readonly yieldService?: YieldApplicationService | undefined;
  readonly triggerService?: TriggerOrderApplicationService | undefined;
  readonly pricePool?: TokenPriceGateway | undefined;
  readonly memoryGraph?: AgentMemoryGraphRepository | undefined;
  readonly embeddingGenerator?: TextEmbeddingGenerator | undefined;
  readonly cache?: KeyValueCache | undefined;
  readonly onAddressesChanged?: (() => void) | undefined;
  readonly onToolCardProduced?:
    | ((card: TxExecutedCardContract | AgentWalletInfoCardContract | AgentAlertCardContract) => void)
    | undefined;
  readonly clock: Clock;
  readonly logger: Logger;
}

const getAgentWalletInfoInputSchema = z.object({});

const getWatchedWalletActivityInputSchema = z.object({
  walletAddress: z
    .string()
    .trim()
    .min(32)
    .max(48)
    .describe("Watched Solana wallet address or agent CDP wallet address."),
  limit: z.number().int().min(1).max(15).describe("Maximum recent transactions to return."),
});

const getAgentRecentActionsInputSchema = z.object({
  limit: z.number().int().min(1).max(20).describe("Number of past agent actions to recall."),
});

const agentLongTermMemoryInputSchema = z.object({
  action: z
    .enum(["save", "recall", "forget"])
    .describe("Long-term RelateDB graph memory operation."),
  topicKey: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .describe("Memory slot/topic key, e.g. 'whale/7xKX' or 'token/BONK_entry_lesson'."),
  note: z
    .string()
    .trim()
    .max(320)
    .nullable()
    .describe("Durable lesson/fact to save (required when action is 'save') or recall query, or null."),
});

const executeAgentSwapInputSchema = z.object({
  inputMint: z.string().trim().min(32).max(48).describe("Input Solana mint address."),
  outputMint: z.string().trim().min(32).max(48).describe("Output Solana mint address."),
  amountDecimal: z
    .string()
    .trim()
    .regex(/^(?:0|[1-9]\d*)(?:\.\d+)?$/u)
    .describe("Human-readable decimal amount to swap, e.g. '0.25'."),
  slippageBps: z
    .number()
    .int()
    .min(MIN_AGENT_SLIPPAGE_BPS)
    .max(MAX_AGENT_SLIPPAGE_BPS)
    .describe("Slippage tolerance in basis points (10-500)."),
});

const executeAgentTransferInputSchema = z.object({
  mint: z
    .string()
    .trim()
    .min(32)
    .max(48)
    .nullable()
    .describe("SPL token mint address to sweep back to owner, or null for native SOL."),
  amountDecimal: z
    .string()
    .trim()
    .regex(/^(?:0|[1-9]\d*)(?:\.\d+)?$/u)
    .describe("Human-readable decimal amount to transfer back to owner."),
});

const notifyOwnerInputSchema = z.object({
  severity: z
    .enum(["info", "opportunity", "warning", "critical"])
    .describe("Alert urgency level."),
  title: z.string().trim().min(1).max(80).describe("Push alert headline."),
  body: z.string().trim().min(1).max(240).describe("Concise alert summary."),
  recommendedAction: z
    .string()
    .trim()
    .max(160)
    .nullable()
    .describe("Suggested next action for the owner, or null."),
  txSignature: z
    .string()
    .trim()
    .max(128)
    .nullable()
    .describe("Related Solana transaction signature if applicable, or null."),
});

const setPriceAlertInputSchema = z.object({
  mintAddress: z.string().trim().min(32).max(48).describe("Solana token mint address to monitor."),
  symbol: z.string().trim().min(1).max(20).describe("Ticker symbol, e.g. 'SOL' or 'BONK'."),
  direction: z.enum(["above", "below"]).describe("Wake the agent when live price goes 'above' or 'below' targetPriceUsd."),
  targetPriceUsd: z.number().positive().describe("Target USD trigger price."),
  note: z.string().trim().max(240).describe("Context explaining what action to consider when triggered."),
});

const listPriceAlertsInputSchema = z.object({});

const cancelPriceAlertInputSchema = z.object({
  alertId: z.string().trim().uuid().describe("Price alert UUID to cancel."),
});

const manageAgentWatchlistInputSchema = z.object({
  action: z
    .enum(["add_wallet", "remove_wallet", "add_twitter", "remove_twitter"])
    .describe("Watchlist mutation to perform."),
  value: z.string().trim().min(1).max(64).describe("Solana address or X handle to add/remove."),
});

const updateAgentHeartbeatInputSchema = z.object({
  heartbeatMinutes: z
    .number()
    .int()
    .min(5)
    .max(1_440)
    .describe("New check interval in minutes (5-1440). Use faster intervals during volatile positions."),
});

function isQuoteAssetMint(mint: string): boolean {
  return mint === SOL_MINT_ADDRESS || mint === USDC_MINT_ADDRESS;
}

function mapTriggerSource(
  signalType: AgentSignalJob["type"],
): AgentAlertCardContract["triggerSource"] {
  switch (signalType) {
    case "WALLET_ACTIVITY":
      return "wallet_activity";
    case "TWITTER_POST":
      return "twitter_post";
    case "STRATEGY_HEARTBEAT":
    case "PRICE_TRIGGER":
    case "TRADE_POSTMORTEM":
      return "market_move";
    case "AGENT_BOOT":
    case "RESUME":
      return "boot";
    case "USER_MESSAGE":
    case "MANUAL_PROMPT":
    case "CORRECTION":
    case "STOP":
      return "user_prompt";
  }
}

async function resolveAmountBaseUnits(
  inputMint: string,
  amountDecimal: string,
  transferBuilder?: SolanaTransferBuilder,
): Promise<Result<string, AppError>> {
  if (transferBuilder !== undefined) {
    const meta = await transferBuilder.getMintMetadata(inputMint);

    if (!meta.ok) {
      return meta;
    }

    const units = parseDecimalToBaseUnits(amountDecimal, meta.value.decimals);

    if (!units.ok) {
      return units;
    }

    return ok(units.value.toString());
  }

  if (inputMint === SOL_MINT_ADDRESS) {
    const units = parseDecimalToBaseUnits(amountDecimal, 9);

    return units.ok ? ok(units.value.toString()) : units;
  }

  if (inputMint === USDC_MINT_ADDRESS) {
    const units = parseDecimalToBaseUnits(amountDecimal, 6);

    return units.ok ? ok(units.value.toString()) : units;
  }

  return err(
    AppError.validation(
      "Token decimal conversion unavailable for this mint without RPC mint metadata.",
    ),
  );
}

function buildExecutedTxCard(input: {
  readonly actionKind: TxExecutedCardContract["actionKind"];
  readonly title: string;
  readonly txSignature: string;
  readonly inputSymbol: string | null;
  readonly inputAmount: string | null;
  readonly outputSymbol: string | null;
  readonly outputAmount: string | null;
  readonly valueUsd: number | null;
  readonly slippageBps: number | null;
  readonly protocol: string;
  readonly executedAt: string;
}): TxExecutedCardContract {
  return {
    type: "tx_executed",
    actionKind: input.actionKind,
    title: input.title,
    txSignature: input.txSignature,
    status: "submitted",
    inputSymbol: input.inputSymbol,
    inputAmount: input.inputAmount,
    outputSymbol: input.outputSymbol,
    outputAmount: input.outputAmount,
    valueUsd: input.valueUsd,
    slippageBps: input.slippageBps,
    protocol: input.protocol,
    solscanUrl: `https://solscan.io/tx/${input.txSignature}`,
    executedAt: input.executedAt,
  };
}

async function resolveUnitPriceUsd(
  mint: string,
  pricePool: TokenPriceGateway | undefined,
  tokenIntelligence: TokenIntelligenceGateway,
): Promise<number | undefined> {
  if (pricePool !== undefined) {
    const pooled = await pricePool.fetchTokenPrices([mint]);

    if (pooled.ok) {
      const price = pooled.value.get(mint)?.priceUsd;

      if (price !== undefined && price > 0) {
        return price;
      }
    }
  }

  const details = await tokenIntelligence.fetchTokenDetails(mint);

  if (details.ok && details.value.price !== null && details.value.price > 0) {
    return details.value.price;
  }

  return undefined;
}

async function trackPositionAndPostMortem(input: {
  readonly deps: AutonomousAgentToolDependencies;
  readonly cleanInput: string;
  readonly cleanOutput: string;
  readonly amountDecimal: string;
  readonly txSignature: string;
  readonly executedAt: string;
}): Promise<{ readonly tradeUsd: number | null; readonly realizedPnlUsd: number | null }> {
  const { deps, cleanInput, cleanOutput, amountDecimal, txSignature } = input;
  const amountNum = Number(amountDecimal);

  if (!Number.isFinite(amountNum) || amountNum <= 0) {
    return { tradeUsd: null, realizedPnlUsd: null };
  }

  const [inputPriceUsd, outputPriceUsd] = await Promise.all([
    resolveUnitPriceUsd(cleanInput, deps.pricePool, deps.tokenIntelligence),
    resolveUnitPriceUsd(cleanOutput, deps.pricePool, deps.tokenIntelligence),
  ]);

  const tradeUsd = inputPriceUsd !== undefined ? Number((amountNum * inputPriceUsd).toFixed(4)) : null;

  // Buy non-quote token: accumulate cost basis into agent_positions.
  if (isQuoteAssetMint(cleanInput) && !isQuoteAssetMint(cleanOutput) && tradeUsd !== null && outputPriceUsd !== undefined && outputPriceUsd > 0) {
    const acquiredQty = tradeUsd / outputPriceUsd;
    const existingOpt = await deps.agentRepository.getPosition(deps.agent.id, cleanOutput);

    const prev = existingOpt.present
      ? existingOpt.value
      : { quantityUi: 0, totalCostUsd: 0, realizedPnlUsd: 0 };

    const nextQty = prev.quantityUi + acquiredQty;
    const nextCost = prev.totalCostUsd + tradeUsd;

    await deps.agentRepository.upsertPosition({
      agentId: deps.agent.id,
      mintAddress: cleanOutput,
      symbol: cleanOutput.slice(0, 8),
      quantityUi: nextQty,
      avgEntryPriceUsd: nextQty > 0 ? nextCost / nextQty : 0,
      totalCostUsd: nextCost,
      realizedPnlUsd: prev.realizedPnlUsd,
    });

    return { tradeUsd, realizedPnlUsd: null };
  }

  // Sell tracked token back to SOL/USDC: realize PnL and trigger post-mortem if profitable.
  if (!isQuoteAssetMint(cleanInput) && isQuoteAssetMint(cleanOutput)) {
    const existingOpt = await deps.agentRepository.getPosition(deps.agent.id, cleanInput);

    if (!existingOpt.present || existingOpt.value.quantityUi <= 0 || inputPriceUsd === undefined) {
      return { tradeUsd, realizedPnlUsd: null };
    }

    const pos = existingOpt.value;
    const soldFraction = Math.min(1, amountNum / pos.quantityUi);
    const allocatedCost = pos.totalCostUsd * soldFraction;
    const proceedsUsd = amountNum * inputPriceUsd;
    const realizedDelta = Number((proceedsUsd - allocatedCost).toFixed(4));
    const returnPct = allocatedCost > 0 ? Number(((realizedDelta / allocatedCost) * 100).toFixed(2)) : 0;
    const nextQty = Math.max(0, pos.quantityUi - amountNum);
    const nextCost = Math.max(0, pos.totalCostUsd - allocatedCost);

    await deps.agentRepository.upsertPosition({
      agentId: deps.agent.id,
      mintAddress: cleanInput,
      symbol: pos.symbol || cleanInput.slice(0, 8),
      quantityUi: nextQty,
      avgEntryPriceUsd: nextQty > 0 ? nextCost / nextQty : 0,
      totalCostUsd: nextCost,
      realizedPnlUsd: Number((pos.realizedPnlUsd + realizedDelta).toFixed(4)),
    });

    if (realizedDelta > 0 && deps.signalQueue !== undefined) {
      await deps.signalQueue.enqueue({
        signalId: Bun.randomUUIDv7(),
        agentId: deps.agent.id,
        ownerWalletId: deps.agent.ownerWalletId,
        type: "TRADE_POSTMORTEM",
        summary: `Profitable trade closed on ${cleanInput} (+$${realizedDelta.toFixed(2)} USD, +${returnPct.toFixed(1)}%). Investigate news, KOL chatter, dev holdings, and on-chain wallet/token history to save why it succeeded.`,
        payload: {
          mintAddress: cleanInput,
          txSignature,
          entryPriceUsd: pos.avgEntryPriceUsd,
          exitPriceUsd: inputPriceUsd,
          realizedPnlUsd: realizedDelta,
          returnPct,
        },
        createdAtMs: deps.clock.nowMs(),
      });
    }

    return { tradeUsd: proceedsUsd, realizedPnlUsd: realizedDelta };
  }

  return { tradeUsd, realizedPnlUsd: null };
}

export function createAutonomousAgentTools(deps: AutonomousAgentToolDependencies) {
  const { agent, signal } = deps;
  const agentNamespace = `agent:${agent.id}`;
  const allowedWalletSet = new Set<string>([agent.cdpWalletAddress, ...agent.watchWallets]);

  const sharedTools = createSharedResearchTools({
    walletId: agentNamespace,
    publicKey: agent.cdpWalletAddress,
    memoryRepository: new NullAiMemoryRepository(),
    portfolioService: deps.portfolioService,
    marketService: deps.marketService,
    tokenIntelligence: deps.tokenIntelligence,
    swapService: deps.swapService,
    predictionService: deps.predictionService,
    perpsService: deps.perpsService,
    yieldService: deps.yieldService,
    transferBuilder: deps.transferBuilder,
    transactionGateway: deps.transactionGateway,
    newsSocialGateway: deps.newsSocialGateway,
    clock: deps.clock,
    logger: deps.logger,
  });

  const triggerTools = createAgentTriggerTools({
    agent,
    agentRepository: deps.agentRepository,
    walletGateway: deps.walletGateway,
    portfolioService: deps.portfolioService,
    tokenIntelligence: deps.tokenIntelligence,
    triggerService: deps.triggerService,
    transferBuilder: deps.transferBuilder,
    pricePool: deps.pricePool,
    cache: deps.cache,
    onToolCardProduced: deps.onToolCardProduced,
    clock: deps.clock,
  });

  const perpsAndPredictionTools = createAgentPerpsAndPredictionTools({
    agent,
    agentRepository: deps.agentRepository,
    walletGateway: deps.walletGateway,
    signalQueue: deps.signalQueue,
    transactionBroadcaster: deps.transactionBroadcaster,
    predictionService: deps.predictionService,
    perpsService: deps.perpsService,
    cache: deps.cache,
    onToolCardProduced: deps.onToolCardProduced,
    clock: deps.clock,
  });

  return {
    ...sharedTools,
    ...triggerTools,
    ...perpsAndPredictionTools,

    searchWeb: tool({
      description:
        "Search the live web via DeepSeek Search API for breaking macro/crypto news, ETF flows, Fed/CPI releases, Polymarket event facts, or token catalysts. Supports operators like site:, after:YYYY-MM-DD, and exact phrases.",
      strict: true,
      inputSchema: z.object({
        query: z
          .string()
          .trim()
          .min(2)
          .max(500)
          .describe("Focused web search query (supports site:, after:, exact quotes)."),
        count: z
          .number()
          .int()
          .min(1)
          .max(15)
          .describe("Number of search results to return (1-15, recommended 5)."),
        needContent: z
          .boolean()
          .describe("Set true only when full page excerpts are needed alongside summaries."),
      }),
      execute: async ({ query, count, needContent }) => {
        if (deps.webResearchGateway === undefined || !deps.webResearchGateway.enabled) {
          return {
            ok: false,
            error: "DeepSeek web search is not configured on this worker (DEEPSEEK_API_KEY missing).",
          };
        }

        const res = await deps.webResearchGateway.searchWeb({
          query,
          count,
          needContent,
        });

        if (!res.ok) {
          return { ok: false, error: res.error.message };
        }

        return { ok: true, query: res.value.query, results: res.value.results };
      },
    }),

    fetchWebPage: tool({
      description:
        "Fetch and read a full public web page as clean Markdown via DeepSeek Fetch API for deep thesis verification.",
      strict: true,
      inputSchema: z.object({
        url: z
          .string()
          .trim()
          .min(8)
          .max(2_048)
          .describe("Public HTTP/HTTPS article or filing URL returned by searchWeb or news."),
      }),
      execute: async ({ url }) => {
        if (deps.webResearchGateway === undefined || !deps.webResearchGateway.enabled) {
          return {
            ok: false,
            error: "DeepSeek web fetch is not configured on this worker (DEEPSEEK_API_KEY missing).",
          };
        }

        const res = await deps.webResearchGateway.fetchWebPage({ url });

        if (!res.ok) {
          return { ok: false, error: res.error.message };
        }

        return { ok: true, url: res.value.url, title: res.value.title, content: res.value.content };
      },
    }),

    getAgentWalletInfo: tool({
      description:
        "Inspect this autonomous agent's Coinbase CDP Solana Server Wallet balances, watched wallets, and watched X handles, returning an agent_wallet_info card.",
      strict: true,
      inputSchema: getAgentWalletInfoInputSchema,
      execute: async () => {
        const portfolio = await deps.portfolioService.getUnifiedPortfolio({
          walletId: agentNamespace,
          publicKey: agent.cdpWalletAddress,
          bypassCache: true,
        });

        if (!portfolio.ok) {
          return { ok: false, error: portfolio.error.message };
        }

        const solItem = portfolio.value.items.find(
          (item) => item.mintAddress === SOL_MINT_ADDRESS || item.symbol === "SOL",
        );

        const card: AgentWalletInfoCardContract = {
          type: "agent_wallet_info",
          agentName: agent.name,
          walletAddress: agent.cdpWalletAddress,
          status: agent.status,
          totalValueUsd: portfolio.value.totalBalance,
          solBalance: solItem?.balance ?? 0,
          holdings: portfolio.value.items.slice(0, 12).map((item) => ({
            symbol: item.symbol,
            mintAddress: item.mintAddress,
            logoUrl: item.icon.length > 0 ? item.icon : null,
            amount: item.amount,
            valueUsd: item.numericValue,
          })),
          watchedWallets: [...agent.watchWallets],
          watchedTwitter: [...agent.watchTwitter],
          lastActiveAt: agent.lastActiveAt ?? null,
        };

        deps.onToolCardProduced?.(card);

        return { ok: true, card };
      },
    }),

    getWatchedWalletActivity: tool({
      description:
        "Fetch recent Helius parsed transactions strictly for this agent's own wallet or one of its configured watched wallets.",
      strict: true,
      inputSchema: getWatchedWalletActivityInputSchema,
      execute: async ({ walletAddress, limit }) => {
        const target = walletAddress.trim();

        if (!allowedWalletSet.has(target)) {
          return {
            ok: false,
            error: "Wallet address is not in this agent's allowed watched wallet list.",
          };
        }

        const history = await deps.portfolioService.getTransactionHistory({
          publicKey: target,
          limit,
        });

        if (!history.ok) {
          return { ok: false, error: history.error.message };
        }

        return {
          ok: true,
          walletAddress: target,
          transactions: history.value.items,
        };
      },
    }),

    getAgentRecentActions: tool({
      description:
        "Recall recent autonomous decisions, trades, alerts, and thoughts logged by this agent for continuity.",
      strict: true,
      inputSchema: getAgentRecentActionsInputSchema,
      execute: async ({ limit }) => {
        const actions = await deps.agentRepository.listActionsForOwner(
          agent.id,
          agent.ownerWalletId,
          limit,
        );

        return {
          ok: true,
          actions: actions.map((item) => ({
            id: item.id,
            actionType: item.actionType,
            message: item.message,
            txSignature: item.txSignature ?? null,
            createdAt: item.createdAt,
          })),
        };
      },
    }),

    agentLongTermMemory: tool({
      description:
        "Save, recall, or forget long-term lessons, whale behavior notes, and winning trade insights in Relate by Neo4j isolated exclusively to this agent.",
      strict: true,
      inputSchema: agentLongTermMemoryInputSchema,
      execute: async ({ action, topicKey, note }) => {
        if (deps.memoryGraph === undefined) {
          return { ok: false, error: "Long-term graph memory is not configured." };
        }

        if (action === "save") {
          const cleanNote = (note ?? "").trim();

          if (cleanNote.length === 0) {
            return { ok: false, error: "A non-empty note is required when saving memory." };
          }

          if (containsPotentialSecret(topicKey) || containsPotentialSecret(cleanNote)) {
            return {
              ok: false,
              error: "Secrets, mnemonics, and private keys cannot be stored in memory.",
            };
          }

          await recordExplicitGraphMemory({
            memoryGraph: deps.memoryGraph,
            embeddingGenerator: deps.embeddingGenerator,
            walletId: agentNamespace,
            key: topicKey,
            serializedValue: cleanNote,
            occurredAt: deps.clock.nowDate(),
            logger: deps.logger,
          });

          return { ok: true, saved: true, topicKey };
        }

        if (action === "forget") {
          const cleanSlot = topicKey.trim();

          const closed = await deps.memoryGraph.closeSlot({
            walletId: agentNamespace,
            slot: cleanSlot,
            closedAt: deps.clock.nowDate(),
          });

          if (!closed.ok) {
            return { ok: false, error: closed.error.message };
          }

          if (closed.value || cleanSlot.startsWith("kv/")) {
            return { ok: true, forgotten: closed.value, topicKey: cleanSlot };
          }

          const kvSlot = `kv/${cleanSlot.toLowerCase()}`;

          const kvClosed = await deps.memoryGraph.closeSlot({
            walletId: agentNamespace,
            slot: kvSlot,
            closedAt: deps.clock.nowDate(),
          });

          if (!kvClosed.ok) {
            return { ok: false, error: kvClosed.error.message };
          }

          return { ok: true, forgotten: kvClosed.value, topicKey: kvSlot };
        }

        const queryText = (note ?? topicKey).trim();
        let queryVector: readonly number[] | null = null;

        if (deps.embeddingGenerator !== undefined && deps.embeddingGenerator.enabled) {
          const embedRes = await deps.embeddingGenerator.embedText(queryText);

          if (embedRes.ok) {
            queryVector = embedRes.value;
          }
        }

        const recalled = await deps.memoryGraph.recall({
          walletId: agentNamespace,
          queryVector,
          queryText,
          limit: 8,
        });

        if (!recalled.ok) {
          return { ok: false, error: recalled.error.message };
        }

        return {
          ok: true,
          facts: recalled.value.map((fact) => ({
            id: fact.id,
            slot: fact.slot,
            text: fact.text,
            score: fact.score,
            recordedAt: fact.recordedAt,
          })),
        };
      },
    }),

    setPriceAlert: tool({
      description:
        "Register a real-time price alert monitored by the shared price ring so the worker wakes this agent as soon as targetPriceUsd is crossed.",
      strict: true,
      inputSchema: setPriceAlertInputSchema,
      execute: async ({ mintAddress, symbol, direction, targetPriceUsd, note }) => {
        const cleanMint = mintAddress.trim();

        if (!decodeSolanaPublicKey(cleanMint).ok) {
          return { ok: false, error: "Invalid Solana token mint address." };
        }

        const existing = await deps.agentRepository.listPriceAlertsForAgent(agent.id, "active");

        if (existing.length >= MAX_ACTIVE_PRICE_ALERTS) {
          return {
            ok: false,
            error: `Maximum of ${String(MAX_ACTIVE_PRICE_ALERTS)} active price alerts reached.`,
          };
        }

        const created = await deps.agentRepository.createPriceAlert({
          id: Bun.randomUUIDv7(),
          agentId: agent.id,
          ownerWalletId: agent.ownerWalletId,
          mintAddress: cleanMint,
          symbol: symbol.trim().toUpperCase(),
          direction,
          targetPriceUsd,
          note: note.trim(),
        });

        return { ok: true, alert: created };
      },
    }),

    listPriceAlerts: tool({
      description: "List this agent's active price trigger alerts.",
      strict: true,
      inputSchema: listPriceAlertsInputSchema,
      execute: async () => {
        const alerts = await deps.agentRepository.listPriceAlertsForAgent(agent.id, "active");

        return { ok: true, alerts };
      },
    }),

    cancelPriceAlert: tool({
      description: "Cancel one of this agent's active price trigger alerts.",
      strict: true,
      inputSchema: cancelPriceAlertInputSchema,
      execute: async ({ alertId }) => {
        const cancelled = await deps.agentRepository.cancelPriceAlert(alertId, agent.id);

        return { ok: cancelled, alertId };
      },
    }),

    manageAgentWatchlist: tool({
      description:
        "Dynamically add or remove a watched Solana wallet or X handle on this agent (max 10 wallets, 10 handles).",
      strict: true,
      inputSchema: manageAgentWatchlistInputSchema,
      execute: async ({ action, value }) => {
        const trimmed = value.trim();
        const latestOpt = await deps.agentRepository.findById(agent.id);
        const currentAgent = latestOpt.present ? latestOpt.value : agent;
        let nextWallets = [...currentAgent.watchWallets];
        let nextTwitter = [...currentAgent.watchTwitter];

        if (action === "add_wallet") {
          if (!decodeSolanaPublicKey(trimmed).ok) {
            return { ok: false, error: "Invalid Solana wallet address." };
          }

          if (!nextWallets.includes(trimmed)) {
            if (nextWallets.length >= MAX_WATCHLIST_SIZE) {
              return { ok: false, error: "Maximum 10 watched wallets reached." };
            }

            nextWallets.push(trimmed);
          }
        } else if (action === "remove_wallet") {
          nextWallets = nextWallets.filter((w) => w !== trimmed);
        } else if (action === "add_twitter") {
          const handle = trimmed.replace(/^@+/u, "");

          if (!TWITTER_HANDLE_PATTERN.test(handle)) {
            return { ok: false, error: "Invalid X handle format." };
          }

          if (!nextTwitter.some((h) => h.toLowerCase() === handle.toLowerCase())) {
            if (nextTwitter.length >= MAX_WATCHLIST_SIZE) {
              return { ok: false, error: "Maximum 10 watched X handles reached." };
            }

            nextTwitter.push(handle);
          }
        } else {
          const handle = trimmed.replace(/^@+/u, "").toLowerCase();

          nextTwitter = nextTwitter.filter((h) => h.toLowerCase() !== handle);
        }

        const updated = await deps.agentRepository.updateWatchlists({
          agentId: agent.id,
          ownerWalletId: agent.ownerWalletId,
          watchWallets: nextWallets,
          watchTwitter: nextTwitter,
        });

        if (!updated.present) {
          return { ok: false, error: "Failed to persist updated watchlist." };
        }

        deps.onAddressesChanged?.();

        return {
          ok: true,
          watchWallets: updated.value.watchWallets,
          watchTwitter: updated.value.watchTwitter,
        };
      },
    }),

    updateAgentHeartbeat: tool({
      description:
        "Adjust this agent's scheduled heartbeat interval in minutes (5-1440) to monitor active positions faster or slow down when idle.",
      strict: true,
      inputSchema: updateAgentHeartbeatInputSchema,
      execute: async ({ heartbeatMinutes }) => {
        const latestOpt = await deps.agentRepository.findById(agent.id);
        const currentAgent = latestOpt.present ? latestOpt.value : agent;

        const nextTaskConfig: JsonObject = {
          ...currentAgent.taskConfig,
          heartbeatMinutes,
        };

        const updated = await deps.agentRepository.updateTaskConfig({
          agentId: agent.id,
          ownerWalletId: agent.ownerWalletId,
          taskConfig: nextTaskConfig,
        });

        if (!updated.present) {
          return { ok: false, error: "Failed to update heartbeat cadence." };
        }

        return { ok: true, heartbeatMinutes };
      },
    }),

    executeAgentSwap: tool({
      description:
        "Execute an autonomous Solana token swap from this agent's Coinbase CDP wallet via Jupiter Swap v2 after deterministic risk checks. Tracks PnL and triggers post-mortem learning on profitable exits.",
      strict: true,
      inputSchema: executeAgentSwapInputSchema,
      execute: async ({ inputMint, outputMint, amountDecimal, slippageBps }) => {
        const cleanInput = inputMint.trim();
        const cleanOutput = outputMint.trim();

        if (!decodeSolanaPublicKey(cleanInput).ok || !decodeSolanaPublicKey(cleanOutput).ok) {
          return { ok: false, error: "Invalid Solana input or output mint address." };
        }

        if (cleanInput === cleanOutput) {
          return { ok: false, error: "Input and output mints must differ." };
        }

        const riskCheck = await evaluateSwapRiskGuard({
          agent,
          inputMint: cleanInput,
          outputMint: cleanOutput,
          amountDecimal,
          tokenIntelligence: deps.tokenIntelligence,
          portfolioService: deps.portfolioService,
          pricePool: deps.pricePool,
          cache: deps.cache,
        });

        if (!riskCheck.allowed) {
          return { ok: false, error: riskCheck.reason ?? "Blocked by agent risk policy." };
        }

        const baseUnitsResult = await resolveAmountBaseUnits(
          cleanInput,
          amountDecimal,
          deps.transferBuilder,
        );

        if (!baseUnitsResult.ok) {
          return { ok: false, error: baseUnitsResult.error.message };
        }

        const boundedSlippage = Math.max(
          MIN_AGENT_SLIPPAGE_BPS,
          Math.min(MAX_AGENT_SLIPPAGE_BPS, Math.trunc(slippageBps)),
        );

        const built = await deps.swapService.buildSwapTransaction({
          takerPublicKey: agent.cdpWalletAddress,
          inputMint: cleanInput,
          outputMint: cleanOutput,
          amountBaseUnits: baseUnitsResult.value,
          slippageBps: boundedSlippage,
          gasless: false,
        });

        if (!built.ok) {
          return { ok: false, error: built.error.message };
        }

        const signed = await deps.walletGateway.signTransaction({
          address: agent.cdpWalletAddress,
          unsignedTransactionBase64: built.value.swapTransaction,
          idempotencyKey: Bun.randomUUIDv7(),
        });

        if (!signed.ok) {
          return { ok: false, error: signed.error.message };
        }

        const broadcast = await deps.transactionBroadcaster.broadcastSignedTransaction(signed.value);

        if (!broadcast.ok) {
          return { ok: false, error: broadcast.error.message };
        }

        const txSignature = broadcast.value;
        const executedAt = deps.clock.nowDate().toISOString();

        await recordTokenCooldown({
          cache: deps.cache,
          agent,
          mintAddress: cleanOutput,
        });

        const pnlSummary = await trackPositionAndPostMortem({
          deps,
          cleanInput,
          cleanOutput,
          amountDecimal,
          txSignature,
          executedAt,
        });

        const card = buildExecutedTxCard({
          actionKind: "swap",
          title: `Agent Swapped ${amountDecimal} ${cleanInput === SOL_MINT_ADDRESS ? "SOL" : cleanInput.slice(0, 6)}`,
          txSignature,
          inputSymbol: cleanInput === SOL_MINT_ADDRESS ? "SOL" : cleanInput.slice(0, 6),
          inputAmount: amountDecimal,
          outputSymbol: cleanOutput === SOL_MINT_ADDRESS ? "SOL" : cleanOutput.slice(0, 6),
          outputAmount: null,
          valueUsd: pnlSummary.tradeUsd,
          slippageBps: boundedSlippage,
          protocol: "Jupiter Swap v2",
          executedAt,
        });

        deps.onToolCardProduced?.(card);

        await deps.agentRepository.recordAction({
          id: Bun.randomUUIDv7(),
          agentId: agent.id,
          ownerWalletId: agent.ownerWalletId,
          actionType: "swap",
          message: `Swapped ${amountDecimal} from ${cleanInput} to ${cleanOutput}.`,
          txSignature,
          metadata: {
            inputMint: cleanInput,
            outputMint: cleanOutput,
            amountDecimal,
            amountBaseUnits: baseUnitsResult.value,
            slippageBps: boundedSlippage,
            jupiterRequestId: built.value.jupiterRequestId,
            realizedPnlUsd: pnlSummary.realizedPnlUsd,
            card,
          },
        });

        return { ok: true, txSignature, realizedPnlUsd: pnlSummary.realizedPnlUsd, card };
      },
    }),

    executeAgentTransfer: tool({
      description:
        "Sweep SOL or an SPL token from this agent's CDP wallet strictly back to the verified owner wallet public key (never arbitrary third parties). Returns a tx_executed card.",
      strict: true,
      inputSchema: executeAgentTransferInputSchema,
      execute: async ({ mint, amountDecimal }) => {
        if (deps.transferBuilder === undefined) {
          return { ok: false, error: "Solana transfer builder is not configured." };
        }

        const requestedMint = mint?.trim() ?? null;

        const normalizedMint =
          requestedMint === null || requestedMint.length === 0 || requestedMint === SOL_MINT_ADDRESS
            ? null
            : requestedMint;

        if (normalizedMint !== null && !decodeSolanaPublicKey(normalizedMint).ok) {
          return { ok: false, error: "Invalid SPL mint address." };
        }

        const builtTx = await deps.transferBuilder.buildUnsignedTransfer({
          fromPublicKey: agent.cdpWalletAddress,
          recipientPublicKey: agent.ownerPublicKey,
          mint: normalizedMint,
          amountDecimal,
        });

        if (!builtTx.ok) {
          return { ok: false, error: builtTx.error.message };
        }

        const signed = await deps.walletGateway.signTransaction({
          address: agent.cdpWalletAddress,
          unsignedTransactionBase64: builtTx.value.transactionBase64,
          idempotencyKey: Bun.randomUUIDv7(),
        });

        if (!signed.ok) {
          return { ok: false, error: signed.error.message };
        }

        const broadcast = await deps.transactionBroadcaster.broadcastSignedTransaction(signed.value);

        if (!broadcast.ok) {
          return { ok: false, error: broadcast.error.message };
        }

        const txSignature = broadcast.value;
        const symbol = normalizedMint === null ? "SOL" : normalizedMint.slice(0, 6);

        const card = buildExecutedTxCard({
          actionKind: "transfer",
          title: `Transferred ${amountDecimal} ${symbol} to Owner`,
          txSignature,
          inputSymbol: symbol,
          inputAmount: amountDecimal,
          outputSymbol: null,
          outputAmount: null,
          valueUsd: null,
          slippageBps: null,
          protocol: normalizedMint === null ? "Solana SystemProgram" : "Solana SPL Token",
          executedAt: deps.clock.nowDate().toISOString(),
        });

        deps.onToolCardProduced?.(card);

        await deps.agentRepository.recordAction({
          id: Bun.randomUUIDv7(),
          agentId: agent.id,
          ownerWalletId: agent.ownerWalletId,
          actionType: "transfer",
          message: `Transferred ${amountDecimal} ${symbol} back to owner ${agent.ownerPublicKey}.`,
          txSignature,
          metadata: {
            recipient: agent.ownerPublicKey,
            mint: normalizedMint ?? SOL_MINT_ADDRESS,
            amountDecimal,
            card,
          },
        });

        return { ok: true, txSignature, card };
      },
    }),

    notifyOwner: tool({
      description:
        "Send a push notification alert to the agent owner's mobile device and log an agent_alert card.",
      strict: true,
      inputSchema: notifyOwnerInputSchema,
      execute: async ({ severity, title, body, recommendedAction, txSignature }) => {
        await deps.pushQueue.enqueue({
          walletId: agent.ownerWalletId,
          title,
          body,
          eventType: "AGENT_ALERT",
          signature: txSignature ?? undefined,
        });

        const card: AgentAlertCardContract = {
          type: "agent_alert",
          severity,
          title,
          summary: body,
          triggerSource: mapTriggerSource(signal.type),
          recommendedAction,
          txSignature,
        };

        deps.onToolCardProduced?.(card);

        await deps.agentRepository.recordAction({
          id: Bun.randomUUIDv7(),
          agentId: agent.id,
          ownerWalletId: agent.ownerWalletId,
          actionType: "alert",
          message: `${title}: ${body}`,
          txSignature: txSignature ?? undefined,
          metadata: { severity, title, body, card },
        });

        return { ok: true, notified: true, card };
      },
    }),
  };
}
