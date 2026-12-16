import type { PhoenixConfig } from "@/config/environment.ts";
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
import { AppError } from "@/shared/errors.ts";
import { jsonObjectSchema, jsonValueSchema, type JsonObject, type JsonValue } from "@/shared/json.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const PHOENIX_TIMEOUT_MS = 10_000;

function resolveTimeframeDurationMs(timeframe: string): number {
  switch (timeframe) {
    case "1s":
      return 1_000;
    case "5s":
      return 5_000;
    case "1m":
      return 60_000;
    case "5m":
      return 300_000;
    case "15m":
      return 900_000;
    case "30m":
      return 1_800_000;
    case "1h":
      return 3_600_000;
    case "4h":
      return 14_400_000;
    case "1d":
      return 86_400_000;
    default:
      return 900_000;
  }
}

export class HttpPhoenixPerpsGateway implements PhoenixPerpsGateway {
  readonly #config: PhoenixConfig;

  constructor(config: PhoenixConfig) {
    this.#config = config;
  }

  async #requestJson(
    url: URL,
    init: { readonly method: "GET" | "POST"; readonly body?: string },
  ): Promise<Result<JsonValue, AppError>> {
    const headers = new Headers({ Accept: "application/json" });

    if (init.body !== undefined) {
      headers.set("Content-Type", "application/json");
    }

    if (this.#config.builderCode.length > 0) {
      headers.set("X-Phoenix-Builder-Code", this.#config.builderCode);
    }

    try {
      const response = await fetch(url.toString(), {
        method: init.method,
        headers,
        body: init.body,
        signal: AbortSignal.timeout(PHOENIX_TIMEOUT_MS),
      });

      const rawText = await response.text();

      if (response.status === 404) {
        return err(AppError.notFound("Phoenix perpetual resource not found."));
      }

      if (response.status === 429) {
        return err(AppError.rateLimited("Phoenix Trade upstream rate limit reached. Retry shortly."));
      }

      if (!response.ok) {
        return err(
          response.status >= 500
            ? AppError.upstream("Phoenix Trade API is temporarily unavailable.")
            : AppError.validation("Phoenix Trade API rejected the request."),
        );
      }

      const parsed = jsonValueSchema.safeParse(JSON.parse(rawText));

      if (!parsed.success) {
        return err(AppError.upstream("Unexpected JSON from Phoenix Trade API."));
      }

      return ok(parsed.data);
    } catch {
      return err(AppError.upstream("Phoenix Trade API request timed out or failed."));
    }
  }

  async #postJsonBody(path: string, serializedBody: string): Promise<Result<JsonObject, AppError>> {
    const url = new URL(path, this.#config.baseUrl);
    const reply = await this.#requestJson(url, { method: "POST", body: serializedBody });

    if (!reply.ok) {
      return reply;
    }

    const parsed = jsonObjectSchema.safeParse(reply.value);

    if (!parsed.success) {
      return err(AppError.upstream("Expected JSON object from Phoenix Trade API."));
    }

    return ok(parsed.data);
  }

  async listMarkets(): Promise<Result<JsonValue, AppError>> {
    return await this.#requestJson(new URL("/v1/view/exchange/markets", this.#config.baseUrl), {
      method: "GET",
    });
  }

  async getLatestMarketStats(): Promise<Result<JsonValue, AppError>> {
    return await this.#requestJson(new URL("/v1/market/stats/latest", this.#config.baseUrl), {
      method: "GET",
    });
  }

  async getOrderbook(symbol: string): Promise<Result<JsonValue, AppError>> {
    return await this.#requestJson(
      new URL(`/v1/view/orderbook/${encodeURIComponent(symbol)}`, this.#config.baseUrl),
      { method: "GET" },
    );
  }

  async getCandles(query: PerpsCandlesQuery): Promise<Result<JsonValue, AppError>> {
    const url = new URL(`/v1/candles_v2/${encodeURIComponent(query.symbol)}`, this.#config.baseUrl);
    const to = Date.now();
    const boundedLimit = Math.max(1, Math.min(500, Math.trunc(query.limit)));
    const lookbackBars = Math.max(boundedLimit + 4, 24);
    const from = to - resolveTimeframeDurationMs(query.timeframe) * lookbackBars;

    url.searchParams.set("timeframe", query.timeframe);
    url.searchParams.set("from", String(from));
    url.searchParams.set("to", String(to));
    url.searchParams.set("limit", String(boundedLimit));
    url.searchParams.set("includePartial", "true");

    return await this.#requestJson(url, { method: "GET" });
  }

  async getFundingOverview(symbol: string): Promise<Result<JsonValue, AppError>> {
    return await this.#requestJson(
      new URL(`/v1/funding/overview/${encodeURIComponent(symbol)}`, this.#config.baseUrl),
      { method: "GET" },
    );
  }

  async getTraderState(authorityPublicKey: string): Promise<Result<JsonValue, AppError>> {
    return await this.#requestJson(
      new URL(`/v1/trader/state/${encodeURIComponent(authorityPublicKey)}`, this.#config.baseUrl),
      { method: "GET" },
    );
  }

  async getOrderHistory(query: PerpsOrderHistoryQuery): Promise<Result<JsonValue, AppError>> {
    const url = new URL(
      `/v1/users/${encodeURIComponent(query.userPublicKey)}/orders_v2`,
      this.#config.baseUrl,
    );

    url.searchParams.set("limit", String(query.limit));

    if (query.cursor !== undefined && query.cursor.length > 0) {
      url.searchParams.set("cursor", query.cursor);
    }

    return await this.#requestJson(url, { method: "GET" });
  }

  async buildRegisterTraderIxs(
    request: PhoenixRegisterIxsRequest,
  ): Promise<Result<JsonObject, AppError>> {
    return await this.#postJsonBody(
      "/v1/exchange/build-register-ixs",
      JSON.stringify({
        traderAuthority: request.traderAuthority,
        txFeePayer: request.txFeePayer,
        maxPositions: request.maxPositions,
      }),
    );
  }

  async submitRegisterTraderTx(
    request: PhoenixSubmitRegisterTxRequest,
  ): Promise<Result<JsonObject, AppError>> {
    return await this.#postJsonBody(
      "/v1/exchange/send-register-ixs",
      JSON.stringify({
        transaction: request.transaction,
        traderAuthority: request.traderAuthority,
        txFeePayer: request.txFeePayer,
      }),
    );
  }

  async buildIsolatedMarketOrder(
    request: PhoenixIsolatedMarketOrderRequest,
  ): Promise<Result<JsonObject, AppError>> {
    return await this.#postJsonBody(
      "/v1/ix/place-isolated-market-order",
      JSON.stringify({
        authority: request.authority,
        symbol: request.symbol,
        side: request.side,
        size: request.size,
        leverage: request.leverage,
        reduceOnly: request.reduceOnly,
        maxSlippageBps: request.maxSlippageBps,
      }),
    );
  }

  async buildIsolatedLimitOrder(
    request: PhoenixIsolatedLimitOrderRequest,
  ): Promise<Result<JsonObject, AppError>> {
    return await this.#postJsonBody(
      "/v1/ix/place-isolated-limit-order",
      JSON.stringify({
        authority: request.authority,
        symbol: request.symbol,
        side: request.side,
        price: request.price,
        size: request.size,
        leverage: request.leverage,
        postOnly: request.postOnly,
        reduceOnly: request.reduceOnly,
      }),
    );
  }

  async buildStopLossOrder(
    request: PhoenixStopLossOrderRequest,
  ): Promise<Result<JsonObject, AppError>> {
    return await this.#postJsonBody(
      "/v1/ix/place-stop-loss-order",
      JSON.stringify({
        authority: request.authority,
        symbol: request.symbol,
        side: request.side,
        triggerPrice: request.triggerPrice,
        size: request.size,
      }),
    );
  }

  async buildCancelConditionalOrder(
    request: PhoenixCancelConditionalOrderRequest,
  ): Promise<Result<JsonObject, AppError>> {
    return await this.#postJsonBody(
      "/v1/ix/cancel-conditional-order",
      JSON.stringify({
        authority: request.authority,
        symbol: request.symbol,
        orderId: request.orderId,
      }),
    );
  }
}
