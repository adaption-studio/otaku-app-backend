import type { AppError } from "@/shared/errors.ts";
import type { JsonObject, JsonValue } from "@/shared/json.ts";
import type { Result } from "@/shared/result.ts";

export interface PredictionMarketsQuery {
  readonly category?: string | undefined;
  readonly filter?: "live" | "trending" | undefined;
  readonly query?: string | undefined;
  readonly includeMarkets: boolean;
  readonly limit: number;
  readonly cursor?: string | undefined;
}

export interface CreatePredictionOrderRequest {
  readonly ownerPubkey: string;
  readonly marketId: string;
  readonly isYes: boolean;
  readonly isBuy: boolean;
  readonly contractsMicro?: string | undefined;
  readonly depositAmount?: string | undefined;
  readonly positionPubkey?: string | undefined;
  readonly maxSlippageBps?: number | undefined;
}

export interface CreatedPredictionOrder {
  readonly orderId: string;
  readonly transaction: string;
  readonly executionContext: JsonObject;
  readonly raw: JsonObject;
}

export interface ExecutePredictionOrderRequest {
  readonly signedTransaction: string;
  readonly executionContext: JsonObject;
}

export interface ExecutePredictionOrderOutcome {
  readonly signature: string;
  readonly status: string;
  readonly orderId?: string | undefined;
}

export interface UnsignedPositionTxOutcome {
  readonly transaction: string;
  readonly executionContext?: JsonObject | undefined;
  readonly raw: JsonObject;
}

export interface JupiterPredictionGateway {
  listEvents(query: PredictionMarketsQuery): Promise<Result<JsonValue, AppError>>;
  getEventOrMarket(id: string): Promise<Result<JsonValue, AppError>>;
  getPositions(ownerPubkey: string): Promise<Result<JsonValue, AppError>>;
  createOrder(request: CreatePredictionOrderRequest): Promise<Result<CreatedPredictionOrder, AppError>>;
  executeOrder(
    request: ExecutePredictionOrderRequest,
  ): Promise<Result<ExecutePredictionOrderOutcome, AppError>>;
  closePosition(
    ownerPubkey: string,
    positionPubkey: string,
  ): Promise<Result<UnsignedPositionTxOutcome, AppError>>;
  claimPosition(
    ownerPubkey: string,
    positionPubkey: string,
  ): Promise<Result<UnsignedPositionTxOutcome, AppError>>;
}
