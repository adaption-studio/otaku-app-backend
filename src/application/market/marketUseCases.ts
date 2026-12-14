import { z } from "zod";

import type { ResolvedDisplayCurrencyRate } from "@/application/portfolio/portfolioUseCases.ts";
import type {
  MarketDiscoverTab,
  MarketDiscoveryGateway,
  MarketTokenItem,
} from "@/domain/market/ports.ts";
import {
  type DisplayCurrencyCode,
  resolveDisplayCurrencySpec,
} from "@/domain/shared/currencies.ts";
import type { KeyValueCache } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import type { AppError } from "@/shared/errors.ts";
import { ok, type Result } from "@/shared/result.ts";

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
  readonly #cache: KeyValueCache;
  readonly #logger: Logger;
  readonly #fxRateResolver: DisplayCurrencyRateResolver | undefined;
  readonly #inFlightByTab = new Map<
    string,
    Promise<Result<readonly MarketTokenItem[], AppError>>
  >();

  constructor(deps: MarketServiceDependencies) {
    this.#gateway = deps.gateway;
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
}
