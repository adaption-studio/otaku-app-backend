import type { AppError } from "@/shared/errors.ts";
import type { JsonObject, JsonValue } from "@/shared/json.ts";
import type { Result } from "@/shared/result.ts";

export interface PerpsCandlesQuery {
  readonly symbol: string;
  readonly timeframe: string;
  readonly limit: number;
}

export interface PerpsOrderHistoryQuery {
  readonly userPublicKey: string;
  readonly limit: number;
  readonly cursor?: string | undefined;
}

export interface PhoenixRegisterIxsRequest {
  readonly traderAuthority: string;
  readonly txFeePayer: string;
  readonly maxPositions?: number | undefined;
}

export interface PhoenixSubmitRegisterTxRequest {
  readonly transaction: string;
  readonly traderAuthority: string;
  readonly txFeePayer: string;
}

export interface PhoenixIsolatedMarketOrderRequest {
  readonly authority: string;
  readonly symbol: string;
  readonly side: "bid" | "ask" | "buy" | "sell";
  readonly size: string;
  readonly leverage?: number | undefined;
  readonly reduceOnly?: boolean | undefined;
  readonly maxSlippageBps?: number | undefined;
}

export interface PhoenixIsolatedLimitOrderRequest {
  readonly authority: string;
  readonly symbol: string;
  readonly side: "bid" | "ask" | "buy" | "sell";
  readonly price: string;
  readonly size: string;
  readonly leverage?: number | undefined;
  readonly postOnly?: boolean | undefined;
  readonly reduceOnly?: boolean | undefined;
}

export interface PhoenixStopLossOrderRequest {
  readonly authority: string;
  readonly symbol: string;
  readonly side: "bid" | "ask" | "buy" | "sell";
  readonly triggerPrice: string;
  readonly size: string;
}

export interface PhoenixCancelConditionalOrderRequest {
  readonly authority: string;
  readonly symbol: string;
  readonly orderId: string;
}

export interface PhoenixPerpsGateway {
  listMarkets(): Promise<Result<JsonValue, AppError>>;
  getLatestMarketStats(): Promise<Result<JsonValue, AppError>>;
  getOrderbook(symbol: string): Promise<Result<JsonValue, AppError>>;
  getCandles(query: PerpsCandlesQuery): Promise<Result<JsonValue, AppError>>;
  getFundingOverview(symbol: string): Promise<Result<JsonValue, AppError>>;
  getTraderState(authorityPublicKey: string): Promise<Result<JsonValue, AppError>>;
  getOrderHistory(query: PerpsOrderHistoryQuery): Promise<Result<JsonValue, AppError>>;
  buildRegisterTraderIxs(request: PhoenixRegisterIxsRequest): Promise<Result<JsonObject, AppError>>;
  submitRegisterTraderTx(
    request: PhoenixSubmitRegisterTxRequest,
  ): Promise<Result<JsonObject, AppError>>;
  buildIsolatedMarketOrder(
    request: PhoenixIsolatedMarketOrderRequest,
  ): Promise<Result<JsonObject, AppError>>;
  buildIsolatedLimitOrder(
    request: PhoenixIsolatedLimitOrderRequest,
  ): Promise<Result<JsonObject, AppError>>;
  buildStopLossOrder(request: PhoenixStopLossOrderRequest): Promise<Result<JsonObject, AppError>>;
  buildCancelConditionalOrder(
    request: PhoenixCancelConditionalOrderRequest,
  ): Promise<Result<JsonObject, AppError>>;
}
