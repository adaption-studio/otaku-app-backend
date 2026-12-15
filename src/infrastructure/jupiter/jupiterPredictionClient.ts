import { z } from "zod";

import type { JupiterConfig } from "@/config/environment.ts";
import type {
  CreatedPredictionOrder,
  CreatePredictionOrderRequest,
  ExecutePredictionOrderOutcome,
  ExecutePredictionOrderRequest,
  JupiterPredictionGateway,
  PredictionMarketsQuery,
  UnsignedPositionTxOutcome,
} from "@/domain/prediction/ports.ts";
import {
  fetchPolymarketEventByMarketId,
  fetchPolymarketFullEventById,
  listPolymarketFallbackEvents,
} from "@/infrastructure/jupiter/polymarketGammaFallback.ts";
import { AppError } from "@/shared/errors.ts";
import { jsonObjectSchema, jsonValueSchema, type JsonObject, type JsonValue } from "@/shared/json.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const jupiterEventCheckSchema = z.object({
  eventId: z.string().min(1).optional(),
  markets: z.array(jsonObjectSchema).optional(),
  metadata: z
    .object({
      eventId: z.string().min(1).optional(),
    })
    .optional(),
});

const PREDICTION_TIMEOUT_MS = 10_000;

const createOrderReplySchema = z.object({
  transaction: z.string().min(1),
  order: z.object({ pubkey: z.string().optional(), id: z.string().optional() }).optional(),
  orderId: z.string().optional(),
  execution: z.object({ context: jsonObjectSchema }).optional(),
});

const executeReplySchema = z.object({
  signature: z.string().min(1),
  status: z.string().optional().default("executed"),
  orderId: z.string().optional(),
});

const positionTxReplySchema = z.object({
  transaction: z.string().min(1),
  execution: z.object({ context: jsonObjectSchema }).optional(),
});

export class HttpJupiterPredictionGateway implements JupiterPredictionGateway {
  readonly #config: JupiterConfig;

  constructor(config: JupiterConfig) {
    this.#config = config;
  }

  #buildHeaders(includeContentType: boolean): Headers {
    const headers = new Headers({ Accept: "application/json" });

    if (includeContentType) {
      headers.set("Content-Type", "application/json");
    }

    if (this.#config.apiKey.length > 0) {
      headers.set("x-api-key", this.#config.apiKey);
    }

    return headers;
  }

  async #fetchJson(
    url: URL,
    init: { readonly method: "GET" | "POST" | "DELETE"; readonly body?: string },
  ): Promise<Result<JsonValue, AppError>> {
    try {
      const response = await fetch(url.toString(), {
        method: init.method,
        headers: this.#buildHeaders(init.body !== undefined),
        body: init.body,
        signal: AbortSignal.timeout(PREDICTION_TIMEOUT_MS),
      });

      const rawText = await response.text();

      if (response.status === 404) {
        return err(AppError.notFound("Prediction market resource not found."));
      }

      if (!response.ok) {
        return err(
          response.status >= 500
            ? AppError.upstream("Jupiter Prediction API is temporarily unavailable.")
            : AppError.validation("Jupiter Prediction API rejected the request."),
        );
      }

      const parsed = jsonValueSchema.safeParse(JSON.parse(rawText));

      if (!parsed.success) {
        return err(AppError.upstream("Unexpected JSON from Jupiter Prediction API."));
      }

      return ok(parsed.data);
    } catch {
      return err(AppError.upstream("Jupiter Prediction API timed out or failed."));
    }
  }

  async listEvents(query: PredictionMarketsQuery): Promise<Result<JsonValue, AppError>> {
    const isSearch = query.query !== undefined && query.query.trim().length > 0;
    const path = isSearch ? "/prediction/v1/events/search" : "/prediction/v1/events";
    const url = new URL(path, this.#config.baseUrl);

    if (isSearch && query.query !== undefined) {
      url.searchParams.set("query", query.query.trim());
    }

    if (query.category !== undefined && query.category.length > 0) {
      url.searchParams.set("category", query.category);
    }

    if (query.filter !== undefined) {
      url.searchParams.set("filter", query.filter);
    }

    url.searchParams.set("includeMarkets", query.includeMarkets ? "true" : "false");
    url.searchParams.set("limit", String(query.limit));

    if (query.cursor !== undefined && query.cursor.length > 0) {
      url.searchParams.set("cursor", query.cursor);
    }

    const jupiterResult = await this.#fetchJson(url, { method: "GET" });

    if (jupiterResult.ok) {
      return jupiterResult;
    }

    const fallback = await listPolymarketFallbackEvents(query);

    if (fallback !== null) {
      return ok(fallback);
    }

    return jupiterResult;
  }

  async getEventOrMarket(id: string): Promise<Result<JsonValue, AppError>> {
    const eventUrl = new URL(`/prediction/v1/events/${encodeURIComponent(id)}`, this.#config.baseUrl);
    eventUrl.searchParams.set("includeMarkets", "true");
    const eventResult = await this.#fetchJson(eventUrl, { method: "GET" });

    if (eventResult.ok) {
      const parsedEvent = jupiterEventCheckSchema.safeParse(eventResult.value);

      if (parsedEvent.success && (parsedEvent.data.markets?.length ?? 0) > 0) {
        return eventResult;
      }

      const enriched = await fetchPolymarketFullEventById(id);

      if (enriched !== null) {
        return ok(enriched);
      }

      return eventResult;
    }

    if (eventResult.error.httpStatus === 404) {
      const marketUrl = new URL(
        `/prediction/v1/markets/${encodeURIComponent(id)}`,
        this.#config.baseUrl,
      );

      const marketResult = await this.#fetchJson(marketUrl, { method: "GET" });

      if (marketResult.ok) {
        // Resolve the parent event so the mobile detail screen gets the full event title & all outcomes.
        const child = jupiterEventCheckSchema.safeParse(marketResult.value);

        const parentEventId = child.success
          ? (child.data.eventId ?? child.data.metadata?.eventId)
          : undefined;

        if (parentEventId !== undefined && parentEventId !== id) {
          const parentUrl = new URL(
            `/prediction/v1/events/${encodeURIComponent(parentEventId)}`,
            this.#config.baseUrl,
          );

          parentUrl.searchParams.set("includeMarkets", "true");
          const parentResult = await this.#fetchJson(parentUrl, { method: "GET" });

          if (parentResult.ok) {
            return parentResult;
          }
        }

        const polymarketFull = await fetchPolymarketEventByMarketId(id);

        if (polymarketFull !== null) {
          return ok(polymarketFull);
        }

        return marketResult;
      }
    }

    // Polymarket Gamma API fallback when Jupiter returns 404 or upstream failure
    const polymarketFallback = await fetchPolymarketFullEventById(id);

    if (polymarketFallback !== null) {
      return ok(polymarketFallback);
    }

    return eventResult;
  }

  async getPositions(ownerPubkey: string): Promise<Result<JsonValue, AppError>> {
    const url = new URL("/prediction/v1/positions", this.#config.baseUrl);

    url.searchParams.set("ownerPubkey", ownerPubkey);

    return await this.#fetchJson(url, { method: "GET" });
  }

  async createOrder(
    request: CreatePredictionOrderRequest,
  ): Promise<Result<CreatedPredictionOrder, AppError>> {
    const url = new URL("/prediction/v1/orders", this.#config.baseUrl);

    const body = JSON.stringify({
      ownerPubkey: request.ownerPubkey,
      marketId: request.marketId,
      isYes: request.isYes,
      isBuy: request.isBuy,
      contractsMicro: request.contractsMicro,
      depositAmount: request.depositAmount,
      positionPubkey: request.positionPubkey,
      maxSlippageBps: request.maxSlippageBps,
    });

    const reply = await this.#fetchJson(url, { method: "POST", body });

    if (!reply.ok) {
      return reply;
    }

    const objResult = jsonObjectSchema.safeParse(reply.value);
    const parsed = createOrderReplySchema.safeParse(reply.value);

    if (!objResult.success || !parsed.success) {
      return err(
        AppError.upstream("Unexpected order build response from Jupiter Prediction API."),
      );
    }

    const orderId =
      parsed.data.orderId ??
      parsed.data.order?.pubkey ??
      parsed.data.order?.id ??
      Bun.randomUUIDv7();

    const executionContext: JsonObject = parsed.data.execution?.context ?? {};

    return ok({
      orderId,
      transaction: parsed.data.transaction,
      executionContext,
      raw: objResult.data,
    });
  }

  async executeOrder(
    request: ExecutePredictionOrderRequest,
  ): Promise<Result<ExecutePredictionOrderOutcome, AppError>> {
    const url = new URL("/prediction/v1/execute", this.#config.baseUrl);

    const reply = await this.#fetchJson(url, {
      method: "POST",
      body: JSON.stringify({
        signedTransaction: request.signedTransaction,
        context: request.executionContext,
      }),
    });

    if (!reply.ok) {
      return reply;
    }

    const parsed = executeReplySchema.safeParse(reply.value);

    if (!parsed.success) {
      return err(
        AppError.upstream("Unexpected execute response from Jupiter Prediction API."),
      );
    }

    return ok({
      signature: parsed.data.signature,
      status: parsed.data.status,
      orderId: parsed.data.orderId,
    });
  }

  async closePosition(
    ownerPubkey: string,
    positionPubkey: string,
  ): Promise<Result<UnsignedPositionTxOutcome, AppError>> {
    const url = new URL(
      `/prediction/v1/positions/${encodeURIComponent(positionPubkey)}`,
      this.#config.baseUrl,
    );

    url.searchParams.set("ownerPubkey", ownerPubkey);

    const reply = await this.#fetchJson(url, { method: "DELETE" });

    if (!reply.ok) {
      return reply;
    }

    return this.#parsePositionTxReply(reply.value);
  }

  async claimPosition(
    ownerPubkey: string,
    positionPubkey: string,
  ): Promise<Result<UnsignedPositionTxOutcome, AppError>> {
    const url = new URL(
      `/prediction/v1/positions/${encodeURIComponent(positionPubkey)}/claim`,
      this.#config.baseUrl,
    );

    const reply = await this.#fetchJson(url, {
      method: "POST",
      body: JSON.stringify({ ownerPubkey }),
    });

    if (!reply.ok) {
      return reply;
    }

    return this.#parsePositionTxReply(reply.value);
  }

  #parsePositionTxReply(value: JsonValue): Result<UnsignedPositionTxOutcome, AppError> {
    const objResult = jsonObjectSchema.safeParse(value);
    const parsed = positionTxReplySchema.safeParse(value);

    if (!objResult.success || !parsed.success) {
      return err(
        AppError.upstream("Unexpected position tx response from Jupiter Prediction API."),
      );
    }

    return ok({
      transaction: parsed.data.transaction,
      executionContext: parsed.data.execution?.context,
      raw: objResult.data,
    });
  }
}
