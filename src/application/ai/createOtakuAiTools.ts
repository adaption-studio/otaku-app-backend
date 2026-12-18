import { tool } from "ai";
import { z } from "zod";

import { createOtakuExtendedToolExecutors } from "@/application/ai/otakuExtendedToolExecutors.ts";
import { createOtakuTriggerToolExecutors } from "@/application/ai/otakuTriggerToolExecutors.ts";
import { createOtakuYieldToolExecutors } from "@/application/ai/otakuYieldToolExecutors.ts";
import {
  buildPerpPositionsCard,
  buildPredictionPositionsCard,
  buildStudioFeesCard,
  extractPerpPositions,
  formatFixedDecimalWithoutScientific,
  normalizePerpMarketBaseSymbol,
} from "@/application/ai/positionCardMappers.ts";
import {
  containsPotentialSecret,
  recordExplicitGraphMemory,
} from "@/application/ai/memoryExtractionService.ts";
import type { TokenCleanupApplicationService } from "@/application/cleanup/cleanupUseCases.ts";
import type { MarketDiscoveryApplicationService } from "@/application/market/marketUseCases.ts";
import type { PerpsApplicationService } from "@/application/perps/perpsUseCases.ts";
import type { PortfolioApplicationService } from "@/application/portfolio/portfolioUseCases.ts";
import type { PredictionMarketApplicationService } from "@/application/prediction/predictionUseCases.ts";
import type { SwapApplicationService } from "@/application/swap/swapUseCases.ts";
import type { StudioApplicationService } from "@/application/studio/studioUseCases.ts";
import type { TriggerOrderApplicationService } from "@/application/trigger/triggerUseCases.ts";
import type { YieldApplicationService } from "@/application/yield/yieldUseCases.ts";
import type {
  AgentMemoryGraphRepository,
  AiMemoryRepository,
  ChatHistoryRepository,
  CryptoNewsAndSocialGateway,
  SolanaTransferBuilder,
  TextEmbeddingGenerator,
  TokenIntelligenceGateway,
} from "@/domain/ai/ports.ts";
import type { TransactionHistoryGateway } from "@/domain/portfolio/ports.ts";
import {
  assistantTxProposalSchema,
  type AssistantTxProposal,
  type CardLoadingContract,
  type OtakuCardContract,
  type TokenInfoContract,
  type TokenLaunchCardContract,
} from "@/domain/ai/schemas.ts";
import type { MarketDiscoverTab } from "@/domain/market/ports.ts";
import type { Clock, RateLimiter } from "@/domain/shared/ports.ts";
import { parseDecimalToBaseUnits } from "@/infrastructure/solana/solanaTransferBuilder.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { decodeSolanaPublicKey } from "@/security/base58.ts";
import { jsonValueSchema, type JsonObject, type JsonValue } from "@/shared/json.ts";

export interface OtakuAiToolDependencies {
  readonly walletId: string;
  readonly publicKey: string;
  readonly memoryRepository: AiMemoryRepository;
  readonly portfolioService: PortfolioApplicationService;
  readonly marketService: MarketDiscoveryApplicationService;
  readonly tokenIntelligence: TokenIntelligenceGateway;
  readonly swapService?: SwapApplicationService | undefined;
  readonly studioService?: StudioApplicationService | undefined;
  readonly cleanupService?: TokenCleanupApplicationService | undefined;
  readonly predictionService?: PredictionMarketApplicationService | undefined;
  readonly perpsService?: PerpsApplicationService | undefined;
  readonly triggerService?: TriggerOrderApplicationService | undefined;
  readonly yieldService?: YieldApplicationService | undefined;
  readonly transferBuilder?: SolanaTransferBuilder | undefined;
  readonly chatRepository?: ChatHistoryRepository | undefined;
  readonly transactionGateway?: TransactionHistoryGateway | undefined;
  readonly newsSocialGateway?: CryptoNewsAndSocialGateway | undefined;
  readonly rateLimiter?: RateLimiter | undefined;
  readonly memoryGraph?: AgentMemoryGraphRepository | undefined;
  readonly embeddingGenerator?: TextEmbeddingGenerator | undefined;
  readonly onCardLoading?: ((loading: CardLoadingContract) => void) | undefined;
  readonly onTransactionProposal?: ((proposal: AssistantTxProposal) => void) | undefined;
  readonly onTokenDetailsFetched?: ((token: TokenInfoContract) => void) | undefined;
  readonly onPreliminaryCard?: ((card: OtakuCardContract) => void) | undefined;
  readonly clock: Clock;
  readonly logger: Logger;
}

function mapCategoryToMarketTab(
  category: "trending" | "new_pairs" | "market_cap" | "volume" | "top_picks" | "gainers" | "stocks",
): MarketDiscoverTab {
  switch (category) {
    case "new_pairs":
      return "new";
    case "market_cap":
      return "market_cap";
    case "volume":
      return "volume";
    case "gainers":
      return "gainers";
    case "stocks":
      return "stocks";
    case "top_picks":
    case "trending":
      return "trending";
  }
}

const MAX_PROPOSED_TX_BYTES = 12_288;

const txStringFieldSchema = z.union([
  z.object({ transaction: z.string().trim().min(32) }),
  z.object({ serializedTransaction: z.string().trim().min(32) }),
]);

type MarketSortBy =
  | "default"
  | "price_desc"
  | "price_asc"
  | "change_24h_desc"
  | "change_24h_asc"
  | "market_cap_desc"
  | "volume_24h_desc";

type SearchSortBy =
  | "relevance"
  | "price_desc"
  | "price_asc"
  | "change_24h_desc"
  | "market_cap_desc"
  | "volume_24h_desc";

interface TokenFilterCriteria {
  readonly minPriceUsd: number | null;
  readonly maxPriceUsd: number | null;
  readonly minMarketCapUsd: number | null;
  readonly maxMarketCapUsd: number | null;
  readonly minVolume24hUsd: number | null;
  readonly minChange24hPct: number | null;
  readonly maxChange24hPct: number | null;
}

interface FilterableTokenRow {
  readonly name: string;
  readonly symbol: string;
  readonly address: string;
  readonly iconUrl: string;
  readonly price: number | null;
  readonly priceChange: number | null;
  readonly marketCap: number | null;
  readonly volume: number | null;
}

function matchesTokenFilter(item: FilterableTokenRow, criteria: TokenFilterCriteria): boolean {
  if (criteria.minPriceUsd !== null && (item.price === null || item.price < criteria.minPriceUsd)) {
    return false;
  }

  if (criteria.maxPriceUsd !== null && (item.price === null || item.price > criteria.maxPriceUsd)) {
    return false;
  }

  if (
    criteria.minMarketCapUsd !== null &&
    (item.marketCap === null || item.marketCap < criteria.minMarketCapUsd)
  ) {
    return false;
  }

  if (
    criteria.maxMarketCapUsd !== null &&
    (item.marketCap === null || item.marketCap > criteria.maxMarketCapUsd)
  ) {
    return false;
  }

  if (
    criteria.minVolume24hUsd !== null &&
    (item.volume === null || item.volume < criteria.minVolume24hUsd)
  ) {
    return false;
  }

  if (
    criteria.minChange24hPct !== null &&
    (item.priceChange === null || item.priceChange < criteria.minChange24hPct)
  ) {
    return false;
  }

  if (
    criteria.maxChange24hPct !== null &&
    (item.priceChange === null || item.priceChange > criteria.maxChange24hPct)
  ) {
    return false;
  }

  return true;
}

function sortTokenRows(
  rows: readonly FilterableTokenRow[],
  sortBy: MarketSortBy | SearchSortBy,
): FilterableTokenRow[] {
  const copy = [...rows];

  if (sortBy === "default" || sortBy === "relevance") {
    return copy;
  }

  const numOrNegInf = (val: number | null): number => (val !== null && Number.isFinite(val) ? val : -Infinity);
  const numOrPosInf = (val: number | null): number => (val !== null && Number.isFinite(val) ? val : Infinity);

  copy.sort((a, b) => {
    switch (sortBy) {
      case "price_desc":
        return numOrNegInf(b.price) - numOrNegInf(a.price);
      case "price_asc":
        return numOrPosInf(a.price) - numOrPosInf(b.price);
      case "change_24h_desc":
        return numOrNegInf(b.priceChange) - numOrNegInf(a.priceChange);
      case "change_24h_asc":
        return numOrPosInf(a.priceChange) - numOrPosInf(b.priceChange);
      case "market_cap_desc":
        return numOrNegInf(b.marketCap) - numOrNegInf(a.marketCap);
      case "volume_24h_desc":
        return numOrNegInf(b.volume) - numOrNegInf(a.volume);
    }
  });

  return copy;
}

function formatToolError(error: Error | string): string {
  return error instanceof Error ? error.message : error;
}

async function enforcePrepareQuota(deps: OtakuAiToolDependencies): Promise<string | undefined> {
  if (deps.rateLimiter === undefined) {
    return undefined;
  }

  const decision = await deps.rateLimiter.consume({
    scopeKey: `ai:tx_prepare:${deps.walletId}`,
    maxRequests: 10,
    windowSeconds: 60,
  });

  if (!decision.allowed) {
    deps.logger.warn({
      event: "security.rate_limited",
      detail: `ai_tx_prepare walletId=${deps.walletId}`,
    });

    return "Too many transaction proposals requested. Please wait a moment before preparing another.";
  }

  return undefined;
}

const STUDIO_SOL_MINT = "So11111111111111111111111111111111111111112";

const STUDIO_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const ALLOCATION_PALETTE: readonly string[] = [
  "#27C840",
  "#3B82F6",
  "#F59E0B",
  "#A855F7",
  "#EC4899",
];

function safeOptionalHttpsUrl(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }

  const trimmed = raw.trim();

  if (!trimmed.startsWith("https://")) {
    return null;
  }

  try {
    const parsed = new URL(trimmed);

    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

const predictionListEnvelopeSchema = z.object({
  data: z
    .array(
      z.object({
        eventId: z.string().optional(),
        id: z.string().optional(),
        title: z.string().optional(),
        metadata: z
          .object({
            title: z.string().optional(),
            imageUrl: z.string().nullable().optional(),
          })
          .optional(),
        imageUrl: z.string().nullable().optional(),
        category: z.string().optional(),
        volumeUsd: z.union([z.number(), z.string()]).optional(),
        isLive: z.boolean().optional(),
        markets: z
          .array(
            z.object({
              marketId: z.string().optional(),
              id: z.string().optional(),
              title: z.string().optional(),
              metadata: z.object({ title: z.string().optional() }).optional(),
              pricing: z
                .object({
                  buyYesPriceUsd: z.number().optional(),
                  buyNoPriceUsd: z.number().optional(),
                })
                .optional(),
            }),
          )
          .optional(),
      }),
    )
    .optional(),
});

const perpMarketRowSchema = z.object({
  symbol: z.string(),
  baseSymbol: z.string().optional(),
  markPriceUsd: z.number().optional(),
  markPrice: z.number().optional(),
  change24hPct: z.number().nullable().optional(),
  fundingRatePct: z.number().nullable().optional(),
  openInterestUsd: z.number().nullable().optional(),
  maxLeverage: z.number().nullable().optional(),
});

const perpMarketsEnvelopeSchema = z.object({
  markets: z.union([
    z.array(perpMarketRowSchema),
    z.object({ markets: z.array(perpMarketRowSchema) }),
    z.object({ data: z.array(perpMarketRowSchema) }),
  ]),
});

function extractPerpMarketRows(overviewValue: JsonValue) {
  const parsed = perpMarketsEnvelopeSchema.safeParse(overviewValue);

  if (!parsed.success) {
    return [];
  }

  const inner = parsed.data.markets;

  if (Array.isArray(inner)) {
    return inner;
  }

  if ("markets" in inner) {
    return inner.markets;
  }

  return inner.data;
}

function finalizeAndEmitProposal(
  deps: OtakuAiToolDependencies,
  input: {
    readonly kind: AssistantTxProposal["kind"];
    readonly transactionBase64: string;
    readonly advisoryTitle: string;
    readonly submitMode?:
      | "rpc"
      | "jupiter_studio"
      | "jupiter_prediction"
      | "jupiter_trigger_create_price"
      | "jupiter_trigger_cancel_price"
      | "jupiter_trigger_create_dca"
      | "jupiter_trigger_cancel_dca"
      | "yield_xyz_rpc"
      | undefined;
    readonly studioMeta?: { readonly mint: string; readonly content?: string | undefined } | undefined;
    readonly predictionMeta?: { readonly executionContext: JsonObject } | undefined;
    readonly triggerMeta?: { readonly requestId: string; readonly orderId?: string | undefined } | undefined;
    readonly yieldMeta?:
      | {
          readonly transactionId: string;
          readonly actionId: string;
          readonly yieldId: string;
          readonly stepIndex: number;
          readonly totalSteps: number;
        }
      | undefined;
  },
): { readonly ok: true; readonly proposal: AssistantTxProposal } | { readonly ok: false; readonly error: string } {
  const cleanTitle = input.advisoryTitle.trim().slice(0, 120);

  const parsed = assistantTxProposalSchema.safeParse({
    id: `prop_${Bun.randomUUIDv7()}`,
    kind: input.kind,
    transactionBase64: input.transactionBase64,
    advisoryTitle: cleanTitle.length > 0 ? cleanTitle : undefined,
    submitMode: input.submitMode,
    studioMeta: input.studioMeta,
    predictionMeta: input.predictionMeta,
    triggerMeta: input.triggerMeta,
    yieldMeta: input.yieldMeta,
  });

  if (!parsed.success) {
    return {
      ok: false,
      error: "Prepared transaction exceeded size bounds or failed base64 format checks.",
    };
  }

  const decodedBytes = Buffer.from(parsed.data.transactionBase64, "base64").byteLength;

  if (decodedBytes < 32 || decodedBytes > MAX_PROPOSED_TX_BYTES) {
    return {
      ok: false,
      error: "Prepared transaction byte size is outside allowed security limits.",
    };
  }

  deps.onTransactionProposal?.(parsed.data);

  return { ok: true, proposal: parsed.data };
}

export function createOtakuToolExecutors(deps: OtakuAiToolDependencies) {
  const extended = createOtakuExtendedToolExecutors({
    walletId: deps.walletId,
    publicKey: deps.publicKey,
    portfolioService: deps.portfolioService,
    tokenIntelligence: deps.tokenIntelligence,
    chatRepository: deps.chatRepository,
    transactionGateway: deps.transactionGateway,
    newsSocialGateway: deps.newsSocialGateway,
    onCardLoading: deps.onCardLoading,
    onPreliminaryCard: deps.onPreliminaryCard,
  });

  const triggerExecutors = createOtakuTriggerToolExecutors({
    walletId: deps.walletId,
    publicKey: deps.publicKey,
    triggerService: deps.triggerService,
    tokenIntelligence: deps.tokenIntelligence,
    transferBuilder: deps.transferBuilder,
    onCardLoading: deps.onCardLoading,
    onPreliminaryCard: deps.onPreliminaryCard,
    enforcePrepareQuota: () => enforcePrepareQuota(deps),
    emitProposal: (proposalInput) => finalizeAndEmitProposal(deps, proposalInput),
  });

  const yieldExecutors = createOtakuYieldToolExecutors({
    publicKey: deps.publicKey,
    yieldService: deps.yieldService,
    onCardLoading: deps.onCardLoading,
    onPreliminaryCard: deps.onPreliminaryCard,
    enforcePrepareQuota: () => enforcePrepareQuota(deps),
    emitProposal: (proposalInput) => finalizeAndEmitProposal(deps, proposalInput),
  });

  return {
    ...extended,
    ...triggerExecutors,
    ...yieldExecutors,
    agentMemory: async ({
      action,
      key,
      valueJson,
    }: {
      readonly action: "save" | "load" | "clear";
      readonly key: string;
      readonly valueJson: string | null;
    }) => {
      try {
        const cleanKey = key.trim();

        if (action === "save") {
          if (valueJson === null || valueJson.trim().length === 0) {
            return { ok: false, error: "valueJson is required when action is 'save'." };
          }

          let parsedValue = jsonValueSchema.safeParse(valueJson);

          try {
            parsedValue = jsonValueSchema.safeParse(JSON.parse(valueJson));
          } catch {
            parsedValue = jsonValueSchema.safeParse(valueJson);
          }

          if (!parsedValue.success) {
            return { ok: false, error: "valueJson must be valid JSON or a plain string." };
          }

          const serializedValue = JSON.stringify(parsedValue.data);

          if (containsPotentialSecret(cleanKey) || containsPotentialSecret(serializedValue)) {
            deps.logger.warn({
              event: "ai.tool.agent_memory_secret_blocked",
              detail: `walletId=${deps.walletId}`,
            });

            return {
              ok: false,
              error: "Private keys, seed phrases, and mnemonics cannot be stored in memory.",
            };
          }

          const now = deps.clock.nowDate();
          await deps.memoryRepository.setKey(deps.walletId, cleanKey, parsedValue.data, now);

          if (deps.memoryGraph !== undefined) {
            await recordExplicitGraphMemory({
              memoryGraph: deps.memoryGraph,
              embeddingGenerator: deps.embeddingGenerator,
              walletId: deps.walletId,
              key: cleanKey,
              serializedValue,
              occurredAt: now,
              logger: deps.logger,
            });
          }

          return { ok: true, message: `Saved memory key '${cleanKey}'.` };
        }

        if (action === "load") {
          const all = await deps.memoryRepository.getAll(deps.walletId);
          const entry = all[cleanKey];

          return {
            ok: true,
            key: cleanKey,
            exists: entry !== undefined,
            data: entry ?? null,
          };
        }

        if (cleanKey === "all") {
          await deps.memoryRepository.clearAll(deps.walletId);

          if (deps.memoryGraph !== undefined) {
            try {
              await deps.memoryGraph.clearWalletMemory(deps.walletId);
            } catch (graphError) {
              deps.logger.warn({
                event: "ai.tool.memory_graph_clear_failed",
                detail: graphError instanceof Error ? graphError.message : String(graphError),
              });
            }
          }

          return { ok: true, message: "Cleared all user memory." };
        }

        const removed = await deps.memoryRepository.deleteKey(deps.walletId, cleanKey);

        if (deps.memoryGraph !== undefined) {
          try {
            await deps.memoryGraph.closeSlot({
              walletId: deps.walletId,
              slot: `kv/${cleanKey.toLowerCase()}`,
              closedAt: deps.clock.nowDate(),
            });
          } catch (graphError) {
            deps.logger.warn({
              event: "ai.tool.memory_graph_close_slot_failed",
              detail: graphError instanceof Error ? graphError.message : String(graphError),
            });
          }
        }

        return { ok: true, removed, key: cleanKey };
      } catch (error) {
        deps.logger.error({
          event: "ai.tool.agent_memory_error",
          detail: formatToolError(error instanceof Error ? error : String(error)),
        });

        return { ok: false, error: "Memory operation failed." };
      }
    },

    getMarketData: async ({
      category,
      limit,
      minPriceUsd = null,
      maxPriceUsd = null,
      minMarketCapUsd = null,
      maxMarketCapUsd = null,
      minVolume24hUsd = null,
      minChange24hPct = null,
      maxChange24hPct = null,
      sortBy = "default",
    }: {
      readonly category:
        | "trending"
        | "new_pairs"
        | "market_cap"
        | "volume"
        | "top_picks"
        | "gainers"
        | "stocks";
      readonly limit: number;
      readonly minPriceUsd?: number | null | undefined;
      readonly maxPriceUsd?: number | null | undefined;
      readonly minMarketCapUsd?: number | null | undefined;
      readonly maxMarketCapUsd?: number | null | undefined;
      readonly minVolume24hUsd?: number | null | undefined;
      readonly minChange24hPct?: number | null | undefined;
      readonly maxChange24hPct?: number | null | undefined;
      readonly sortBy?: MarketSortBy | undefined;
    }) => {
      try {
        deps.onCardLoading?.({
          cardType: "token_list",
          toolName: "getMarketData",
          label: "Fetching live Solana market data…",
          status: "loading",
        });

        const tab = mapCategoryToMarketTab(category);

        const effectiveSortBy: MarketSortBy =
          category === "gainers" && sortBy === "default" ? "change_24h_desc" : sortBy;

        const hasFilters =
          minPriceUsd !== null ||
          maxPriceUsd !== null ||
          minMarketCapUsd !== null ||
          maxMarketCapUsd !== null ||
          minVolume24hUsd !== null ||
          minChange24hPct !== null ||
          maxChange24hPct !== null ||
          effectiveSortBy !== "default";

        const fetchLimit = hasFilters ? Math.max(limit, 40) : limit;

        const result = await deps.marketService.listTokens({
          tab,
          limit: fetchLimit,
          walletId: deps.walletId,
        });

        if (!result.ok) {
          deps.logger.warn({
            event: "ai.tool.get_market_data_failed",
            detail: `category=${category} reason=${result.error.message}`,
          });

          return { ok: false, error: result.error.message };
        }

        const criteria: TokenFilterCriteria = {
          minPriceUsd,
          maxPriceUsd,
          minMarketCapUsd,
          maxMarketCapUsd,
          minVolume24hUsd,
          minChange24hPct,
          maxChange24hPct,
        };

        const filtered: FilterableTokenRow[] = [];

        for (const item of result.value.items) {
          const row: FilterableTokenRow = {
            name: item.name,
            symbol: item.symbol,
            address: item.mint,
            iconUrl: item.icon,
            price: item.price,
            priceChange: item.priceChange,
            marketCap: item.marketCap,
            volume: item.volume,
          };

          if (matchesTokenFilter(row, criteria)) {
            filtered.push(row);
          }
        }

        const sorted = sortTokenRows(filtered, effectiveSortBy).slice(0, limit);

        const rankedTokens = sorted.map((token, idx) => ({
          rank: idx + 1,
          ...token,
        }));

        if (rankedTokens.length > 0 && deps.onPreliminaryCard !== undefined) {
          const titleByCategory: Record<typeof category, string> = {
            trending: "Trending Solana Tokens",
            new_pairs: "New Solana Pairs",
            market_cap: "Top Solana Market Cap",
            volume: "Top Solana Volume",
            top_picks: "Top Solana Picks",
            gainers: "Top Solana Gainers",
            stocks: "Tokenized Stocks on Solana",
          };

          deps.onPreliminaryCard({
            type: "token_list",
            title: titleByCategory[category],
            category,
            tokens: rankedTokens.slice(0, 6).map((token) => ({
              name: token.name,
              ticker: token.symbol,
              mintAddress: token.address,
              logoUrl: token.iconUrl || null,
              priceUsd: token.price,
              priceChange24h: token.priceChange,
              marketCapUsd: token.marketCap,
              volume24hUsd: token.volume,
              isVerified: null,
            })),
          });
        }

        return {
          ok: true,
          category,
          sortBy: effectiveSortBy,
          currency: result.value.currency,
          totalMatched: filtered.length,
          tokens: rankedTokens,
        };
      } catch (error) {
        return { ok: false, error: formatToolError(error instanceof Error ? error : String(error)) };
      }
    },

    getTokenDetails: async ({ mint }: { readonly mint: string }) => {
      const cleanMint = mint.trim();

      if (!decodeSolanaPublicKey(cleanMint).ok) {
        return {
          ok: false,
          error: "Invalid Solana token mint address. Call searchTokens first to get a valid mint.",
        };
      }

      deps.onCardLoading?.({
        cardType: "token_overview",
        toolName: "getTokenDetails",
        label: "Fetching token metrics, chart & audit…",
        status: "loading",
      });

      const result = await deps.tokenIntelligence.fetchTokenDetails(cleanMint);

      if (!result.ok) {
        return { ok: false, error: result.error.message };
      }

      deps.onTokenDetailsFetched?.(result.value);

      if (deps.onPreliminaryCard !== undefined) {
        const tk = result.value;

        deps.onPreliminaryCard({
          type: "token_overview",
          name: tk.name,
          ticker: tk.symbol,
          mintAddress: tk.address,
          logoUrl: tk.iconUrl || null,
          priceUsd: tk.price,
          priceChange24h: tk.priceChange,
          isVerified: tk.audit === "pass",
          securityLevel: tk.audit === "pass" ? "healthy" : tk.audit === "warn" ? "low" : null,
          securityLabel:
            tk.audit === "pass"
              ? "Verified Audit"
              : tk.audit === "warn"
                ? "Caution"
                : null,
          alert: tk.alert,
          description: tk.description,
          aiReview: null,
          marketCapUsd: tk.marketCap,
          liquidityUsd: tk.liquidity,
          volume24hUsd: tk.volume,
          dexPaid: tk.dexPaid,
          insidersPct: tk.insiders,
          devHoldingsPct: tk.devHoldings,
          top10HoldersPct: tk.topHolders,
          holderCount: tk.holderCount,
          audit: tk.audit,
          websiteUrl: tk.websiteUrl,
          twitterUrl: tk.twitterUrl,
          telegramUrl: tk.telegramUrl,
          chartData:
            tk.chartData !== null && tk.chartData.length >= 2
              ? tk.chartData.map((pt) => ({ time: pt.time, value: pt.value }))
              : null,
        });
      }

      // Keep raw chartData server-side for UI stream hydration so the LLM never wastes output tokens copying OHLCV arrays.
      return {
        ok: true,
        token: {
          ...result.value,
          chartData: null,
          hasChartData: result.value.chartData !== null && result.value.chartData.length >= 2,
        },
      };
    },

    searchTokens: async ({
      query,
      limit,
      minMarketCapUsd = null,
      maxMarketCapUsd = null,
      minVolume24hUsd = null,
      minChange24hPct = null,
      sortBy = "relevance",
    }: {
      readonly query: string;
      readonly limit: number;
      readonly minMarketCapUsd?: number | null | undefined;
      readonly maxMarketCapUsd?: number | null | undefined;
      readonly minVolume24hUsd?: number | null | undefined;
      readonly minChange24hPct?: number | null | undefined;
      readonly sortBy?: SearchSortBy | undefined;
    }) => {
      const hasFilters =
        minMarketCapUsd !== null ||
        maxMarketCapUsd !== null ||
        minVolume24hUsd !== null ||
        minChange24hPct !== null ||
        sortBy !== "relevance";

      deps.onCardLoading?.({
        cardType: "token_list",
        toolName: "searchTokens",
        label: `Searching Solana tokens for '${query.trim()}'…`,
        status: "loading",
      });

      const result = await deps.tokenIntelligence.searchTokens(
        query.trim(),
        hasFilters ? Math.max(limit, 20) : limit,
      );

      if (!result.ok) {
        return { ok: false, error: result.error.message };
      }

      const criteria: TokenFilterCriteria = {
        minPriceUsd: null,
        maxPriceUsd: null,
        minMarketCapUsd,
        maxMarketCapUsd,
        minVolume24hUsd,
        minChange24hPct,
        maxChange24hPct: null,
      };

      const filtered: FilterableTokenRow[] = [];

      for (const item of result.value) {
        if (matchesTokenFilter(item, criteria)) {
          filtered.push(item);
        }
      }

      const rankedTokens = sortTokenRows(filtered, sortBy)
        .slice(0, limit)
        .map((token, idx) => ({
          rank: idx + 1,
          ...token,
        }));

      if (rankedTokens.length > 0 && deps.onPreliminaryCard !== undefined) {
        deps.onPreliminaryCard({
          type: "token_list",
          title: `Search: ${query.trim()}`,
          category: "search",
          tokens: rankedTokens.slice(0, 6).map((token) => ({
            name: token.name,
            ticker: token.symbol,
            mintAddress: token.address,
            logoUrl: safeOptionalHttpsUrl(token.iconUrl),
            priceUsd: token.price,
            priceChange24h: token.priceChange,
            marketCapUsd: token.marketCap,
            volume24hUsd: token.volume,
            isVerified: null,
          })),
        });
      }

      return {
        ok: true,
        sortBy,
        totalMatched: filtered.length,
        tokens: rankedTokens,
      };
    },

    checkTokenSafety: async ({ mint }: { readonly mint: string }) => {
      const cleanMint = mint.trim();

      if (!decodeSolanaPublicKey(cleanMint).ok) {
        return { ok: false, error: "Invalid Solana token mint address." };
      }

      deps.onCardLoading?.({
        cardType: "token_overview",
        toolName: "checkTokenSafety",
        label: "Auditing on-chain token safety…",
        status: "loading",
      });

      const result = await deps.tokenIntelligence.checkTokenSafety(cleanMint);

      if (!result.ok) {
        return { ok: false, error: result.error.message };
      }

      return { ok: true, report: result.value };
    },

    analyzeWallet: async ({ address }: { readonly address: string | null }) => {
      const target = address !== null ? address.trim() : deps.publicKey;

      if (!decodeSolanaPublicKey(target).ok) {
        return { ok: false, error: "Invalid Solana wallet address." };
      }

      const isOwnWallet = target === deps.publicKey;

      deps.onCardLoading?.({
        cardType: isOwnWallet ? "portfolio_snapshot" : "wallet_preview",
        toolName: "analyzeWallet",
        label: isOwnWallet ? "Inspecting your portfolio…" : "Inspecting wallet balances…",
        status: "loading",
      });

      const portfolio = await deps.portfolioService.getUnifiedPortfolio({
        walletId: deps.walletId,
        publicKey: target,
        bypassCache: false,
      });

      if (!portfolio.ok) {
        return { ok: false, error: portfolio.error.message };
      }

      if (deps.onPreliminaryCard !== undefined) {
        if (isOwnWallet) {
          const totalUsd = Math.max(0.0001, portfolio.value.totalBalance);

          deps.onPreliminaryCard({
            type: "portfolio_snapshot",
            totalValueUsd: portfolio.value.totalBalance,
            change24hPct: portfolio.value.totalChange.percentage,
            allocations: portfolio.value.items.slice(0, 5).map((item, idx) => ({
              symbol: item.symbol,
              mintAddress: item.mintAddress,
              percentage: Math.min(100, Math.max(0, (item.numericValue / totalUsd) * 100)),
              valueUsd: item.numericValue,
              color: ALLOCATION_PALETTE[idx % ALLOCATION_PALETTE.length] ?? "#3B82F6",
            })),
            topMovers: portfolio.value.items.slice(0, 4).map((item) => ({
              symbol: item.symbol,
              mintAddress: item.mintAddress,
              change24hPct: item.change,
            })),
          });
        } else {
          const nativeSolItem = portfolio.value.items.find((item) => item.symbol === "SOL");

          deps.onPreliminaryCard({
            type: "wallet_preview",
            address: target,
            domainName: null,
            totalValueUsd: portfolio.value.totalBalance,
            solBalance: nativeSolItem !== undefined ? nativeSolItem.balance : 0,
            holdings: portfolio.value.items.slice(0, 8).map((item) => ({
              symbol: item.symbol,
              mintAddress: item.mintAddress,
              logoUrl: safeOptionalHttpsUrl(item.icon),
              amount: item.amount,
              valueUsd: item.numericValue,
            })),
            recentActivity: [],
          });
        }
      }

      return {
        ok: true,
        wallet: target,
        currency: portfolio.value.currency,
        totalBalance: portfolio.value.totalBalance,
        totalChange24h: portfolio.value.totalChange,
        tokenCount: portfolio.value.items.length,
        collectibleCount: portfolio.value.collectibles.length,
        topHoldings: portfolio.value.items.slice(0, 10),
      };
    },

    getWalletTransactionHistory: async ({
      address,
      limit,
    }: {
      readonly address: string | null;
      readonly limit: number;
    }) => {
      const target = address !== null ? address.trim() : deps.publicKey;

      if (!decodeSolanaPublicKey(target).ok) {
        return { ok: false, error: "Invalid Solana wallet address." };
      }

      deps.onCardLoading?.({
        cardType: "wallet_tx_history",
        toolName: "getWalletTransactionHistory",
        label: "Loading recent on-chain activity…",
        status: "loading",
      });

      const result = await deps.portfolioService.getTransactionHistory({
        publicKey: target,
        limit,
      });

      if (!result.ok) {
        return { ok: false, error: result.error.message };
      }

      if (deps.onPreliminaryCard !== undefined) {
        deps.onPreliminaryCard({
          type: "wallet_tx_history",
          walletAddress: target,
          transactions: result.value.items.slice(0, 10).map((item) => {
            const firstOut = item.tokenTransfers.find((t) => t.direction === "out");
            const firstIn = item.tokenTransfers.find((t) => t.direction === "in");

            return {
              signature: item.signature,
              txType: item.type,
              description: item.description ?? item.type,
              timestamp: item.timestamp,
              inputSymbol: firstOut?.symbol ?? null,
              inputAmount: firstOut !== undefined ? String(Number(firstOut.amount.toFixed(6))) : null,
              outputSymbol: firstIn?.symbol ?? null,
              outputAmount: firstIn !== undefined ? String(Number(firstIn.amount.toFixed(6))) : null,
              status: "confirmed",
            };
          }),
        });
      }

      return {
        ok: true,
        wallet: target,
        transactions: result.value.items,
        nextCursor: result.value.nextCursor.present ? result.value.nextCursor.value : null,
      };
    },

    resolveSolanaDomain: async ({ domain }: { readonly domain: string }) => {
      const result = await deps.portfolioService.resolveSolanaDomain(domain.trim());

      if (!result.ok) {
        return { ok: false, error: result.error.message };
      }

      return { ok: true, domain: domain.trim(), address: result.value };
    },

    getNftCollection: async ({ collectionId }: { readonly collectionId: string }) => {
      deps.onCardLoading?.({
        cardType: "nft_collection",
        toolName: "getNftCollection",
        label: "Fetching NFT collection stats…",
        status: "loading",
      });

      const result = await deps.portfolioService.getNftCollectionStats(collectionId.trim());

      if (!result.ok) {
        return { ok: false, error: result.error.message };
      }

      if (deps.onPreliminaryCard !== undefined) {
        const col = result.value;

        deps.onPreliminaryCard({
          type: "nft_collection",
          name: col.name,
          collectionSlug: col.coingeckoId || null,
          bannerUrl: safeOptionalHttpsUrl(col.bannerImageUrl),
          iconUrl: safeOptionalHttpsUrl(col.smallImageUrl),
          floorPriceSol: col.floorPriceNative,
          floorPriceUsd: col.floorPriceUsd,
          floorChange24hPct: col.floorChange24hPct,
          volume24hUsd: col.volume24hUsd,
          totalSupply: null,
        });
      }

      return { ok: true, collection: result.value };
    },

    quoteSwap: async ({
      inputMint,
      outputMint,
      amountBaseUnits,
      slippageBps,
    }: {
      readonly inputMint: string;
      readonly outputMint: string;
      readonly amountBaseUnits: string;
      readonly slippageBps: number;
    }) => {
      if (deps.swapService === undefined) {
        return { ok: false, error: "Swap quoting is currently unavailable." };
      }

      deps.onCardLoading?.({
        cardType: "swap_preview",
        toolName: "quoteSwap",
        label: "Fetching live Jupiter swap quote…",
        status: "loading",
      });

      const result = await deps.swapService.getQuote({
        inputMint: inputMint.trim(),
        outputMint: outputMint.trim(),
        amountBaseUnits: amountBaseUnits.trim(),
        slippageBps,
      });

      if (!result.ok) {
        return { ok: false, error: result.error.message };
      }

      if (deps.onPreliminaryCard !== undefined) {
        const q = result.value;

        deps.onPreliminaryCard({
          type: "swap_preview",
          inputMint: q.inputMint,
          inputSymbol:
            q.inputMint === STUDIO_SOL_MINT
              ? "SOL"
              : q.inputMint === STUDIO_USDC_MINT
                ? "USDC"
                : q.inputMint.slice(0, 4),
          inputLogoUrl: null,
          inputAmount: String(q.inAmount),
          outputMint: q.outputMint,
          outputSymbol:
            q.outputMint === STUDIO_SOL_MINT
              ? "SOL"
              : q.outputMint === STUDIO_USDC_MINT
                ? "USDC"
                : q.outputMint.slice(0, 4),
          outputLogoUrl: null,
          estimatedOutputAmount: String(q.outAmount),
          rateLabel: q.quoteResponse.router ?? "Jupiter Swap v2",
          slippageBps: q.slippageBps,
          priceImpactPct: q.priceImpactPct,
          networkFeeLabel: "On-device Biometric Approval",
          routeLabel: q.quoteResponse.router ?? "Jupiter Swap v2",
        });
      }

      return { ok: true, quote: result.value };
    },

    searchPredictionMarkets: async ({
      query,
      category,
      limit,
    }: {
      readonly query: string | null;
      readonly category: string | null;
      readonly limit: number;
    }) => {
      if (deps.predictionService === undefined) {
        return { ok: false, error: "Prediction markets are currently unavailable." };
      }

      deps.onCardLoading?.({
        cardType: "prediction_market",
        toolName: "searchPredictionMarkets",
        label: "Checking live prediction market odds…",
        status: "loading",
      });

      const result = await deps.predictionService.listMarkets({
        query: query?.trim() || undefined,
        category: category?.trim() || undefined,
        includeMarkets: true,
        limit,
      });

      if (!result.ok) {
        return { ok: false, error: result.error.message };
      }

      if (deps.onPreliminaryCard !== undefined) {
        const parsedEnv = predictionListEnvelopeSchema.safeParse(result.value);
        const firstEvent = parsedEnv.success ? parsedEnv.data.data?.[0] : undefined;

        if (firstEvent !== undefined) {
          const outcomes = (firstEvent.markets ?? []).slice(0, 4).map((m, idx) => {
            const yesPrice = m.pricing?.buyYesPriceUsd ?? 0.5;
            const noPrice = m.pricing?.buyNoPriceUsd ?? Math.max(0, 1 - yesPrice);

            return {
              marketId: m.marketId ?? m.id ?? `outcome_${idx}`,
              name: m.metadata?.title ?? m.title ?? `Outcome ${idx + 1}`,
              probabilityPct: Math.round(yesPrice * 100),
              yesCents: Math.round(yesPrice * 100),
              noCents: Math.round(noPrice * 100),
            };
          });

          deps.onPreliminaryCard({
            type: "prediction_market",
            eventId: firstEvent.eventId ?? firstEvent.id ?? "prediction",
            title: firstEvent.metadata?.title ?? firstEvent.title ?? "Prediction Market",
            imageUrl: safeOptionalHttpsUrl(firstEvent.metadata?.imageUrl ?? firstEvent.imageUrl),
            category: firstEvent.category ?? category ?? "crypto",
            volumeUsd:
              firstEvent.volumeUsd !== undefined ? `$${String(firstEvent.volumeUsd)}` : "$0",
            isLive: firstEvent.isLive ?? true,
            outcomes,
          });
        }
      }

      return { ok: true, markets: result.value };
    },

    getPerpMarkets: async ({ symbol }: { readonly symbol: string | null }) => {
      if (deps.perpsService === undefined) {
        return { ok: false, error: "Perpetual markets are currently unavailable." };
      }

      deps.onCardLoading?.({
        cardType: "perp_market",
        toolName: "getPerpMarkets",
        label: "Fetching Phoenix perp markets…",
        status: "loading",
      });

      const cleanSymbol = symbol?.trim().toUpperCase();

      if (cleanSymbol !== undefined && cleanSymbol.length > 0) {
        const bookResult = await deps.perpsService.getOrderbook(cleanSymbol);
        const overviewResult = await deps.perpsService.listMarketsOverview();

        if (overviewResult.ok && deps.onPreliminaryCard !== undefined) {
          const rows = extractPerpMarketRows(overviewResult.value);

          const matched = rows.find((m) => m.symbol.toUpperCase() === cleanSymbol) ?? rows[0];

          if (matched !== undefined) {
            deps.onPreliminaryCard({
              type: "perp_market",
              marketSymbol: matched.symbol,
              baseSymbol: matched.baseSymbol ?? matched.symbol.split("-")[0] ?? matched.symbol,
              logoUrl: null,
              markPriceUsd: matched.markPriceUsd ?? matched.markPrice ?? 0,
              change24hPct: matched.change24hPct ?? null,
              fundingRatePct: matched.fundingRatePct ?? null,
              openInterestUsd: matched.openInterestUsd ?? null,
              maxLeverage: matched.maxLeverage ?? null,
            });
          }
        }

        return {
          ok: overviewResult.ok,
          symbol: cleanSymbol,
          overview: overviewResult.ok ? overviewResult.value : null,
          orderbook: bookResult.ok ? bookResult.value : null,
          error: overviewResult.ok ? null : overviewResult.error.message,
        };
      }

      const overviewResult = await deps.perpsService.listMarketsOverview();

      if (!overviewResult.ok) {
        return { ok: false, error: overviewResult.error.message };
      }

      if (deps.onPreliminaryCard !== undefined) {
        const rows = extractPerpMarketRows(overviewResult.value);
        const firstPerp = rows[0];

        if (firstPerp !== undefined) {
          deps.onPreliminaryCard({
            type: "perp_market",
            marketSymbol: firstPerp.symbol,
            baseSymbol: firstPerp.baseSymbol ?? firstPerp.symbol.split("-")[0] ?? firstPerp.symbol,
            logoUrl: null,
            markPriceUsd: firstPerp.markPriceUsd ?? firstPerp.markPrice ?? 0,
            change24hPct: firstPerp.change24hPct ?? null,
            fundingRatePct: firstPerp.fundingRatePct ?? null,
            openInterestUsd: firstPerp.openInterestUsd ?? null,
            maxLeverage: firstPerp.maxLeverage ?? null,
          });
        }
      }

      return { ok: true, overview: overviewResult.value };
    },

    prepareSwapTransaction: async ({
      inputMint,
      outputMint,
      amount,
      slippageBps,
    }: {
      readonly inputMint: string;
      readonly outputMint: string;
      readonly amount: string;
      readonly slippageBps: number;
    }) => {
      if (deps.swapService === undefined || deps.transferBuilder === undefined) {
        return { ok: false, error: "Swap transaction preparation is currently unavailable." };
      }

      const rateError = await enforcePrepareQuota(deps);

      if (rateError !== undefined) {
        return { ok: false, error: rateError };
      }

      const cleanInputMint = inputMint.trim();
      const cleanOutputMint = outputMint.trim();

      if (!decodeSolanaPublicKey(cleanInputMint).ok || !decodeSolanaPublicKey(cleanOutputMint).ok) {
        return {
          ok: false,
          error: "Invalid Solana token mint address. Call searchTokens first to resolve mint addresses.",
        };
      }

      const mintMeta = await deps.transferBuilder.getMintMetadata(cleanInputMint);

      if (!mintMeta.ok) {
        return { ok: false, error: mintMeta.error.message };
      }

      const baseUnits = parseDecimalToBaseUnits(amount, mintMeta.value.decimals);

      if (!baseUnits.ok) {
        return { ok: false, error: baseUnits.error.message };
      }

      const built = await deps.swapService.buildSwapTransaction({
        takerPublicKey: deps.publicKey,
        inputMint: cleanInputMint,
        outputMint: cleanOutputMint,
        amountBaseUnits: baseUnits.value.toString(),
        slippageBps,
        gasless: false,
      });

      if (!built.ok) {
        return { ok: false, error: built.error.message };
      }

      const emitted = finalizeAndEmitProposal(deps, {
        kind: "swap",
        transactionBase64: built.value.swapTransaction,
        advisoryTitle: `Swap ${amount.trim()}`,
      });

      if (!emitted.ok) {
        return { ok: false, error: emitted.error };
      }

      return {
        ok: true,
        proposalId: emitted.proposal.id,
        kind: emitted.proposal.kind,
        awaitingOnDeviceApproval: true,
        inputMint: cleanInputMint,
        outputMint: cleanOutputMint,
        amount: amount.trim(),
        amountBaseUnits: baseUnits.value.toString(),
        slippageBps,
        jupiterRequestId: built.value.jupiterRequestId,
      };
    },

    prepareTransferTransaction: async ({
      recipient,
      mint,
      amount,
    }: {
      readonly recipient: string;
      readonly mint: string | null;
      readonly amount: string;
    }) => {
      if (deps.transferBuilder === undefined) {
        return { ok: false, error: "Transfer transaction preparation is currently unavailable." };
      }

      const rateError = await enforcePrepareQuota(deps);

      if (rateError !== undefined) {
        return { ok: false, error: rateError };
      }

      let resolvedRecipient = recipient.trim();

      if (resolvedRecipient.toLowerCase().endsWith(".sol")) {
        const domainResult = await deps.portfolioService.resolveSolanaDomain(resolvedRecipient);

        if (!domainResult.ok) {
          return { ok: false, error: domainResult.error.message };
        }

        resolvedRecipient = domainResult.value;
      }

      if (!decodeSolanaPublicKey(resolvedRecipient).ok) {
        return {
          ok: false,
          error: "Invalid Solana recipient address or unresolved .sol domain.",
        };
      }

      const cleanMint = mint !== null && mint.trim().length > 0 ? mint.trim() : null;

      if (cleanMint !== null && !decodeSolanaPublicKey(cleanMint).ok) {
        return { ok: false, error: "Invalid Solana token mint address." };
      }

      const built = await deps.transferBuilder.buildUnsignedTransfer({
        fromPublicKey: deps.publicKey,
        recipientPublicKey: resolvedRecipient,
        mint: cleanMint,
        amountDecimal: amount.trim(),
      });

      if (!built.ok) {
        return { ok: false, error: built.error.message };
      }

      const emitted = finalizeAndEmitProposal(deps, {
        kind: "transfer",
        transactionBase64: built.value.transactionBase64,
        advisoryTitle: `Send ${amount.trim()}`,
      });

      if (!emitted.ok) {
        return { ok: false, error: emitted.error };
      }

      return {
        ok: true,
        proposalId: emitted.proposal.id,
        kind: emitted.proposal.kind,
        awaitingOnDeviceApproval: true,
        recipient: resolvedRecipient,
        mint: built.value.mint,
        amount: amount.trim(),
        amountBaseUnits: built.value.amountBaseUnits,
        decimals: built.value.decimals,
        createsDestinationAta: built.value.createsDestinationAta,
      };
    },

    preparePredictionOrder: async ({
      marketId,
      side,
      amountUsdc,
    }: {
      readonly marketId: string;
      readonly side: "yes" | "no";
      readonly amountUsdc: string;
    }) => {
      if (deps.predictionService === undefined) {
        return { ok: false, error: "Prediction market ordering is currently unavailable." };
      }

      const rateError = await enforcePrepareQuota(deps);

      if (rateError !== undefined) {
        return { ok: false, error: rateError };
      }

      const depositUnits = parseDecimalToBaseUnits(amountUsdc, 6);

      if (!depositUnits.ok) {
        return { ok: false, error: depositUnits.error.message };
      }

      const created = await deps.predictionService.createOrder({
        ownerPubkey: deps.publicKey,
        marketId: marketId.trim(),
        isYes: side === "yes",
        isBuy: true,
        depositAmount: depositUnits.value.toString(),
      });

      if (!created.ok) {
        return { ok: false, error: created.error.message };
      }

      const emitted = finalizeAndEmitProposal(deps, {
        kind: "predict_order",
        transactionBase64: created.value.transaction,
        advisoryTitle: `${side.toUpperCase()} $${amountUsdc.trim()}`,
      });

      if (!emitted.ok) {
        return { ok: false, error: emitted.error };
      }

      return {
        ok: true,
        proposalId: emitted.proposal.id,
        kind: emitted.proposal.kind,
        awaitingOnDeviceApproval: true,
        orderId: created.value.orderId,
        marketId: marketId.trim(),
        side,
        amountUsdc: amountUsdc.trim(),
      };
    },

    preparePerpOrder: async ({
      symbol,
      side,
      size,
      leverage,
      reduceOnly,
      maxSlippageBps,
    }: {
      readonly symbol: string;
      readonly side: "bid" | "ask" | "buy" | "sell";
      readonly size: string;
      readonly leverage: number | null;
      readonly reduceOnly: boolean;
      readonly maxSlippageBps: number | null;
    }) => {
      if (deps.perpsService === undefined) {
        return { ok: false, error: "Perpetual order preparation is currently unavailable." };
      }

      const rateError = await enforcePrepareQuota(deps);

      if (rateError !== undefined) {
        return { ok: false, error: rateError };
      }

      const built = await deps.perpsService.buildIsolatedMarketOrder({
        authority: deps.publicKey,
        symbol: symbol.trim().toUpperCase(),
        side,
        size: size.trim(),
        leverage: leverage ?? undefined,
        reduceOnly,
        maxSlippageBps: maxSlippageBps ?? undefined,
      });

      if (!built.ok) {
        return { ok: false, error: built.error.message };
      }

      const txField = txStringFieldSchema.safeParse(built.value);

      if (!txField.success) {
        return {
          ok: false,
          error: "Phoenix Trade did not return a serialized unsigned transaction for approval.",
        };
      }

      const txBase64 =
        "transaction" in txField.data
          ? txField.data.transaction
          : txField.data.serializedTransaction;

      const emitted = finalizeAndEmitProposal(deps, {
        kind: "perp_order",
        transactionBase64: txBase64,
        advisoryTitle: `${side.toUpperCase()} ${size.trim()} ${symbol.trim().toUpperCase()}`,
      });

      if (!emitted.ok) {
        return { ok: false, error: emitted.error };
      }

      return {
        ok: true,
        proposalId: emitted.proposal.id,
        kind: emitted.proposal.kind,
        awaitingOnDeviceApproval: true,
        symbol: symbol.trim().toUpperCase(),
        side,
        size: size.trim(),
      };
    },

    prepareTokenLaunch: async ({
      name,
      ticker,
      description,
      preset = "meme",
      quoteToken = "USDC",
      initialMarketCapUsd = null,
      migrationMarketCapUsd = null,
      antiSniping = null,
      feeBps = 100,
      websiteUrl = null,
      twitterUrl = null,
      telegramUrl = null,
    }: {
      readonly name: string;
      readonly ticker: string;
      readonly description: string;
      readonly preset?: "meme" | "indie" | "custom" | undefined;
      readonly quoteToken?: "USDC" | "SOL" | undefined;
      readonly initialMarketCapUsd?: number | null | undefined;
      readonly migrationMarketCapUsd?: number | null | undefined;
      readonly antiSniping?: boolean | null | undefined;
      readonly feeBps?: 100 | 200 | undefined;
      readonly websiteUrl?: string | null | undefined;
      readonly twitterUrl?: string | null | undefined;
      readonly telegramUrl?: string | null | undefined;
    }) => {
      if (deps.studioService === undefined) {
        return { ok: false, error: "Jupiter Studio token launch is currently unavailable." };
      }

      const rateError = await enforcePrepareQuota(deps);

      if (rateError !== undefined) {
        return { ok: false, error: rateError };
      }

      const cleanName = name.trim().slice(0, 48);
      const cleanTicker = ticker.trim().replace(/^\$+/u, "").toUpperCase().slice(0, 12);
      const cleanDesc = description.trim().slice(0, 280);

      if (cleanName.length === 0 || cleanTicker.length === 0 || cleanDesc.length === 0) {
        return { ok: false, error: "Token name, ticker, and description are required." };
      }

      deps.onCardLoading?.({
        cardType: "token_launch",
        toolName: "prepareTokenLaunch",
        label: `Preparing $${cleanTicker} on Jupiter Studio…`,
        status: "loading",
      });

      const prepared = await deps.studioService.prepareTokenLaunch({
        creatorPublicKey: deps.publicKey,
        tokenName: cleanName,
        tokenSymbol: cleanTicker,
        description: cleanDesc,
        preset,
        quoteMint: quoteToken === "SOL" ? STUDIO_SOL_MINT : STUDIO_USDC_MINT,
        initialMarketCap: initialMarketCapUsd ?? undefined,
        migrationMarketCap: migrationMarketCapUsd ?? undefined,
        antiSniping: antiSniping ?? undefined,
        feeBps,
        websiteUrl: safeOptionalHttpsUrl(websiteUrl) ?? undefined,
        twitterUrl: safeOptionalHttpsUrl(twitterUrl) ?? undefined,
        telegramUrl: safeOptionalHttpsUrl(telegramUrl) ?? undefined,
      });

      if (!prepared.ok) {
        return { ok: false, error: prepared.error.message };
      }

      const launch = prepared.value;

      const card: TokenLaunchCardContract = {
        type: "token_launch",
        name: cleanName,
        ticker: cleanTicker,
        description: cleanDesc,
        platform: "jupiter_studio",
        preset: launch.preset,
        mintAddress: launch.mint,
        initialMarketCapUsd: launch.initialMarketCap,
        migrationMarketCapUsd: launch.migrationMarketCap,
        antiSniping: launch.antiSniping,
        feeBps: launch.feeBps,
        isLpLocked: launch.isLpLocked,
        studioUrl: launch.studioUrl,
        imageUrl: safeOptionalHttpsUrl(launch.imageUrl),
        initialBuySol: null,
        websiteUrl: safeOptionalHttpsUrl(websiteUrl),
        twitterUrl: safeOptionalHttpsUrl(twitterUrl),
        telegramUrl: safeOptionalHttpsUrl(telegramUrl),
        status: "ready",
      };

      deps.onPreliminaryCard?.(card);

      const emitted = finalizeAndEmitProposal(deps, {
        kind: "token_launch",
        transactionBase64: launch.transactionBase64,
        advisoryTitle: `Launch ${cleanName} ($${cleanTicker}) on Jupiter Studio`,
        submitMode: "jupiter_studio",
        studioMeta: {
          mint: launch.mint,
          content: cleanDesc,
        },
      });

      if (!emitted.ok) {
        return { ok: false, error: emitted.error };
      }

      return {
        ok: true,
        proposalId: emitted.proposal.id,
        kind: emitted.proposal.kind,
        awaitingOnDeviceApproval: true,
        mint: launch.mint,
        studioUrl: launch.studioUrl,
        preset: launch.preset,
        card,
      };
    },

    scanWalletTokenAccounts: async ({
      mode = "all",
    }: {
      readonly mode?: "all" | "empty" | "burnable" | undefined;
    }) => {
      if (deps.cleanupService === undefined) {
        return { ok: false, error: "Wallet account cleanup is currently unavailable." };
      }

      deps.onCardLoading?.({
        cardType: "token_cleanup",
        toolName: "scanWalletTokenAccounts",
        label: "Scanning token accounts & reclaimable rent…",
        status: "loading",
      });

      const scanRes = await deps.cleanupService.scanAccounts({
        walletId: deps.walletId,
        publicKey: deps.publicKey,
        mode,
      });

      if (!scanRes.ok) {
        return { ok: false, error: scanRes.error.message };
      }

      deps.onPreliminaryCard?.(scanRes.value.card);

      return {
        ok: true,
        emptyAccountCount: scanRes.value.emptyAccountCount,
        burnableAccountCount: scanRes.value.burnableAccountCount,
        totalReclaimableSol: scanRes.value.totalReclaimableSol,
        preselectedEmptyAccounts: scanRes.value.preselectedEmptyAccounts,
        card: scanRes.value.card,
      };
    },

    prepareTokenCleanupTransaction: async ({
      mode,
      tokenAccounts,
    }: {
      readonly mode: "close_empty" | "burn_and_close";
      readonly tokenAccounts: readonly string[];
    }) => {
      if (deps.cleanupService === undefined) {
        return { ok: false, error: "Wallet account cleanup is currently unavailable." };
      }

      const rateError = await enforcePrepareQuota(deps);

      if (rateError !== undefined) {
        return { ok: false, error: rateError };
      }

      deps.onCardLoading?.({
        cardType: "token_cleanup",
        toolName: "prepareTokenCleanupTransaction",
        label:
          mode === "burn_and_close"
            ? "Building unsigned burn & account-close transaction…"
            : "Building unsigned rent-reclaim transaction…",
        status: "loading",
      });

      const preparedRes = await deps.cleanupService.prepareCleanup({
        walletId: deps.walletId,
        publicKey: deps.publicKey,
        mode,
        tokenAccounts,
      });

      if (!preparedRes.ok) {
        return { ok: false, error: preparedRes.error.message };
      }

      const { prepared, card } = preparedRes.value;
      const firstBatch = prepared.batches[0];

      if (firstBatch === undefined) {
        return { ok: false, error: "No cleanup transaction batch was produced." };
      }

      deps.onPreliminaryCard?.(card);

      const verb = prepared.mode === "burn_and_close" ? "Burn & Reclaim" : "Reclaim";

      const advisoryTitle =
        prepared.batches.length > 1
          ? `${verb} ${firstBatch.estimatedReclaimSol} SOL (${firstBatch.accountCount} accts · Batch 1/${prepared.batches.length})`
          : `${verb} +${firstBatch.estimatedReclaimSol} SOL (${firstBatch.accountCount} ${firstBatch.accountCount === 1 ? "account" : "accounts"})`;

      const emitted = finalizeAndEmitProposal(deps, {
        kind: "token_cleanup",
        transactionBase64: firstBatch.transactionBase64,
        advisoryTitle,
        submitMode: "rpc",
      });

      if (!emitted.ok) {
        return { ok: false, error: emitted.error };
      }

      return {
        ok: true,
        proposalId: emitted.proposal.id,
        kind: emitted.proposal.kind,
        mode: prepared.mode,
        totalAccounts: prepared.totalAccounts,
        totalBatches: prepared.batches.length,
        totalEstimatedReclaimSol: prepared.totalEstimatedReclaimSol,
        awaitingOnDeviceApproval: true,
        card,
      };
    },

    getMyPredictionPositions: async () => {
      if (deps.predictionService === undefined) {
        return { ok: false, error: "Prediction markets are currently unavailable." };
      }

      deps.onCardLoading?.({
        cardType: "prediction_positions",
        toolName: "getMyPredictionPositions",
        label: "Loading your prediction positions…",
        status: "loading",
      });

      const result = await deps.predictionService.getPositionsForWallet(deps.publicKey);

      if (!result.ok) {
        return { ok: false, error: result.error.message };
      }

      const card = buildPredictionPositionsCard(deps.publicKey, result.value);

      deps.onPreliminaryCard?.(card);

      return {
        ok: true,
        openCount: card.openCount,
        claimableCount: card.claimableCount,
        totalValueUsd: card.totalValueUsd,
        totalPnlUsd: card.totalPnlUsd,
        positions: card.positions,
        card,
      };
    },

    prepareClosePredictionPosition: async ({
      positionPubkey,
      marketTitle = null,
    }: {
      readonly positionPubkey: string;
      readonly marketTitle?: string | null | undefined;
    }) => {
      if (deps.predictionService === undefined) {
        return { ok: false, error: "Prediction position closing is currently unavailable." };
      }

      const rateError = await enforcePrepareQuota(deps);

      if (rateError !== undefined) {
        return { ok: false, error: rateError };
      }

      const cleanPos = positionPubkey.trim();

      if (!decodeSolanaPublicKey(cleanPos).ok) {
        return { ok: false, error: "Invalid Solana prediction positionPubkey address." };
      }

      const closed = await deps.predictionService.closePosition(deps.publicKey, cleanPos);

      if (!closed.ok) {
        return { ok: false, error: closed.error.message };
      }

      const ctx = closed.value.executionContext;
      const hasContext = ctx !== undefined && Object.keys(ctx).length > 0;
      const cleanLabel = marketTitle?.trim().slice(0, 64);

      const emitted = finalizeAndEmitProposal(deps, {
        kind: "predict_close",
        transactionBase64: closed.value.transaction,
        advisoryTitle:
          cleanLabel !== undefined && cleanLabel.length > 0
            ? `Close Prediction: ${cleanLabel}`
            : `Close Prediction (${cleanPos.slice(0, 6)}…)`,
        submitMode: hasContext ? "jupiter_prediction" : "rpc",
        predictionMeta: hasContext && ctx !== undefined ? { executionContext: ctx } : undefined,
      });

      if (!emitted.ok) {
        return { ok: false, error: emitted.error };
      }

      return {
        ok: true,
        proposalId: emitted.proposal.id,
        kind: emitted.proposal.kind,
        awaitingOnDeviceApproval: true,
        positionPubkey: cleanPos,
      };
    },

    prepareClaimPredictionWinnings: async ({
      positionPubkey,
      marketTitle = null,
    }: {
      readonly positionPubkey: string;
      readonly marketTitle?: string | null | undefined;
    }) => {
      if (deps.predictionService === undefined) {
        return { ok: false, error: "Prediction winnings claim is currently unavailable." };
      }

      const rateError = await enforcePrepareQuota(deps);

      if (rateError !== undefined) {
        return { ok: false, error: rateError };
      }

      const cleanPos = positionPubkey.trim();

      if (!decodeSolanaPublicKey(cleanPos).ok) {
        return { ok: false, error: "Invalid Solana prediction positionPubkey address." };
      }

      const claimed = await deps.predictionService.claimPosition(deps.publicKey, cleanPos);

      if (!claimed.ok) {
        return { ok: false, error: claimed.error.message };
      }

      const ctx = claimed.value.executionContext;
      const hasContext = ctx !== undefined && Object.keys(ctx).length > 0;
      const cleanLabel = marketTitle?.trim().slice(0, 64);

      const emitted = finalizeAndEmitProposal(deps, {
        kind: "predict_claim",
        transactionBase64: claimed.value.transaction,
        advisoryTitle:
          cleanLabel !== undefined && cleanLabel.length > 0
            ? `Claim Winnings: ${cleanLabel}`
            : `Claim Prediction Winnings (${cleanPos.slice(0, 6)}…)`,
        submitMode: hasContext ? "jupiter_prediction" : "rpc",
        predictionMeta: hasContext && ctx !== undefined ? { executionContext: ctx } : undefined,
      });

      if (!emitted.ok) {
        return { ok: false, error: emitted.error };
      }

      return {
        ok: true,
        proposalId: emitted.proposal.id,
        kind: emitted.proposal.kind,
        awaitingOnDeviceApproval: true,
        positionPubkey: cleanPos,
      };
    },

    getMyPerpPositions: async () => {
      if (deps.perpsService === undefined) {
        return { ok: false, error: "Perpetual futures positions are currently unavailable." };
      }

      deps.onCardLoading?.({
        cardType: "perp_positions",
        toolName: "getMyPerpPositions",
        label: "Loading your Phoenix perp positions…",
        status: "loading",
      });

      const stateResult = await deps.perpsService.getTraderState(deps.publicKey);

      if (!stateResult.ok) {
        return { ok: false, error: stateResult.error.message };
      }

      const card = buildPerpPositionsCard(deps.publicKey, stateResult.value);

      deps.onPreliminaryCard?.(card);

      return {
        ok: true,
        openCount: card.openCount,
        totalNotionalUsd: card.totalNotionalUsd,
        totalUnrealizedPnlUsd: card.totalUnrealizedPnlUsd,
        positions: card.positions,
        card,
      };
    },

    prepareClosePerpPosition: async ({
      symbol,
      size = null,
      closePct = null,
      maxSlippageBps = null,
    }: {
      readonly symbol: string;
      readonly size?: string | null | undefined;
      readonly closePct?: number | null | undefined;
      readonly maxSlippageBps?: number | null | undefined;
    }) => {
      if (deps.perpsService === undefined) {
        return { ok: false, error: "Perpetual position closing is currently unavailable." };
      }

      const rateError = await enforcePrepareQuota(deps);

      if (rateError !== undefined) {
        return { ok: false, error: rateError };
      }

      const normalizedBase = normalizePerpMarketBaseSymbol(symbol);

      if (normalizedBase.length < 2) {
        return { ok: false, error: "Invalid perp market symbol." };
      }

      const stateResult = await deps.perpsService.getTraderState(deps.publicKey);

      if (!stateResult.ok) {
        return { ok: false, error: stateResult.error.message };
      }

      const openPositions = extractPerpPositions(stateResult.value);
      const matched = openPositions.find((pos) => pos.symbol === normalizedBase);

      if (matched === undefined) {
        return {
          ok: false,
          error: `No open ${normalizedBase}-PERP position found for your wallet.`,
        };
      }

      const pctFactor = closePct !== null ? Math.max(1, Math.min(100, closePct)) / 100 : 1;
      let closeSizeStr: string;

      if (size !== null && size.trim().length > 0) {
        const parsedSize = Number(size.trim());

        if (!Number.isFinite(parsedSize) || parsedSize <= 0) {
          return { ok: false, error: "Close size must be a positive decimal." };
        }

        const clamped = Math.min(parsedSize, matched.sizeBase);
        closeSizeStr = formatFixedDecimalWithoutScientific(clamped);
      } else {
        closeSizeStr = formatFixedDecimalWithoutScientific(matched.sizeBase * pctFactor);
      }

      if (Number(closeSizeStr) <= 0) {
        return { ok: false, error: "Computed close size is zero." };
      }

      const closingSide: "sell" | "buy" = matched.side === "long" ? "sell" : "buy";
      const orderSymbol = `${normalizedBase}-PERP`;

      const built = await deps.perpsService.buildIsolatedMarketOrder({
        authority: deps.publicKey,
        symbol: orderSymbol,
        side: closingSide,
        size: closeSizeStr,
        reduceOnly: true,
        maxSlippageBps: maxSlippageBps ?? undefined,
      });

      if (!built.ok) {
        return { ok: false, error: built.error.message };
      }

      const txField = txStringFieldSchema.safeParse(built.value);

      if (!txField.success) {
        return {
          ok: false,
          error: "Phoenix Trade did not return a serialized unsigned close transaction.",
        };
      }

      const txBase64 =
        "transaction" in txField.data
          ? txField.data.transaction
          : txField.data.serializedTransaction;

      const emitted = finalizeAndEmitProposal(deps, {
        kind: "perp_close",
        transactionBase64: txBase64,
        advisoryTitle: `Close ${closeSizeStr} ${orderSymbol} (${matched.side.toUpperCase()})`,
        submitMode: "rpc",
      });

      if (!emitted.ok) {
        return { ok: false, error: emitted.error };
      }

      return {
        ok: true,
        proposalId: emitted.proposal.id,
        kind: emitted.proposal.kind,
        awaitingOnDeviceApproval: true,
        symbol: orderSymbol,
        positionSide: matched.side,
        closingSide,
        size: closeSizeStr,
        reduceOnly: true,
      };
    },

    getStudioCreatorFees: async ({
      mint = null,
      poolAddress = null,
      quoteSymbol = null,
    }: {
      readonly mint?: string | null | undefined;
      readonly poolAddress?: string | null | undefined;
      readonly quoteSymbol?: "USDC" | "SOL" | null | undefined;
    }) => {
      if (deps.studioService === undefined) {
        return { ok: false, error: "Jupiter Studio creator fee lookup is currently unavailable." };
      }

      deps.onCardLoading?.({
        cardType: "studio_fees",
        toolName: "getStudioCreatorFees",
        label: "Checking Jupiter Studio creator fees…",
        status: "loading",
      });

      const feeResult = await deps.studioService.getCreatorFees({
        mint: mint ?? undefined,
        poolAddress: poolAddress ?? undefined,
        quoteSymbol: quoteSymbol ?? undefined,
      });

      if (!feeResult.ok) {
        return { ok: false, error: feeResult.error.message };
      }

      const card = buildStudioFeesCard(feeResult.value, "view");

      deps.onPreliminaryCard?.(card);

      return {
        ok: true,
        ...feeResult.value,
        card,
      };
    },

    prepareClaimStudioFees: async ({
      mint = null,
      poolAddress = null,
      maxQuoteAmount = null,
      quoteSymbol = null,
    }: {
      readonly mint?: string | null | undefined;
      readonly poolAddress?: string | null | undefined;
      readonly maxQuoteAmount?: number | null | undefined;
      readonly quoteSymbol?: "USDC" | "SOL" | null | undefined;
    }) => {
      if (deps.studioService === undefined) {
        return { ok: false, error: "Jupiter Studio fee claiming is currently unavailable." };
      }

      const rateError = await enforcePrepareQuota(deps);

      if (rateError !== undefined) {
        return { ok: false, error: rateError };
      }

      deps.onCardLoading?.({
        cardType: "studio_fees",
        toolName: "prepareClaimStudioFees",
        label: "Building Jupiter Studio fee claim transaction…",
        status: "loading",
      });

      const prepared = await deps.studioService.prepareClaimCreatorFees({
        ownerPublicKey: deps.publicKey,
        mint: mint ?? undefined,
        poolAddress: poolAddress ?? undefined,
        maxQuoteAmount: maxQuoteAmount ?? undefined,
        quoteSymbol: quoteSymbol ?? undefined,
      });

      if (!prepared.ok) {
        return { ok: false, error: prepared.error.message };
      }

      const summary = prepared.value.summary;
      const card = buildStudioFeesCard(summary, "ready");

      deps.onPreliminaryCard?.(card);

      const emitted = finalizeAndEmitProposal(deps, {
        kind: "studio_claim_fee",
        transactionBase64: prepared.value.transactionBase64,
        advisoryTitle: `Claim ${summary.unclaimedUi.toFixed(summary.quoteDecimals === 9 ? 4 : 2)} ${summary.quoteSymbol} Studio Fees`,
        submitMode: "rpc",
      });

      if (!emitted.ok) {
        return { ok: false, error: emitted.error };
      }

      return {
        ok: true,
        proposalId: emitted.proposal.id,
        kind: emitted.proposal.kind,
        awaitingOnDeviceApproval: true,
        poolAddress: summary.poolAddress,
        mintAddress: summary.mintAddress,
        maxQuoteAmount: prepared.value.maxQuoteAmount,
        unclaimedUi: summary.unclaimedUi,
        quoteSymbol: summary.quoteSymbol,
        card,
      };
    },
  };
}

type OtakuToolExecutors = ReturnType<typeof createOtakuToolExecutors>;

function buildSharedResearchToolSet(executors: OtakuToolExecutors) {
  return {
    getMarketData: tool({
      description:
        "Fetch and filter live Solana market discovery lists (trending, gainers, volume, stocks, market_cap, new_pairs) powered by CoinGecko Pro and Jupiter. Supports advanced numeric filters (price, market cap, 24h volume, 24h % change) and sorting so the returned order matches user intent.",
      strict: true,
      inputSchema: z.object({
        category: z
          .enum(["trending", "new_pairs", "market_cap", "volume", "top_picks", "gainers", "stocks"])
          .describe("Discovery category to fetch."),
        limit: z.number().int().min(1).max(25).describe("Number of tokens to return (e.g. 5 or 10)."),
        minPriceUsd: z.number().min(0).nullable().describe("Minimum token price in USD, or null."),
        maxPriceUsd: z.number().min(0).nullable().describe("Maximum token price in USD, or null."),
        minMarketCapUsd: z.number().min(0).nullable().describe("Minimum market cap in USD, or null."),
        maxMarketCapUsd: z.number().min(0).nullable().describe("Maximum market cap in USD, or null."),
        minVolume24hUsd: z.number().min(0).nullable().describe("Minimum 24h volume in USD, or null."),
        minChange24hPct: z.number().nullable().describe("Minimum 24h percentage change (e.g. 20), or null."),
        maxChange24hPct: z.number().nullable().describe("Maximum 24h percentage change (e.g. 0 for dips), or null."),
        sortBy: z
          .enum([
            "default",
            "price_desc",
            "price_asc",
            "change_24h_desc",
            "change_24h_asc",
            "market_cap_desc",
            "volume_24h_desc",
          ])
          .describe("Sort order for the returned token list."),
      }),
      execute: executors.getMarketData,
    }),

    getTokenDetails: tool({
      description:
        "Deep dive on a single Solana token mint address using CoinGecko Pro + Helius DAS + on-chain holder/authority audit. Always call searchTokens first if you only have a symbol like 'BONK' or 'JUP'.",
      strict: true,
      inputSchema: z.object({
        mint: z.string().min(32).max(44).describe("Base58 Solana token mint address."),
      }),
      execute: executors.getTokenDetails,
    }),

    searchTokens: tool({
      description:
        "Search verified Solana tokens by name, ticker symbol (e.g. 'SOL', 'BONK', 'JUP'), or mint address, with optional market cap, volume, 24h change filters and sorting.",
      strict: true,
      inputSchema: z.object({
        query: z.string().min(1).max(120).describe("Token symbol, name, or mint address to search."),
        limit: z.number().int().min(1).max(15).describe("Maximum number of results (e.g. 5)."),
        minMarketCapUsd: z.number().min(0).nullable().describe("Minimum market cap in USD, or null."),
        maxMarketCapUsd: z.number().min(0).nullable().describe("Maximum market cap in USD, or null."),
        minVolume24hUsd: z.number().min(0).nullable().describe("Minimum 24h volume in USD, or null."),
        minChange24hPct: z.number().nullable().describe("Minimum 24h % change, or null."),
        sortBy: z
          .enum([
            "relevance",
            "price_desc",
            "price_asc",
            "change_24h_desc",
            "market_cap_desc",
            "volume_24h_desc",
          ])
          .describe("Sort order for matching tokens."),
      }),
      execute: executors.searchTokens,
    }),

    checkTokenSafety: tool({
      description:
        "Run an on-chain Solana token safety audit via Helius DAS and RPC (checks mint authority, freeze authority, and top-10 holder concentration).",
      strict: true,
      inputSchema: z.object({
        mint: z.string().min(32).max(44).describe("Base58 Solana token mint address."),
      }),
      execute: executors.checkTokenSafety,
    }),

    analyzeWallet: tool({
      description:
        "Summarize token balances, total portfolio value, and NFT count for the authenticated wallet (pass address=null) or any specific Solana wallet address.",
      strict: true,
      inputSchema: z.object({
        address: z
          .string()
          .min(32)
          .max(44)
          .nullable()
          .describe("Base58 Solana wallet address, or null to inspect the active wallet."),
      }),
      execute: executors.analyzeWallet,
    }),

    getWalletTransactionHistory: tool({
      description:
        "Fetch recent decoded Solana transactions (swaps, transfers) via Helius Parsed Events. Pass address=null for the active wallet.",
      strict: true,
      inputSchema: z.object({
        address: z
          .string()
          .min(32)
          .max(44)
          .nullable()
          .describe("Base58 Solana wallet address, or null for the active wallet."),
        limit: z.number().int().min(1).max(25).describe("Number of recent transactions (e.g. 10)."),
      }),
      execute: executors.getWalletTransactionHistory,
    }),

    resolveSolanaDomain: tool({
      description: "Resolve a .sol Bonfida SNS domain name (e.g. 'toly.sol') to its Solana wallet address.",
      strict: true,
      inputSchema: z.object({
        domain: z.string().min(5).max(128).describe("The .sol domain name to resolve."),
      }),
      execute: executors.resolveSolanaDomain,
    }),

    getNftCollection: tool({
      description:
        "Get Solana NFT collection floor price, 24h volume, market cap, and links from CoinGecko Pro.",
      strict: true,
      inputSchema: z.object({
        collectionId: z
          .string()
          .min(2)
          .max(100)
          .describe("CoinGecko NFT collection slug id (e.g. 'mad-lads')."),
      }),
      execute: executors.getNftCollection,
    }),

    quoteSwap: tool({
      description:
        "Fetch a non-custodial live Jupiter Swap v2 quote between two Solana token mint addresses. Amount must be integer base units (e.g. '1000000000' for 1 SOL with 9 decimals, '1000000' for 1 USDC with 6 decimals). Always searchTokens first if you only have ticker symbols.",
      strict: true,
      inputSchema: z.object({
        inputMint: z.string().min(32).max(44).describe("Input Solana mint address."),
        outputMint: z.string().min(32).max(44).describe("Output Solana mint address."),
        amountBaseUnits: z
          .string()
          .regex(/^[1-9]\d{0,29}$/u)
          .describe("Positive integer input amount in smallest token base units."),
        slippageBps: z
          .number()
          .int()
          .min(1)
          .max(5000)
          .describe("Slippage tolerance in basis points (e.g. 50 for 0.5%)."),
      }),
      execute: executors.quoteSwap,
    }),

    searchPredictionMarkets: tool({
      description:
        "Fetch live Solana prediction markets and event odds (Jupiter Prediction + Polymarket fallback) by keyword or category (crypto, politics, sports, economics).",
      strict: true,
      inputSchema: z.object({
        query: z.string().max(120).nullable().describe("Search query string, or null for top trending events."),
        category: z
          .string()
          .max(40)
          .nullable()
          .describe("Category filter (e.g. 'crypto', 'politics', 'sports'), or null for all."),
        limit: z.number().int().min(1).max(10).describe("Maximum number of events to return (e.g. 5)."),
      }),
      execute: executors.searchPredictionMarkets,
    }),

    getPerpMarkets: tool({
      description:
        "Fetch live Phoenix Trade perpetual futures markets overview, mark prices, funding rates, open interest, and optional market orderbook (e.g. 'SOL-PERP', 'BTC-PERP').",
      strict: true,
      inputSchema: z.object({
        symbol: z
          .string()
          .max(24)
          .nullable()
          .describe("Specific perp market symbol like 'SOL-PERP', or null for all perp markets."),
      }),
      execute: executors.getPerpMarkets,
    }),

    getTransactionDetails: tool({
      description:
        "Parse and inspect a Solana transaction signature via Helius Enhanced Transactions / RPC, returning a transaction_receipt card.",
      strict: true,
      inputSchema: z.object({
        signature: z.string().min(64).max(96).describe("Base58 Solana transaction signature."),
      }),
      execute: executors.getTransactionDetails,
    }),

    getTokenPnl: tool({
      description:
        "Compute realized/unrealized profit & loss overview and per-token performance for the active wallet (address=null) or a specified Solana wallet.",
      strict: true,
      inputSchema: z.object({
        address: z.string().min(32).max(44).nullable().describe("Target Solana wallet address, or null for active wallet."),
        mint: z.string().min(32).max(44).nullable().describe("Optional token mint filter, or null for overall portfolio PnL."),
      }),
      execute: executors.getTokenPnl,
    }),

    searchTokensByDex: tool({
      description:
        "Discover active Solana pools and tokens on a specific DEX (raydium, orca, meteora, pump-fun, pumpswap, launchlab) using CoinGecko Onchain API.",
      strict: true,
      inputSchema: z.object({
        dex: z
          .enum(["raydium", "orca", "meteora", "pump-fun", "pumpswap", "launchlab"])
          .describe("Solana DEX slug to query."),
        limit: z.number().int().min(1).max(20).describe("Number of tokens to return (e.g. 6)."),
        minVolume24hUsd: z.number().min(0).nullable().describe("Minimum 24h volume USD filter, or null."),
        sortBy: z
          .enum(["default", "volume_24h_desc", "change_24h_desc"])
          .describe("Sort ordering."),
      }),
      execute: executors.searchTokensByDex,
    }),

    getLatestCryptoNews: tool({
      description:
        "Fetch latest curated Solana, crypto, business/macro, and world breaking news headlines (including FoxNews, CNN, BBCBreaking) from Redis-cached X news feeds.",
      strict: true,
      inputSchema: z.object({
        category: z
          .enum(["all", "crypto", "business", "world"])
          .describe("News vertical filter: 'all', 'crypto', 'business', or 'world'."),
        query: z.string().max(80).nullable().describe("Optional keyword filter (e.g. 'Solana', 'Fed'), or null."),
        limit: z.number().int().min(1).max(8).describe("Number of articles to return (e.g. 5)."),
      }),
      execute: executors.getLatestCryptoNews,
    }),

    getSolanaKolPosts: tool({
      description:
        "Fetch recent X/Twitter posts from curated Solana KOLs (Tier 1/2/3 voices) or a specific handle.",
      strict: true,
      inputSchema: z.object({
        tier: z.enum(["all", "tier1", "tier2", "tier3"]).describe("Curated KOL tier filter ('all', 'tier1', 'tier2', 'tier3')."),
        handle: z.string().max(40).nullable().describe("Specific X handle (e.g. 'toly', 'mert'), or null for curated KOL feed."),
        limit: z.number().int().min(1).max(8).describe("Number of posts to return (e.g. 5)."),
      }),
      execute: executors.getSolanaKolPosts,
    }),

    searchTwitter: tool({
      description: "Search live X/Twitter posts by keyword or ticker when configured.",
      strict: true,
      inputSchema: z.object({
        query: z.string().min(1).max(160).describe("Search query string (e.g. '$BONK', 'Solana Seeker')."),
        sortType: z.enum(["Top", "Latest"]).describe("Result sorting mode."),
        limit: z.number().int().min(1).max(10).describe("Number of posts to return (e.g. 5)."),
      }),
      execute: executors.searchTwitter,
    }),

    getSolanaYields: tool({
      description:
        "List top live Solana staking, liquid staking (Marinade mSOL / Native), and DeFi lending/vault yield opportunities (Kamino, Drift) via Yield.xyz, returning an interactive yield_opportunities card.",
      strict: true,
      inputSchema: z.object({
        type: z
          .enum(["staking", "restaking", "lending", "vault", "liquid-staking"])
          .nullable()
          .describe("Optional yield category filter, or null for all Solana yields."),
        token: z
          .string()
          .max(44)
          .nullable()
          .describe("Optional token symbol or mint filter (e.g. 'SOL', 'USDC'), or null."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(12)
          .nullable()
          .describe("Maximum yields to display (default 8, max 12), or null."),
      }),
      execute: executors.getSolanaYields,
    }),

    getYieldValidators: tool({
      description:
        "List top Solana validators (APY, commission, TVL, preferred status) for a native SOL staking yield opportunity that requires validator selection.",
      strict: true,
      inputSchema: z.object({
        yieldId: z
          .string()
          .min(3)
          .max(96)
          .describe("Yield.xyz opportunity ID, e.g. 'solana-sol-native-multivalidator-staking'."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .nullable()
          .describe("Maximum validators to list (default 8), or null."),
      }),
      execute: executors.getYieldValidators,
    }),
  };
}

export function createSharedResearchTools(deps: OtakuAiToolDependencies) {
  const executors = createOtakuToolExecutors(deps);

  return buildSharedResearchToolSet(executors);
}

export function createOtakuAiTools(deps: OtakuAiToolDependencies) {
  const executors = createOtakuToolExecutors(deps);

  return {
    ...buildSharedResearchToolSet(executors),

    agentMemory: tool({
      description:
        "Save, load, or clear persistent per-user memory (trading style, watchlists, preferences). Pass valueJson as a JSON-encoded string when saving, or null otherwise.",
      strict: true,
      inputSchema: z.object({
        action: z.enum(["save", "load", "clear"]).describe("Memory operation to perform."),
        key: z.string().min(1).max(120).describe("Logical memory key, or 'all' when clearing everything."),
        valueJson: z
          .string()
          .nullable()
          .describe("JSON-encoded value to save when action is 'save'; null for load/clear."),
      }),
      execute: executors.agentMemory,
    }),

    prepareSwapTransaction: tool({
      description:
        "Build an unsigned non-custodial Jupiter Swap v2 transaction for the user to review and sign on-device with Biometrics/PIN. Never executes on-chain directly. Always call searchTokens first if you only have ticker symbols.",
      strict: true,
      inputSchema: z.object({
        inputMint: z.string().min(32).max(44).describe("Input Solana mint address."),
        outputMint: z.string().min(32).max(44).describe("Output Solana mint address."),
        amount: z
          .string()
          .min(1)
          .max(40)
          .describe("Positive human-readable decimal input amount (e.g. '0.5' for 0.5 SOL or '25' for 25 USDC)."),
        slippageBps: z
          .number()
          .int()
          .min(1)
          .max(5000)
          .describe("Slippage tolerance in basis points (e.g. 50 for 0.5%)."),
      }),
      execute: executors.prepareSwapTransaction,
    }),

    prepareTransferTransaction: tool({
      description:
        "Build an unsigned non-custodial SOL or SPL/Token-2022 transfer transaction for the user to review and sign on-device with Biometrics/PIN. Pass mint=null for native SOL.",
      strict: true,
      inputSchema: z.object({
        recipient: z
          .string()
          .min(5)
          .max(128)
          .describe("Recipient Solana Base58 wallet address or .sol domain name."),
        mint: z
          .string()
          .min(32)
          .max(44)
          .nullable()
          .describe("SPL/Token-2022 mint address, or null to transfer native SOL."),
        amount: z
          .string()
          .min(1)
          .max(40)
          .describe("Positive human-readable decimal amount (e.g. '0.25' for 0.25 SOL)."),
      }),
      execute: executors.prepareTransferTransaction,
    }),

    preparePredictionOrder: tool({
      description:
        "Build an unsigned non-custodial Jupiter Prediction market order transaction for on-device Biometric/PIN approval.",
      strict: true,
      inputSchema: z.object({
        marketId: z.string().min(1).max(128).describe("Prediction market identifier."),
        side: z.enum(["yes", "no"]).describe("Outcome side ('yes' or 'no')."),
        amountUsdc: z
          .string()
          .min(1)
          .max(24)
          .describe("Positive USDC collateral amount (e.g. '10' for 10 USDC)."),
      }),
      execute: executors.preparePredictionOrder,
    }),

    preparePerpOrder: tool({
      description:
        "Build an unsigned Phoenix Trade perpetual futures market order transaction for on-device Biometric/PIN approval.",
      strict: true,
      inputSchema: z.object({
        symbol: z.string().min(2).max(24).describe("Perp market symbol (e.g. 'SOL-USD' or 'BTC-USD')."),
        side: z.enum(["bid", "ask", "buy", "sell"]).describe("Order side ('bid'/'buy' for long, 'ask'/'sell' for short)."),
        size: z.string().min(1).max(24).describe("Positive decimal base position size (e.g. '1.5')."),
        leverage: z.number().min(1).max(50).nullable().describe("Optional isolated leverage multiplier, or null."),
        reduceOnly: z.boolean().describe("True to only reduce an existing position, false otherwise."),
        maxSlippageBps: z.number().int().min(1).max(5000).nullable().describe("Max slippage in bps, or null."),
      }),
      execute: executors.preparePerpOrder,
    }),

    prepareTokenLaunch: tool({
      description:
        "Prepare an unsigned non-custodial Jupiter Studio Dynamic Bonding Curve token launch transaction and upload token metadata for on-device Biometric/PIN approval. Use whenever the user asks to launch, create, or deploy a token on Solana.",
      strict: true,
      inputSchema: z.object({
        name: z.string().min(1).max(48).describe("Token display name."),
        ticker: z.string().min(1).max(12).describe("Token ticker symbol without leading $."),
        description: z.string().min(1).max(280).describe("Token description or utility."),
        preset: z
          .enum(["meme", "indie", "custom"])
          .describe("Bonding curve preset: 'meme' (16k->69k USDC), 'indie' (32k->240k USDC, vested), or 'custom'."),
        quoteToken: z.enum(["USDC", "SOL"]).describe("Bonding curve quote currency ('USDC' recommended)."),
        initialMarketCapUsd: z.number().min(1000).max(1_000_000).nullable().describe("Starting market cap for 'custom' preset, or null."),
        migrationMarketCapUsd: z.number().min(5000).max(10_000_000).nullable().describe("Graduation market cap for 'custom' preset, or null."),
        antiSniping: z.boolean().nullable().describe("Enable anti-sniping fee curve, or null for preset default."),
        feeBps: z.union([z.literal(100), z.literal(200)]).describe("Creator swap fee in basis points (100 = 1%, 200 = 2%)."),
        websiteUrl: z.string().nullable().describe("Optional HTTPS website URL, or null."),
        twitterUrl: z.string().nullable().describe("Optional HTTPS X/Twitter URL, or null."),
        telegramUrl: z.string().nullable().describe("Optional HTTPS Telegram URL, or null."),
      }),
      execute: executors.prepareTokenLaunch,
    }),

    searchConversationHistory: tool({
      description:
        "Search or recall the authenticated user's own past AI chat sessions and messages in Otaku.",
      strict: true,
      inputSchema: z.object({
        action: z.enum(["search", "get_recent", "get_thread"]).describe("History operation to run."),
        query: z.string().max(120).nullable().describe("Keyword query when action is 'search', or null."),
        chatId: z.string().max(64).nullable().describe("Chat UUID when action is 'get_thread', or null."),
        limit: z.number().int().min(1).max(20).describe("Maximum items to return (e.g. 5)."),
      }),
      execute: executors.searchConversationHistory,
    }),

    previewTokenLaunch: tool({
      description:
        "Prepare a non-custodial Solana token launch preview card (prefer 'jupiter_studio') with metadata and curve settings without creating a transaction yet.",
      strict: true,
      inputSchema: z.object({
        name: z.string().min(1).max(48).describe("Token display name."),
        ticker: z.string().min(1).max(12).describe("Token ticker symbol."),
        description: z.string().min(1).max(280).describe("Project description."),
        platform: z.enum(["jupiter_studio", "pump", "bags", "bonk"]).describe("Launchpad venue ('jupiter_studio' default)."),
        imageUrl: z.string().nullable().describe("Optional HTTPS artwork URL, or null."),
        initialBuySol: z.number().min(0).max(1000).nullable().describe("Optional initial SOL buy amount, or null."),
        websiteUrl: z.string().nullable().describe("Optional HTTPS website URL, or null."),
        twitterUrl: z.string().nullable().describe("Optional HTTPS X URL, or null."),
        telegramUrl: z.string().nullable().describe("Optional HTTPS Telegram URL, or null."),
      }),
      execute: executors.previewTokenLaunch,
    }),

    previewLimitOrder: tool({
      description:
        "Prepare a non-custodial Solana limit, stop-loss, OCO, or OTOCO trigger order preview card with live market price.",
      strict: true,
      inputSchema: z.object({
        orderType: z.enum(["single", "oco", "otoco"]).describe("Trigger order structure."),
        inputToken: z.string().min(1).max(64).describe("Token to sell (ticker or mint)."),
        outputToken: z.string().min(1).max(64).describe("Token to buy (ticker or mint)."),
        amount: z.string().min(1).max(40).describe("Sell amount in human-readable units."),
        triggerPriceUsd: z.number().positive().nullable().describe("Trigger USD price for single/otoco, or null."),
        tpPriceUsd: z.number().positive().nullable().describe("Take-profit USD price for oco/otoco, or null."),
        slPriceUsd: z.number().positive().nullable().describe("Stop-loss USD price for oco/otoco, or null."),
        expiresInDays: z.number().int().min(1).max(30).describe("Expiry window in days (e.g. 7)."),
      }),
      execute: executors.previewLimitOrder,
    }),

    previewDcaSchedule: tool({
      description:
        "Prepare a non-custodial recurring Dollar-Cost Averaging (DCA) order schedule preview card.",
      strict: true,
      inputSchema: z.object({
        inputToken: z.string().min(1).max(64).describe("Token spent per round (ticker or mint)."),
        outputToken: z.string().min(1).max(64).describe("Token accumulated (ticker or mint)."),
        totalAmount: z.string().min(1).max(40).describe("Total deposit amount."),
        orderCount: z.number().int().min(2).max(365).describe("Total number of rounds (minimum 2)."),
        intervalSeconds: z.number().int().min(60).max(31_536_000).describe("Seconds between rounds (e.g. 86400 for daily)."),
      }),
      execute: executors.previewDcaSchedule,
    }),

    scanWalletTokenAccounts: tool({
      description:
        "Scan the authenticated user's Solana wallet for empty SPL / Token-2022 accounts to reclaim locked rent SOL (~0.00204 SOL each) and tokens eligible to burn-and-close. Renders an interactive selection card where the user can pick accounts or tokens to clean up.",
      strict: true,
      inputSchema: z.object({
        mode: z
          .enum(["all", "empty", "burnable"])
          .describe("Scan filter: 'all' (empty + burnable), 'empty' (zero-balance only), or 'burnable' (non-empty dust/tokens)."),
      }),
      execute: executors.scanWalletTokenAccounts,
    }),

    prepareTokenCleanupTransaction: tool({
      description:
        "Build an unsigned native SPL Token / Token-2022 transaction to reclaim SOL rent from empty accounts ('close_empty') or burn specific dust tokens and close their accounts ('burn_and_close') with 0% protocol fee for on-device Biometric/PIN signing. Always call scanWalletTokenAccounts first and never pass non-zero valuable tokens unless explicitly confirmed by the user.",
      strict: true,
      inputSchema: z.object({
        mode: z
          .enum(["close_empty", "burn_and_close"])
          .describe("'close_empty' (never burns, zero-balance accounts only) or 'burn_and_close' (permanently burns balance + closes account)."),
        tokenAccounts: z
          .array(z.string().min(32).max(44))
          .min(1)
          .max(48)
          .describe("Selected token account (ATA) addresses returned by scanWalletTokenAccounts."),
      }),
      execute: executors.prepareTokenCleanupTransaction,
    }),

    getMyPredictionPositions: tool({
      description:
        "Fetch all open, settled, and claimable Jupiter/Polymarket prediction positions for the authenticated user's wallet, returning an interactive prediction_positions card with positionPubkey values and Close/Claim actions.",
      strict: true,
      inputSchema: z.object({}),
      execute: executors.getMyPredictionPositions,
    }),

    prepareClosePredictionPosition: tool({
      description:
        "Build an unsigned non-custodial transaction to close an active prediction market position before resolution for on-device Biometric/PIN signing. Call getMyPredictionPositions first if you do not have the exact positionPubkey.",
      strict: true,
      inputSchema: z.object({
        positionPubkey: z
          .string()
          .min(32)
          .max(44)
          .describe("On-chain Jupiter Prediction position PDA address."),
        marketTitle: z
          .string()
          .max(120)
          .nullable()
          .describe("Optional short market title label for the approval prompt, or null."),
      }),
      execute: executors.prepareClosePredictionPosition,
    }),

    prepareClaimPredictionWinnings: tool({
      description:
        "Build an unsigned non-custodial transaction to claim/cash out winning prediction market payouts for on-device Biometric/PIN signing. Call getMyPredictionPositions first if you do not have the exact positionPubkey.",
      strict: true,
      inputSchema: z.object({
        positionPubkey: z
          .string()
          .min(32)
          .max(44)
          .describe("Claimable winning Jupiter Prediction position PDA address."),
        marketTitle: z
          .string()
          .max(120)
          .nullable()
          .describe("Optional short market title label, or null."),
      }),
      execute: executors.prepareClaimPredictionWinnings,
    }),

    getMyPerpPositions: tool({
      description:
        "Fetch all open Phoenix Trade perpetual futures positions, unrealized PnL, entry/mark prices, and leverage for the authenticated user's wallet, returning an interactive perp_positions card.",
      strict: true,
      inputSchema: z.object({}),
      execute: executors.getMyPerpPositions,
    }),

    prepareClosePerpPosition: tool({
      description:
        "Build an unsigned reduce-only Phoenix Trade market close transaction to close all or part of an open perpetual futures position (e.g. 'Close my SOL-PERP long') for on-device Biometric/PIN signing. Automatically resolves the opposite closing side from current trader state.",
      strict: true,
      inputSchema: z.object({
        symbol: z.string().min(2).max(24).describe("Perp market symbol such as 'SOL-PERP', 'SOL', or 'BTC-PERP'."),
        size: z
          .string()
          .max(24)
          .nullable()
          .describe("Optional explicit base size to close (e.g. '1.5'), or null to close using closePct / full size."),
        closePct: z
          .number()
          .min(1)
          .max(100)
          .nullable()
          .describe("Optional percentage of open position to close (1-100), or null for 100%."),
        maxSlippageBps: z.number().int().min(1).max(2_500).nullable().describe("Max slippage in bps, or null."),
      }),
      execute: executors.prepareClosePerpPosition,
    }),

    getStudioCreatorFees: tool({
      description:
        "Check unclaimed and total creator trading fees for a token launched on Jupiter Studio Dynamic Bonding Curve (pass token mint address or DBC poolAddress).",
      strict: true,
      inputSchema: z.object({
        mint: z.string().min(32).max(44).nullable().describe("Launched token mint address, or null if poolAddress is provided."),
        poolAddress: z.string().min(32).max(44).nullable().describe("DBC pool address, or null to auto-resolve from mint."),
        quoteSymbol: z.enum(["USDC", "SOL"]).nullable().describe("Quote fee unit ('USDC' default or 'SOL'), or null."),
      }),
      execute: executors.getStudioCreatorFees,
    }),

    prepareClaimStudioFees: tool({
      description:
        "Build an unsigned non-custodial transaction to claim accrued creator trading fees from a Jupiter Studio Dynamic Bonding Curve pool for on-device Biometric/PIN approval.",
      strict: true,
      inputSchema: z.object({
        mint: z.string().min(32).max(44).nullable().describe("Launched token mint address, or null if poolAddress is provided."),
        poolAddress: z.string().min(32).max(44).nullable().describe("DBC pool address, or null to auto-resolve from mint."),
        maxQuoteAmount: z
          .number()
          .int()
          .positive()
          .nullable()
          .describe("Optional integer base-unit fee cap, or null to claim full unclaimed balance."),
        quoteSymbol: z.enum(["USDC", "SOL"]).nullable().describe("Quote fee unit ('USDC' default or 'SOL'), or null."),
      }),
      execute: executors.prepareClaimStudioFees,
    }),

    prepareCreateLimitOrder: tool({
      description:
        "Create a real non-custodial on-chain Jupiter Trigger V2 limit, take-profit, stop-loss, OCO, or OTOCO order returning an unsigned deposit transaction for on-device Biometric/PIN signing. Never executes directly on-chain.",
      strict: true,
      inputSchema: z.object({
        orderKind: z
          .enum(["single", "oco", "otoco"])
          .describe("Order mode: 'single' limit/TP/SL, 'oco' dual TP+SL, or 'otoco' entry + TP/SL."),
        inputToken: z.string().min(1).max(64).describe("Input token ticker or Solana mint to sell/deposit (e.g. 'USDC', 'SOL')."),
        outputToken: z.string().min(1).max(64).describe("Output token ticker or Solana mint to receive."),
        amount: z.string().min(1).max(40).describe("Human-readable decimal amount of inputToken (min ~$10 USD per Jupiter Trigger V2)."),
        triggerPriceUsd: z.number().positive().nullable().describe("Trigger price in USD for 'single' or 'otoco' entry, or null for 'oco'/trailing."),
        tpPriceUsd: z.number().positive().nullable().describe("Take-profit USD price for 'oco' or 'otoco', or null."),
        slPriceUsd: z.number().positive().nullable().describe("Stop-loss USD price for 'oco' or 'otoco', or null."),
        triggerCondition: z.enum(["above", "below"]).nullable().describe("Trigger direction ('above' or 'below'), or null to infer automatically."),
        trailingBps: z.number().int().min(50).max(9_000).nullable().describe("Trailing stop/limit offset in bps (50-9000) for single orders, or null."),
        slippageBps: z.number().int().min(1).max(2_500).nullable().describe("Max execution slippage in bps, or null."),
        expiresInDays: z.number().int().min(1).max(365).describe("Order expiry in days (default 7)."),
      }),
      execute: executors.prepareCreateLimitOrder,
    }),

    getOpenLimitOrders: tool({
      description:
        "List the authenticated user's open or past Jupiter Trigger V2 limit/TP/SL/OCO orders, returning an interactive limit_orders_list card.",
      strict: true,
      inputSchema: z.object({
        state: z.enum(["active", "past"]).nullable().describe("Filter by 'active' (default) or 'past'."),
        mint: z.string().min(32).max(44).nullable().describe("Optional mint filter, or null."),
        limit: z.number().int().min(1).max(50).nullable().describe("Max orders to return (default 20), or null."),
      }),
      execute: executors.getOpenLimitOrders,
    }),

    prepareCancelLimitOrder: tool({
      description:
        "Build an unsigned non-custodial transaction to cancel an open Jupiter Trigger V2 limit order and withdraw locked funds for on-device Biometric/PIN signing. Call getOpenLimitOrders first if orderId is unknown.",
      strict: true,
      inputSchema: z.object({
        orderId: z.string().min(6).max(96).describe("Jupiter Trigger V2 orderId to cancel."),
        marketLabel: z.string().max(120).nullable().describe("Optional short pair label for approval prompt, or null."),
      }),
      execute: executors.prepareCancelLimitOrder,
    }),

    prepareCreateDcaOrder: tool({
      description:
        "Create a real non-custodial on-chain Jupiter Trigger V2 recurring DCA order (time_based or price_conditional) returning an unsigned vault deposit transaction for on-device Biometric/PIN signing.",
      strict: true,
      inputSchema: z.object({
        inputToken: z.string().min(1).max(64).describe("Token ticker or Solana mint to spend across DCA rounds (e.g. 'USDC')."),
        outputToken: z.string().min(1).max(64).describe("Token ticker or Solana mint to accumulate (e.g. 'SOL', 'JUP')."),
        totalAmount: z.string().min(1).max(40).describe("Total human-readable decimal input amount (split across all rounds)."),
        orderCount: z.number().int().min(2).max(365).describe("Number of recurring buys (>= 2)."),
        intervalSeconds: z.number().int().min(60).max(31_536_000).describe("Seconds between rounds (3600=hourly, 86400=daily, 604800=weekly)."),
        dcaMode: z.enum(["time_based", "price_conditional"]).describe("DCA schedule mode ('time_based' default or 'price_conditional')."),
        minPriceUsd: z.number().positive().nullable().describe("Optional minimum output USD price for 'price_conditional' DCA, or null."),
        maxPriceUsd: z.number().positive().nullable().describe("Optional maximum output USD price for 'price_conditional' DCA, or null."),
      }),
      execute: executors.prepareCreateDcaOrder,
    }),

    getActiveDcaOrders: tool({
      description:
        "List the authenticated user's active or past Jupiter Trigger V2 DCA schedules, progress, and next execution time, returning an interactive dca_orders_list card.",
      strict: true,
      inputSchema: z.object({
        state: z.enum(["active", "past"]).nullable().describe("Filter by 'active' (default) or 'past'."),
        mint: z.string().min(32).max(44).nullable().describe("Optional mint filter, or null."),
        limit: z.number().int().min(1).max(50).nullable().describe("Max DCA orders to return (default 20), or null."),
      }),
      execute: executors.getActiveDcaOrders,
    }),

    prepareCancelDcaOrder: tool({
      description:
        "Build an unsigned non-custodial transaction to cancel an active Jupiter Trigger V2 DCA schedule and refund remaining tokens for on-device Biometric/PIN signing. Call getActiveDcaOrders first if orderId is unknown.",
      strict: true,
      inputSchema: z.object({
        orderId: z.string().min(6).max(96).describe("Jupiter Trigger V2 DCA orderId to cancel."),
        pairLabel: z.string().max(120).nullable().describe("Optional pair label for approval prompt, or null."),
      }),
      execute: executors.prepareCancelDcaOrder,
    }),

    getMyYieldPositions: tool({
      description:
        "Fetch the authenticated user's active, entering, exiting, withdrawable, and claimable Solana staking/earn positions across Yield.xyz, returning an interactive yield_positions card.",
      strict: true,
      inputSchema: z.object({
        yieldId: z
          .string()
          .min(3)
          .max(96)
          .nullable()
          .describe("Optional Yield.xyz yieldId filter, or null to scan all Solana positions."),
      }),
      execute: executors.getMyYieldPositions,
    }),

    prepareEnterYield: tool({
      description:
        "Build unsigned Solana transaction(s) to stake SOL or deposit into a Yield.xyz Solana yield/vault opportunity for on-device Biometric/PIN signing. Call getSolanaYields first if yieldId is unknown.",
      strict: true,
      inputSchema: z.object({
        yieldId: z.string().min(3).max(96).describe("Target Yield.xyz Solana opportunity ID."),
        amount: z
          .string()
          .min(1)
          .max(40)
          .describe("Human-readable decimal deposit amount (e.g. '1.5' SOL or '100' USDC)."),
        validatorAddress: z
          .string()
          .min(32)
          .max(44)
          .nullable()
          .describe("Optional preferred Solana validator vote address, or null to auto-select top preferred validator."),
      }),
      execute: executors.prepareEnterYield,
    }),

    prepareExitYield: tool({
      description:
        "Build unsigned Solana transaction(s) to unstake or withdraw from an active Yield.xyz Solana staking or DeFi position for on-device Biometric/PIN signing. Automatically resolves active position amount & validatorAddress if omitted.",
      strict: true,
      inputSchema: z.object({
        yieldId: z.string().min(3).max(96).describe("Yield.xyz opportunity ID to exit."),
        amount: z
          .string()
          .min(1)
          .max(40)
          .nullable()
          .describe("Human-readable decimal amount to withdraw/unstake, or null to unstake full active position."),
        validatorAddress: z
          .string()
          .min(32)
          .max(44)
          .nullable()
          .describe("Optional validator address for native stake exits, or null to auto-resolve from active position."),
        useInstantExecution: z
          .boolean()
          .nullable()
          .describe("True to request instant SOL redemption for liquid staking (e.g. Marinade mSOL) when supported, or null."),
      }),
      execute: executors.prepareExitYield,
    }),

    prepareManageYield: tool({
      description:
        "Build unsigned Solana transaction(s) for a pending Yield.xyz lifecycle action (CLAIM_REWARDS, WITHDRAW, CLAIM_UNSTAKED, etc.) from getMyYieldPositions for on-device Biometric/PIN signing.",
      strict: true,
      inputSchema: z.object({
        yieldId: z.string().min(3).max(96).describe("Yield.xyz opportunity ID."),
        action: z.string().min(1).max(64).describe("Pending action type returned by getMyYieldPositions."),
        passthrough: z.string().min(1).max(4096).describe("Pending action passthrough token returned by getMyYieldPositions."),
        amount: z.string().min(1).max(40).nullable().describe("Optional action amount, or null."),
      }),
      execute: executors.prepareManageYield,
    }),
  };
}
