import { z } from "zod";

import type { ResolvedDisplayCurrencyRate } from "@/application/portfolio/portfolioUseCases.ts";
import type {
  MarketDiscoverTab,
  MarketDiscoveryGateway,
  MarketTokenItem,
  TokenDetailsGateway,
  TokenDetailsTimeframe,
  TokenDetailsView,
} from "@/domain/market/ports.ts";
import {
  type DisplayCurrencyCode,
  resolveDisplayCurrencySpec,
} from "@/domain/shared/currencies.ts";
import type { KeyValueCache } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const SOLANA_MINT_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/u;

const TOKEN_DETAIL_FRESH_TTL_SECONDS = 60;

const TOKEN_DETAIL_LONG_TTL_SECONDS = 300;

const TOKEN_SEARCH_CACHE_TTL_SECONDS = 30;

const MAX_SEARCH_QUERY_LENGTH = 80;

const cachedTokenDetailsSchema = z.object({
  mint: z.string(),
  name: z.string(),
  symbol: z.string(),
  icon: z.string(),
  priceUsd: z.number(),
  changePercent: z.number(),
  changeAmountUsd: z.number(),
  marketCapUsd: z.number(),
  liquidityUsd: z.number(),
  volumeUsd: z.number(),
  volume24hUsd: z.number(),
  holders: z.number().nullable(),
  top10HoldersPct: z.number().nullable(),
  riskLevel: z.enum(["Low", "Medium", "High"]),
  isVerified: z.boolean(),
  mintAuthorityRevoked: z.boolean(),
  freezeAuthorityRevoked: z.boolean(),
  description: z.string(),
  quickAiReview: z.string(),
  socials: z.object({
    website: z.string().optional(),
    telegram: z.string().optional(),
    discord: z.string().optional(),
    x: z.string().optional(),
  }),
  timeframe: z.enum(["1H", "6H", "12H", "24H", "7D", "30D", "ALL"]),
  candles: z.array(
    z.object({
      timestamp: z.number(),
      open: z.number(),
      high: z.number(),
      low: z.number(),
      close: z.number(),
      volume: z.number().optional(),
    }),
  ),
  prices: z.array(z.number()),
});

const STALE_BACKUP_TTL_SECONDS = 900;

const cachedMarketTokensSchema = z.array(
  z.object({
    mint: z.string(),
    name: z.string(),
    symbol: z.string(),
    icon: z.string(),
    price: z.number(),
    volume: z.number(),
    priceChange: z.number(),
    marketCap: z.number(),
  }),
);

function resolveFreshTtlSeconds(tab: MarketDiscoverTab): number {
  if (tab === "new") {
    return 60;
  }

  if (tab === "stocks" || tab === "market_cap") {
    return 180;
  }

  return 120;
}

export interface DisplayCurrencyRateResolver {
  resolveDisplayCurrencyRate(
    walletId: string,
    requestedCurrency?: string,
  ): Promise<Result<ResolvedDisplayCurrencyRate, AppError>>;
}

export interface MarketServiceDependencies {
  readonly gateway: MarketDiscoveryGateway;
  readonly tokenDetailsGateway?: TokenDetailsGateway | undefined;
  readonly cache: KeyValueCache;
  readonly logger: Logger;
  readonly fxRateResolver?: DisplayCurrencyRateResolver | undefined;
}

export interface MarketTokenListQuery {
  readonly tab: MarketDiscoverTab;
  readonly limit: number;
  readonly walletId?: string | undefined;
  readonly currency?: string | undefined;
}

export interface MarketTokenSearchQuery {
  readonly query: string;
  readonly limit: number;
  readonly walletId?: string | undefined;
  readonly currency?: string | undefined;
}

export interface MarketTokenListResponse {
  readonly items: readonly MarketTokenItem[];
  readonly currency: DisplayCurrencyCode;
  readonly currencySymbol: string;
  readonly fxRate: number;
}

function applyFxRateToMarketTokens(
  items: readonly MarketTokenItem[],
  fxRate: number,
): readonly MarketTokenItem[] {
  if (fxRate === 1) {
    return items;
  }

  const converted: MarketTokenItem[] = [];

  for (const item of items) {
    converted.push({
      mint: item.mint,
      name: item.name,
      symbol: item.symbol,
      icon: item.icon,
      price: item.price * fxRate,
      volume: item.volume * fxRate,
      priceChange: item.priceChange,
      marketCap: item.marketCap * fxRate,
    });
  }

  return converted;
}

export class MarketDiscoveryApplicationService {
  readonly #gateway: MarketDiscoveryGateway;
  readonly #tokenDetailsGateway: TokenDetailsGateway | undefined;
  readonly #cache: KeyValueCache;
  readonly #logger: Logger;
  readonly #fxRateResolver: DisplayCurrencyRateResolver | undefined;
  readonly #inFlightByTab = new Map<
    string,
    Promise<Result<readonly MarketTokenItem[], AppError>>
  >();
  readonly #inFlightSearch = new Map<
    string,
    Promise<Result<readonly MarketTokenItem[], AppError>>
  >();
  readonly #inFlightTokenDetails = new Map<string, Promise<Result<TokenDetailsView, AppError>>>();

  constructor(deps: MarketServiceDependencies) {
    this.#gateway = deps.gateway;
    this.#tokenDetailsGateway = deps.tokenDetailsGateway;
    this.#cache = deps.cache;
    this.#logger = deps.logger;
    this.#fxRateResolver = deps.fxRateResolver;
  }

  async listTokens(query: MarketTokenListQuery): Promise<Result<MarketTokenListResponse, AppError>> {
    let spec = resolveDisplayCurrencySpec("USD");
    let fxRate = 1;

    if (this.#fxRateResolver !== undefined && query.walletId !== undefined) {
      const rateResult = await this.#fxRateResolver.resolveDisplayCurrencyRate(
        query.walletId,
        query.currency,
      );

      if (!rateResult.ok) {
        return rateResult;
      }

      spec = rateResult.value.spec;
      fxRate = rateResult.value.fxRate;
    }

    const baseTokensResult = await this.#loadUsdTokens(query.tab, query.limit);

    if (!baseTokensResult.ok) {
      return baseTokensResult;
    }

    return ok({
      items: applyFxRateToMarketTokens(baseTokensResult.value, fxRate),
      currency: spec.code,
      currencySymbol: spec.symbol,
      fxRate,
    });
  }

  async searchTokens(
    query: MarketTokenSearchQuery,
  ): Promise<Result<MarketTokenListResponse, AppError>> {
    const cleanQuery = query.query.trim();

    if (cleanQuery.length === 0 || cleanQuery.length > MAX_SEARCH_QUERY_LENGTH) {
      return err(
        AppError.validation(
          `Search query must be between 1 and ${MAX_SEARCH_QUERY_LENGTH} characters.`,
        ),
      );
    }

    const limit = Math.max(1, Math.min(50, Math.trunc(query.limit)));
    let spec = resolveDisplayCurrencySpec("USD");
    let fxRate = 1;

    if (this.#fxRateResolver !== undefined && query.walletId !== undefined) {
      const rateResult = await this.#fxRateResolver.resolveDisplayCurrencyRate(
        query.walletId,
        query.currency,
      );

      if (!rateResult.ok) {
        return rateResult;
      }

      spec = rateResult.value.spec;
      fxRate = rateResult.value.fxRate;
    }

    const isExactMint = SOLANA_MINT_PATTERN.test(cleanQuery);
    const cacheKey = `market:search:v1:${isExactMint ? cleanQuery : cleanQuery.toLowerCase()}`;
    const cached = await this.#cache.readString(cacheKey);

    if (cached.present) {
      try {
        const parsed = cachedMarketTokensSchema.safeParse(JSON.parse(cached.value));

        if (parsed.success) {
          return ok({
            items: applyFxRateToMarketTokens(parsed.data.slice(0, limit), fxRate),
            currency: spec.code,
            currencySymbol: spec.symbol,
            fxRate,
          });
        }

        await this.#cache.remove(cacheKey);
      } catch {
        await this.#cache.remove(cacheKey);
      }
    }

    let inFlight = this.#inFlightSearch.get(cacheKey);

    if (inFlight === undefined) {
      inFlight = this.#gateway.searchTokens(cleanQuery, 50).finally(() => {
        this.#inFlightSearch.delete(cacheKey);
      });
      this.#inFlightSearch.set(cacheKey, inFlight);
    }

    const result = await inFlight;

    if (!result.ok) {
      return result;
    }

    await this.#cache.writeString({
      key: cacheKey,
      value: JSON.stringify(result.value),
      ttlSeconds: TOKEN_SEARCH_CACHE_TTL_SECONDS,
    });

    return ok({
      items: applyFxRateToMarketTokens(result.value.slice(0, limit), fxRate),
      currency: spec.code,
      currencySymbol: spec.symbol,
      fxRate,
    });
  }

  async #loadUsdTokens(
    tab: MarketDiscoverTab,
    rawLimit: number,
  ): Promise<Result<readonly MarketTokenItem[], AppError>> {
    const limit = Math.max(1, Math.min(100, Math.trunc(rawLimit)));
    const freshKey = `market:discover:fresh:${tab}`;
    const staleKey = `market:discover:stale:${tab}`;

    const cachedFresh = await this.#cache.readString(freshKey);

    if (cachedFresh.present) {
      try {
        const parsed = cachedMarketTokensSchema.safeParse(JSON.parse(cachedFresh.value));

        if (parsed.success) {
          return ok(parsed.data.slice(0, limit));
        }

        this.#logger.warn({
          event: "market.fresh_cache_schema_evicted",
          detail: freshKey,
        });
        await this.#cache.remove(freshKey);
      } catch (error) {
        this.#logger.warn({
          event: "market.fresh_cache_corrupt_evicted",
          detail: `${freshKey}: ${error instanceof Error ? error.message : String(error)}`,
        });
        await this.#cache.remove(freshKey);
      }
    }

    let inFlight = this.#inFlightByTab.get(tab);

    if (inFlight === undefined) {
      inFlight = this.#gateway.fetchTokensForTab(tab, 100).finally(() => {
        this.#inFlightByTab.delete(tab);
      });
      this.#inFlightByTab.set(tab, inFlight);
    }

    const result = await inFlight;

    if (result.ok) {
      const serialized = JSON.stringify(result.value);

      await this.#cache.writeString({
        key: freshKey,
        value: serialized,
        ttlSeconds: resolveFreshTtlSeconds(tab),
      });
      await this.#cache.writeString({
        key: staleKey,
        value: serialized,
        ttlSeconds: STALE_BACKUP_TTL_SECONDS,
      });

      return ok(result.value.slice(0, limit));
    }

    this.#logger.warn({
      event: "market.upstream_failed_attempting_stale_fallback",
      detail: `tab=${tab} reason=${result.error.message}`,
    });

    const staleBackup = await this.#cache.readString(staleKey);

    if (staleBackup.present) {
      try {
        const parsed = cachedMarketTokensSchema.safeParse(JSON.parse(staleBackup.value));

        if (parsed.success) {
          this.#logger.warn({
            event: "market.serving_stale_cache",
            detail: `tab=${tab} count=${parsed.data.length}`,
          });

          return ok(parsed.data.slice(0, limit));
        }

        this.#logger.warn({
          event: "market.stale_cache_schema_evicted",
          detail: staleKey,
        });
        await this.#cache.remove(staleKey);
      } catch (error) {
        this.#logger.warn({
          event: "market.stale_cache_corrupt_evicted",
          detail: `${staleKey}: ${error instanceof Error ? error.message : String(error)}`,
        });
        await this.#cache.remove(staleKey);
      }
    }

    return result;
  }

  async getTokenDetails(input: {
    readonly mint: string;
    readonly timeframe: TokenDetailsTimeframe;
  }): Promise<Result<TokenDetailsView, AppError>> {
    const cleanMint = input.mint.trim();

    if (!SOLANA_MINT_PATTERN.test(cleanMint)) {
      return err(AppError.validation("Invalid Solana token mint address."));
    }

    if (this.#tokenDetailsGateway === undefined) {
      return err(AppError.upstream("Token details provider is not configured."));
    }

    const cacheKey = `market:token_detail:v3:${cleanMint}:${input.timeframe}`;
    const cached = await this.#cache.readString(cacheKey);

    if (cached.present) {
      try {
        const parsed = cachedTokenDetailsSchema.safeParse(JSON.parse(cached.value));

        if (parsed.success) {
          return ok(parsed.data);
        }

        await this.#cache.remove(cacheKey);
      } catch {
        await this.#cache.remove(cacheKey);
      }
    }

    let inFlight = this.#inFlightTokenDetails.get(cacheKey);

    if (inFlight === undefined) {
      const gateway = this.#tokenDetailsGateway;

      inFlight = gateway.fetchTokenDetailView(cleanMint, input.timeframe).finally(() => {
        this.#inFlightTokenDetails.delete(cacheKey);
      });
      this.#inFlightTokenDetails.set(cacheKey, inFlight);
    }

    const result = await inFlight;

    if (result.ok) {
      const ttlSeconds =
        input.timeframe === "7D" || input.timeframe === "30D" || input.timeframe === "ALL"
          ? TOKEN_DETAIL_LONG_TTL_SECONDS
          : TOKEN_DETAIL_FRESH_TTL_SECONDS;

      await this.#cache.writeString({
        key: cacheKey,
        value: JSON.stringify(result.value),
        ttlSeconds,
      });
    }

    return result;
  }
}
