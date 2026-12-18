import { z } from "zod";

import type {
  PerpsCandlesQuery,
  PerpsOrderHistoryQuery,
  PhoenixCancelConditionalOrderRequest,
  PhoenixIsolatedLimitOrderRequest,
  PhoenixIsolatedMarketOrderRequest,
  PhoenixPerpsGateway,
  PhoenixRegisterIxsRequest,
  PhoenixStopLossOrderRequest,
  PhoenixSubmitRegisterTxRequest,
} from "@/domain/perps/ports.ts";
import type { KeyValueCache } from "@/domain/shared/ports.ts";
import type { WalletEventPublisher } from "@/domain/swap/ports.ts";
import { AppError } from "@/shared/errors.ts";
import { jsonValueSchema, type JsonObject, type JsonValue } from "@/shared/json.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const MARKETS_CACHE_TTL_SECONDS = 10;

const ORDERBOOK_CACHE_TTL_SECONDS = 2;

const CANDLES_CACHE_TTL_SECONDS = 10;

const FUNDING_CACHE_TTL_SECONDS = 15;

const SAFE_SYMBOL_PATTERN = /^[A-Z0-9-]{2,24}$/u;

const ALLOWED_TIMEFRAMES = new Set(["1m", "5m", "15m", "30m", "1h", "4h", "1d"]);

const POSITIVE_DECIMAL_PATTERN = /^\d+(?:\.\d{1,12})?$/u;

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/u;

const cachedMarketsOverviewSchema = z.object({
  markets: jsonValueSchema,
  stats: jsonValueSchema,
});

export interface PerpsServiceDependencies {
  readonly gateway: PhoenixPerpsGateway;
  readonly cache: KeyValueCache;
  readonly eventPublisher?: WalletEventPublisher | undefined;
}

function normalizeSymbol(rawSymbol: string): Result<string, AppError> {
  const normalized = rawSymbol.trim().toUpperCase().replace(/-USD$/u, "").replace(/-PERP$/u, "");

  if (!SAFE_SYMBOL_PATTERN.test(normalized)) {
    return err(AppError.validation("Invalid perpetual market symbol."));
  }

  return ok(normalized);
}

export class PerpsApplicationService {
  readonly #gateway: PhoenixPerpsGateway;
  readonly #cache: KeyValueCache;
  readonly #eventPublisher: WalletEventPublisher | undefined;

  constructor(deps: PerpsServiceDependencies) {
    this.#gateway = deps.gateway;
    this.#cache = deps.cache;
    this.#eventPublisher = deps.eventPublisher;
  }

  async listMarketsOverview(): Promise<
    Result<{ readonly markets: JsonValue; readonly stats: JsonValue }, AppError>
  > {
    const cacheKey = "perps:markets:overview";
    const cached = await this.#cache.readString(cacheKey);

    if (cached.present) {
      try {
        const parsed = cachedMarketsOverviewSchema.safeParse(JSON.parse(cached.value));

        if (parsed.success) {
          return ok(parsed.data);
        }
      } catch {
        await this.#cache.remove(cacheKey);
      }
    }

    const [marketsResult, statsResult] = await Promise.all([
      this.#gateway.listMarkets(),
      this.#gateway.getLatestMarketStats(),
    ]);

    if (!marketsResult.ok) {
      return marketsResult;
    }

    const statsValue: JsonValue = statsResult.ok ? statsResult.value : [];
    const combined = { markets: marketsResult.value, stats: statsValue };

    await this.#cache.writeString({
      key: cacheKey,
      value: JSON.stringify(combined),
      ttlSeconds: MARKETS_CACHE_TTL_SECONDS,
    });

    return ok(combined);
  }

  async getOrderbook(rawSymbol: string): Promise<Result<JsonValue, AppError>> {
    const symbolResult = normalizeSymbol(rawSymbol);

    if (!symbolResult.ok) {
      return symbolResult;
    }

    return await this.#readOrFetchCached(
      `perps:orderbook:${symbolResult.value}`,
      ORDERBOOK_CACHE_TTL_SECONDS,
      () => this.#gateway.getOrderbook(symbolResult.value),
    );
  }

  async getCandles(query: PerpsCandlesQuery): Promise<Result<JsonValue, AppError>> {
    const symbolResult = normalizeSymbol(query.symbol);

    if (!symbolResult.ok) {
      return symbolResult;
    }

    const timeframe = query.timeframe.trim();

    if (!ALLOWED_TIMEFRAMES.has(timeframe)) {
      return err(AppError.validation("Unsupported candle timeframe."));
    }

    const limit = Math.max(1, Math.min(500, Math.trunc(query.limit)));

    return await this.#readOrFetchCached(
      `perps:candles:${symbolResult.value}:${timeframe}:${limit}`,
      CANDLES_CACHE_TTL_SECONDS,
      () => this.#gateway.getCandles({ symbol: symbolResult.value, timeframe, limit }),
    );
  }

  async getFundingOverview(rawSymbol: string): Promise<Result<JsonValue, AppError>> {
    const symbolResult = normalizeSymbol(rawSymbol);

    if (!symbolResult.ok) {
      return symbolResult;
    }

    return await this.#readOrFetchCached(
      `perps:funding:${symbolResult.value}`,
      FUNDING_CACHE_TTL_SECONDS,
      () => this.#gateway.getFundingOverview(symbolResult.value),
    );
  }

  async getTraderState(authorityPublicKey: string): Promise<Result<JsonValue, AppError>> {
    return await this.#gateway.getTraderState(authorityPublicKey);
  }

  async getOrderHistory(query: PerpsOrderHistoryQuery): Promise<Result<JsonValue, AppError>> {
    const limit = Math.max(1, Math.min(100, Math.trunc(query.limit)));

    return await this.#gateway.getOrderHistory({
      userPublicKey: query.userPublicKey,
      limit,
      cursor: query.cursor,
    });
  }

  async buildRegisterTraderIxs(
    request: PhoenixRegisterIxsRequest,
  ): Promise<Result<JsonObject, AppError>> {
    return await this.#gateway.buildRegisterTraderIxs(request);
  }

  async submitRegisterTraderTx(
    walletId: string,
    request: PhoenixSubmitRegisterTxRequest,
  ): Promise<Result<JsonObject, AppError>> {
    const trimmed = request.transaction.trim();

    if (trimmed.length < 32 || !BASE64_PATTERN.test(trimmed)) {
      return err(AppError.validation("transaction must be valid base64."));
    }

    const outcome = await this.#gateway.submitRegisterTraderTx({
      ...request,
      transaction: trimmed,
    });

    if (outcome.ok) {
      const parsedSig = z.string().safeParse(outcome.value["signature"]);
      const signature = parsedSig.success ? parsedSig.data : "phoenix_register";

      this.#eventPublisher?.publishPortfolioInvalidation(
        walletId,
        signature,
        "perps.trader.registered",
      );
    }

    return outcome;
  }

  async buildIsolatedMarketOrder(
    request: PhoenixIsolatedMarketOrderRequest,
  ): Promise<Result<JsonObject, AppError>> {
    const symbolResult = normalizeSymbol(request.symbol);

    if (!symbolResult.ok) {
      return symbolResult;
    }

    if (!POSITIVE_DECIMAL_PATTERN.test(request.size) || Number(request.size) <= 0) {
      return err(AppError.validation("Order size must be a positive decimal."));
    }

    return await this.#gateway.buildIsolatedMarketOrder({
      ...request,
      symbol: symbolResult.value,
    });
  }

  async buildIsolatedLimitOrder(
    request: PhoenixIsolatedLimitOrderRequest,
  ): Promise<Result<JsonObject, AppError>> {
    const symbolResult = normalizeSymbol(request.symbol);

    if (!symbolResult.ok) {
      return symbolResult;
    }

    if (
      !POSITIVE_DECIMAL_PATTERN.test(request.size) ||
      Number(request.size) <= 0 ||
      !POSITIVE_DECIMAL_PATTERN.test(request.price) ||
      Number(request.price) <= 0
    ) {
      return err(AppError.validation("Limit order price and size must be positive decimals."));
    }

    return await this.#gateway.buildIsolatedLimitOrder({
      ...request,
      symbol: symbolResult.value,
    });
  }

  async buildStopLossOrder(
    request: PhoenixStopLossOrderRequest,
  ): Promise<Result<JsonObject, AppError>> {
    const symbolResult = normalizeSymbol(request.symbol);

    if (!symbolResult.ok) {
      return symbolResult;
    }

    if (
      !POSITIVE_DECIMAL_PATTERN.test(request.size) ||
      Number(request.size) <= 0 ||
      !POSITIVE_DECIMAL_PATTERN.test(request.triggerPrice) ||
      Number(request.triggerPrice) <= 0
    ) {
      return err(AppError.validation("Stop-loss triggerPrice and size must be positive decimals."));
    }

    return await this.#gateway.buildStopLossOrder({
      ...request,
      symbol: symbolResult.value,
    });
  }

  async buildCancelConditionalOrder(
    request: PhoenixCancelConditionalOrderRequest,
  ): Promise<Result<JsonObject, AppError>> {
    const symbolResult = normalizeSymbol(request.symbol);

    if (!symbolResult.ok) {
      return symbolResult;
    }

    if (request.orderId.trim().length === 0) {
      return err(AppError.validation("orderId is required."));
    }

    return await this.#gateway.buildCancelConditionalOrder({
      ...request,
      symbol: symbolResult.value,
    });
  }

  async #readOrFetchCached(
    cacheKey: string,
    ttlSeconds: number,
    fetcher: () => Promise<Result<JsonValue, AppError>>,
  ): Promise<Result<JsonValue, AppError>> {
    const cached = await this.#cache.readString(cacheKey);

    if (cached.present) {
      try {
        const parsed = jsonValueSchema.safeParse(JSON.parse(cached.value));

        if (parsed.success) {
          return ok(parsed.data);
        }
      } catch {
        await this.#cache.remove(cacheKey);
      }
    }

    const result = await fetcher();

    if (!result.ok) {
      return result;
    }

    await this.#cache.writeString({
      key: cacheKey,
      value: JSON.stringify(result.value),
      ttlSeconds,
    });

    return result;
  }
}
