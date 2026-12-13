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

const SAFE_ID_PATTERN = /^[\w.:-]{1,128}$/u;

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/u;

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
