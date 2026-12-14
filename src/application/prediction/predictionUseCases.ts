import { z } from "zod";

import type {
  CreatedPredictionOrder,
  CreatePredictionOrderRequest,
  ExecutePredictionOrderOutcome,
  JupiterPredictionGateway,
  PredictionMarketsQuery,
  UnsignedPositionTxOutcome,
} from "@/domain/prediction/ports.ts";
import type { KeyValueCache } from "@/domain/shared/ports.ts";
import type { WalletEventPublisher } from "@/domain/swap/ports.ts";
import { decodeSolanaPublicKey } from "@/security/base58.ts";
import { AppError } from "@/shared/errors.ts";
import { jsonObjectSchema, jsonValueSchema, type JsonObject, type JsonValue } from "@/shared/json.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const EVENTS_CACHE_TTL_SECONDS = 15;

const MARKET_DETAIL_CACHE_TTL_SECONDS = 10;

const QUOTE_CACHE_TTL_SECONDS = 60;

const SAFE_ID_PATTERN = /^[\w.:-]{1,128}$/u;

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/u;

const cachedPredictionQuoteSchema = z.object({
  quoteId: z.string(),
  orderId: z.string(),
  walletId: z.string(),
  ownerPubkey: z.string(),
  marketId: z.string(),
  side: z.enum(["yes", "no"]),
  amountUsdc: z.string(),
  depositAmount: z.string(),
  shares: z.string(),
  feeUsdc: z.string(),
  expiresAt: z.string(),
  transaction: z.string(),
  executionContext: jsonObjectSchema,
  order: jsonObjectSchema,
});

export interface PredictionOrderQuoteView {
  readonly quoteId: string;
  readonly marketId: string;
  readonly side: "yes" | "no";
  readonly amountUsdc: string;
  readonly shares: string;
  readonly feeUsdc: string;
  readonly expiresAt: string;
  readonly order: JsonObject;
}

export interface BuiltPredictionOrderView {
  readonly orderId: string;
  readonly quoteId: string;
  readonly wallet: string;
  readonly transaction: string;
  readonly executionContext: JsonObject;
  readonly order: JsonObject;
  readonly expectedShares: string;
  readonly feeUsdc: string;
}

export interface PredictionServiceDependencies {
  readonly gateway: JupiterPredictionGateway;
  readonly cache: KeyValueCache;
  readonly eventPublisher?: WalletEventPublisher | undefined;
}

export class PredictionMarketApplicationService {
  readonly #gateway: JupiterPredictionGateway;
  readonly #cache: KeyValueCache;
  readonly #eventPublisher: WalletEventPublisher | undefined;

  constructor(deps: PredictionServiceDependencies) {
    this.#gateway = deps.gateway;
    this.#cache = deps.cache;
    this.#eventPublisher = deps.eventPublisher;
  }

  async listMarkets(query: PredictionMarketsQuery): Promise<Result<JsonValue, AppError>> {
    const cacheKey = `prediction:events:${query.category ?? "all"}:${query.filter ?? "default"}:${query.query ?? ""}:${query.limit}:${query.cursor ?? ""}`;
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

    const result = await this.#gateway.listEvents(query);

    if (!result.ok) {
      return result;
    }

    await this.#cache.writeString({
      key: cacheKey,
      value: JSON.stringify(result.value),
      ttlSeconds: EVENTS_CACHE_TTL_SECONDS,
    });

    return result;
  }

  async getMarketById(id: string): Promise<Result<JsonValue, AppError>> {
    const trimmed = id.trim();

    if (!SAFE_ID_PATTERN.test(trimmed)) {
      return err(AppError.validation("Invalid prediction market identifier."));
    }

    const cacheKey = `prediction:detail:${trimmed}`;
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

    const result = await this.#gateway.getEventOrMarket(trimmed);

    if (!result.ok) {
      return result;
    }

    await this.#cache.writeString({
      key: cacheKey,
      value: JSON.stringify(result.value),
      ttlSeconds: MARKET_DETAIL_CACHE_TTL_SECONDS,
    });

    return result;
  }

  async getPositionsForWallet(ownerPubkey: string): Promise<Result<JsonValue, AppError>> {
    return await this.#gateway.getPositions(ownerPubkey);
  }

  async createOrder(
    command: CreatePredictionOrderRequest,
  ): Promise<Result<CreatedPredictionOrder, AppError>> {
    if (!SAFE_ID_PATTERN.test(command.marketId)) {
      return err(AppError.validation("Invalid prediction marketId."));
    }

    if (command.contractsMicro === undefined && command.depositAmount === undefined) {
      return err(AppError.validation("Provide either contractsMicro or depositAmount."));
    }

    if (!command.isBuy) {
      if (command.positionPubkey === undefined) {
        return err(AppError.validation("positionPubkey is required for sell orders."));
      }

      const pubkeyCheck = decodeSolanaPublicKey(command.positionPubkey);

      if (!pubkeyCheck.ok) {
        return err(AppError.validation("Invalid positionPubkey address."));
      }
    }

    return await this.#gateway.createOrder(command);
  }

  async quoteOrder(input: {
    readonly walletId: string;
    readonly ownerPubkey: string;
    readonly marketId: string;
    readonly side: "yes" | "no";
    readonly amountUsdc: string;
  }): Promise<Result<PredictionOrderQuoteView, AppError>> {
    if (!SAFE_ID_PATTERN.test(input.marketId)) {
      return err(AppError.validation("Invalid prediction marketId."));
    }

    const numericUsdc = Number(input.amountUsdc);

    if (!Number.isFinite(numericUsdc) || numericUsdc <= 0 || numericUsdc > 1_000_000) {
      return err(AppError.validation("amountUsdc must be a positive number up to 1,000,000."));
    }

    const depositAmount = String(Math.max(1, Math.round(numericUsdc * 1_000_000)));

    const created = await this.#gateway.createOrder({
      ownerPubkey: input.ownerPubkey,
      marketId: input.marketId,
      isYes: input.side === "yes",
      isBuy: true,
      depositAmount,
    });

    if (!created.ok) {
      return created;
    }

    const quoteId = `pq_${Bun.randomUUIDv7()}`;
    const expiresAt = new Date(Date.now() + QUOTE_CACHE_TTL_SECONDS * 1_000).toISOString();
    const shares = numericUsdc.toFixed(6);
    const feeUsdc = "0.00";

    await this.#cache.writeString({
      key: `prediction:quote:${input.walletId}:${quoteId}`,
      value: JSON.stringify({
        quoteId,
        orderId: created.value.orderId,
        walletId: input.walletId,
        ownerPubkey: input.ownerPubkey,
        marketId: input.marketId,
        side: input.side,
        amountUsdc: input.amountUsdc,
        depositAmount,
        shares,
        feeUsdc,
        expiresAt,
        transaction: created.value.transaction,
        executionContext: created.value.executionContext,
        order: created.value.raw,
      }),
      ttlSeconds: QUOTE_CACHE_TTL_SECONDS,
    });

    return ok({
      quoteId,
      marketId: input.marketId,
      side: input.side,
      amountUsdc: input.amountUsdc,
      shares,
      feeUsdc,
      expiresAt,
      order: created.value.raw,
    });
  }

  async buildOrderFromQuote(input: {
    readonly walletId: string;
    readonly ownerPubkey: string;
    readonly quoteId: string;
    readonly maxSlippageBps?: number | undefined;
  }): Promise<Result<BuiltPredictionOrderView, AppError>> {
    const trimmedQuoteId = input.quoteId.trim();

    if (!SAFE_ID_PATTERN.test(trimmedQuoteId)) {
      return err(AppError.validation("Invalid prediction quoteId."));
    }

    const cacheKey = `prediction:quote:${input.walletId}:${trimmedQuoteId}`;
    const cached = await this.#cache.readString(cacheKey);

    if (!cached.present) {
      return err(AppError.notFound("Prediction quote expired or not found."));
    }

    let parsedQuote: z.infer<typeof cachedPredictionQuoteSchema>;

    try {
      const validated = cachedPredictionQuoteSchema.safeParse(JSON.parse(cached.value));

      if (!validated.success) {
        await this.#cache.remove(cacheKey);

        return err(AppError.notFound("Prediction quote expired or not found."));
      }

      parsedQuote = validated.data;
    } catch {
      await this.#cache.remove(cacheKey);

      return err(AppError.notFound("Prediction quote expired or not found."));
    }

    let orderId = parsedQuote.orderId;
    let transaction = parsedQuote.transaction;
    let executionContext = parsedQuote.executionContext;
    let order = parsedQuote.order;

    if (input.maxSlippageBps !== undefined) {
      const rebuilt = await this.#gateway.createOrder({
        ownerPubkey: input.ownerPubkey,
        marketId: parsedQuote.marketId,
        isYes: parsedQuote.side === "yes",
        isBuy: true,
        depositAmount: parsedQuote.depositAmount,
        maxSlippageBps: input.maxSlippageBps,
      });

      if (!rebuilt.ok) {
        return rebuilt;
      }

      orderId = rebuilt.value.orderId;
      transaction = rebuilt.value.transaction;
      executionContext = rebuilt.value.executionContext;
      order = rebuilt.value.raw;
    }

    return ok({
      orderId,
      quoteId: parsedQuote.quoteId,
      wallet: input.ownerPubkey,
      transaction,
      executionContext,
      order,
      expectedShares: parsedQuote.shares,
      feeUsdc: parsedQuote.feeUsdc,
    });
  }

  async executeSignedOrder(input: {
    readonly walletId: string;
    readonly signedTransaction: string;
    readonly executionContext: JsonObject;
  }): Promise<Result<ExecutePredictionOrderOutcome, AppError>> {
    const trimmedTx = input.signedTransaction.trim();

    if (trimmedTx.length < 32 || !BASE64_PATTERN.test(trimmedTx)) {
      return err(AppError.validation("signedTransaction must be valid base64."));
    }

    const validatedContext = jsonObjectSchema.safeParse(input.executionContext);

    if (!validatedContext.success) {
      return err(AppError.validation("executionContext must be a JSON object."));
    }

    const executed = await this.#gateway.executeOrder({
      signedTransaction: trimmedTx,
      executionContext: validatedContext.data,
    });

    if (!executed.ok) {
      return executed;
    }

    this.#eventPublisher?.publishPortfolioInvalidation(
      input.walletId,
      executed.value.signature,
      "prediction.order.executed",
    );

    return executed;
  }

  async closePosition(
    ownerPubkey: string,
    positionPubkey: string,
  ): Promise<Result<UnsignedPositionTxOutcome, AppError>> {
    const pubkeyCheck = decodeSolanaPublicKey(positionPubkey);

    if (!pubkeyCheck.ok) {
      return err(AppError.validation("Invalid Solana positionPubkey address."));
    }

    return await this.#gateway.closePosition(ownerPubkey, positionPubkey);
  }

  async claimPosition(
    ownerPubkey: string,
    positionPubkey: string,
  ): Promise<Result<UnsignedPositionTxOutcome, AppError>> {
    const pubkeyCheck = decodeSolanaPublicKey(positionPubkey);

    if (!pubkeyCheck.ok) {
      return err(AppError.validation("Invalid Solana positionPubkey address."));
    }

    return await this.#gateway.claimPosition(ownerPubkey, positionPubkey);
  }
}
