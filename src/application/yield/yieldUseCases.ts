import { z } from "zod";

import type { KeyValueCache } from "@/domain/shared/ports.ts";
import type { WalletEventPublisher } from "@/domain/swap/ports.ts";
import type {
  SolanaYieldBalancePosition,
  SolanaYieldOpportunity,
  SolanaYieldValidator,
  YieldActionPrepared,
  YieldSubmittedHashResult,
  YieldXyzGateway,
} from "@/domain/yield/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { decodeSolanaPublicKey, decodeSolanaSignature } from "@/security/base58.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const SAFE_YIELD_ID_PATTERN = /^[a-z0-9][a-z0-9-]{2,96}$/u;

const SAFE_TX_ID_PATTERN = /^[A-Za-z0-9_-]{6,128}$/u;

const POSITIVE_DECIMAL_PATTERN = /^(?:0\.\d*[1-9]\d*|[1-9]\d*(?:\.\d+)?)$/u;

const OPPORTUNITIES_CACHE_TTL_SECONDS = 120;

const VALIDATORS_CACHE_TTL_SECONDS = 300;

const cachedTokenSchema = z.object({
  symbol: z.string(),
  name: z.string(),
  address: z.string(),
  decimals: z.number().int(),
  logoUri: z.string().nullable(),
  network: z.string(),
});

const cachedOpportunitySchema = z.object({
  id: z.string(),
  name: z.string(),
  providerId: z.string(),
  network: z.string(),
  mechanicsType: z.enum([
    "staking",
    "restaking",
    "lending",
    "vault",
    "liquid-staking",
    "other",
  ]),
  apyPct: z.number(),
  rateType: z.string(),
  tvlUsd: z.number().nullable(),
  canEnter: z.boolean(),
  canExit: z.boolean(),
  requiresValidatorSelection: z.boolean(),
  rewardSchedule: z.string(),
  rewardClaiming: z.string(),
  cooldownSeconds: z.number().nullable(),
  warmupSeconds: z.number().nullable(),
  logoUri: z.string().nullable(),
  description: z.string().nullable(),
  inputToken: cachedTokenSchema.nullable(),
  outputToken: cachedTokenSchema.nullable(),
});

const cachedValidatorSchema = z.object({
  address: z.string(),
  name: z.string(),
  logoUri: z.string().nullable(),
  apyPct: z.number().nullable(),
  commissionPct: z.number().nullable(),
  tvlUsd: z.number().nullable(),
  preferred: z.boolean(),
  minimumStake: z.string().nullable(),
});

export interface YieldApplicationDependencies {
  readonly gateway: YieldXyzGateway;
  readonly cache: KeyValueCache;
  readonly walletEvents?: WalletEventPublisher | undefined;
  readonly logger: Logger;
}

export class YieldApplicationService {
  readonly #gateway: YieldXyzGateway;
  readonly #cache: KeyValueCache;
  readonly #walletEvents: WalletEventPublisher | undefined;
  readonly #logger: Logger;

  constructor(deps: YieldApplicationDependencies) {
    this.#gateway = deps.gateway;
    this.#cache = deps.cache;
    this.#walletEvents = deps.walletEvents;
    this.#logger = deps.logger;
  }

  async listSolanaYields(input?: {
    readonly type?: string | undefined;
    readonly token?: string | undefined;
    readonly limit?: number | undefined;
  }): Promise<Result<readonly SolanaYieldOpportunity[], AppError>> {
    const type = input?.type?.trim().toLowerCase() ?? "";
    const token = input?.token?.trim() ?? "";
    const limit = Math.min(Math.max(input?.limit ?? 20, 1), 50);
    const cacheKey = `yield:solana:list:${type || "all"}:${token.toLowerCase() || "all"}:${limit}`;

    const cached = await this.#cache.readString(cacheKey);

    if (cached.present) {
      try {
        const parsed = z.array(cachedOpportunitySchema).safeParse(JSON.parse(cached.value));

        if (parsed.success) {
          return ok(parsed.data);
        }
      } catch {
        // Ignore stale or corrupt cache entry and re-fetch upstream.
      }
    }

    const result = await this.#gateway.listSolanaYields({
      type: type.length > 0 ? type : undefined,
      token: token.length > 0 ? token : undefined,
      limit,
    });

    if (!result.ok) {
      return result;
    }

    await this.#cache.writeString({
      key: cacheKey,
      value: JSON.stringify(result.value),
      ttlSeconds: OPPORTUNITIES_CACHE_TTL_SECONDS,
    });

    return result;
  }

  async getYieldDetail(yieldId: string): Promise<Result<SolanaYieldOpportunity, AppError>> {
    const cleanId = yieldId.trim();

    if (!SAFE_YIELD_ID_PATTERN.test(cleanId)) {
      return err(AppError.validation("Invalid Yield.xyz yieldId format."));
    }

    return await this.#gateway.getYieldById(cleanId);
  }

  async listValidators(
    yieldId: string,
    limit = 15,
  ): Promise<Result<readonly SolanaYieldValidator[], AppError>> {
    const cleanId = yieldId.trim();

    if (!SAFE_YIELD_ID_PATTERN.test(cleanId)) {
      return err(AppError.validation("Invalid Yield.xyz yieldId format."));
    }

    const clampedLimit = Math.min(Math.max(limit, 1), 50);
    const cacheKey = `yield:solana:validators:${cleanId}:${clampedLimit}`;
    const cached = await this.#cache.readString(cacheKey);

    if (cached.present) {
      try {
        const parsed = z.array(cachedValidatorSchema).safeParse(JSON.parse(cached.value));

        if (parsed.success) {
          return ok(parsed.data);
        }
      } catch {
        // Re-fetch from upstream.
      }
    }

    const result = await this.#gateway.listValidators(cleanId, clampedLimit);

    if (!result.ok) {
      return result;
    }

    await this.#cache.writeString({
      key: cacheKey,
      value: JSON.stringify(result.value),
      ttlSeconds: VALIDATORS_CACHE_TTL_SECONDS,
    });

    return result;
  }

  async getWalletPositions(input: {
    readonly publicKey: string;
    readonly yieldId?: string | undefined;
  }): Promise<Result<readonly SolanaYieldBalancePosition[], AppError>> {
    const cleanPubkey = input.publicKey.trim();

    if (!decodeSolanaPublicKey(cleanPubkey).ok) {
      return err(AppError.validation("Invalid Solana wallet public key."));
    }

    const cleanYieldId = input.yieldId?.trim();

    if (cleanYieldId !== undefined && cleanYieldId.length > 0 && !SAFE_YIELD_ID_PATTERN.test(cleanYieldId)) {
      return err(AppError.validation("Invalid Yield.xyz yieldId format."));
    }

    const [balancesResult, catalogResult] = await Promise.all([
      this.#gateway.getSolanaBalances(
        cleanPubkey,
        cleanYieldId !== undefined && cleanYieldId.length > 0 ? cleanYieldId : undefined,
      ),
      this.listSolanaYields({ limit: 50 }),
    ]);

    if (!balancesResult.ok) {
      return balancesResult;
    }

    const catalogById = new Map<string, SolanaYieldOpportunity>();

    if (catalogResult.ok) {
      for (const item of catalogResult.value) {
        catalogById.set(item.id, item);
      }
    }

    const enriched: SolanaYieldBalancePosition[] = [];

    for (const pos of balancesResult.value) {
      const meta = catalogById.get(pos.yieldId);

      enriched.push({
        ...pos,
        yieldName: meta?.name ?? pos.yieldName,
        providerId: meta?.providerId ?? pos.providerId,
        apyPct: pos.apyPct ?? meta?.apyPct ?? null,
        tokenLogoUri: pos.tokenLogoUri ?? meta?.inputToken?.logoUri ?? meta?.logoUri ?? null,
      });
    }

    return ok(enriched);
  }

  async prepareEnterYield(input: {
    readonly publicKey: string;
    readonly yieldId: string;
    readonly amount: string;
    readonly validatorAddress?: string | undefined;
  }): Promise<Result<YieldActionPrepared, AppError>> {
    const cleanPubkey = input.publicKey.trim();

    if (!decodeSolanaPublicKey(cleanPubkey).ok) {
      return err(AppError.validation("Invalid Solana wallet public key."));
    }

    const cleanYieldId = input.yieldId.trim();

    if (!SAFE_YIELD_ID_PATTERN.test(cleanYieldId)) {
      return err(AppError.validation("Invalid Yield.xyz yieldId format."));
    }

    const cleanAmount = input.amount.trim();

    if (!POSITIVE_DECIMAL_PATTERN.test(cleanAmount)) {
      return err(AppError.validation("Yield deposit amount must be a positive decimal number."));
    }

    let resolvedValidator = input.validatorAddress?.trim();

    if (resolvedValidator !== undefined && resolvedValidator.length > 0) {
      if (!decodeSolanaPublicKey(resolvedValidator).ok) {
        return err(AppError.validation("Invalid Solana validator address."));
      }
    } else {
      resolvedValidator = undefined;
    }

    const detailResult = await this.#gateway.getYieldById(cleanYieldId);

    if (!detailResult.ok) {
      return detailResult;
    }

    if (detailResult.value.network !== "solana") {
      return err(AppError.validation("Only Solana yield opportunities are supported."));
    }

    if (!detailResult.value.canEnter) {
      return err(AppError.validation("Deposits are currently paused for this yield opportunity."));
    }

    if (detailResult.value.requiresValidatorSelection && resolvedValidator === undefined) {
      const validatorsRes = await this.listValidators(cleanYieldId, 5);

      if (!validatorsRes.ok) {
        return validatorsRes;
      }

      const preferred =
        validatorsRes.value.find((item) => item.preferred) ?? validatorsRes.value[0];

      if (preferred === undefined) {
        return err(AppError.validation("A validator selection is required for this staking yield."));
      }

      resolvedValidator = preferred.address;
    }

    return await this.#gateway.enterYield({
      yieldId: cleanYieldId,
      address: cleanPubkey,
      amount: cleanAmount,
      validatorAddress: resolvedValidator,
    });
  }

  async prepareExitYield(input: {
    readonly publicKey: string;
    readonly yieldId: string;
    readonly amount?: string | undefined;
    readonly validatorAddress?: string | undefined;
    readonly useInstantExecution?: boolean | undefined;
  }): Promise<Result<YieldActionPrepared, AppError>> {
    const cleanPubkey = input.publicKey.trim();

    if (!decodeSolanaPublicKey(cleanPubkey).ok) {
      return err(AppError.validation("Invalid Solana wallet public key."));
    }

    const cleanYieldId = input.yieldId.trim();

    if (!SAFE_YIELD_ID_PATTERN.test(cleanYieldId)) {
      return err(AppError.validation("Invalid Yield.xyz yieldId format."));
    }

    let resolvedAmount = input.amount?.trim();

    if (resolvedAmount !== undefined && resolvedAmount.length > 0 && !POSITIVE_DECIMAL_PATTERN.test(resolvedAmount)) {
      return err(AppError.validation("Exit amount must be a positive decimal number."));
    }

    if (resolvedAmount === undefined || resolvedAmount.length === 0) {
      resolvedAmount = undefined;
    }

    let resolvedValidator = input.validatorAddress?.trim();

    if (resolvedValidator !== undefined && resolvedValidator.length > 0) {
      if (!decodeSolanaPublicKey(resolvedValidator).ok) {
        return err(AppError.validation("Invalid Solana validator address."));
      }
    } else {
      resolvedValidator = undefined;
    }

    if (resolvedAmount === undefined || resolvedValidator === undefined) {
      const balancesRes = await this.#gateway.getSolanaBalances(cleanPubkey, cleanYieldId);

      if (balancesRes.ok) {
        const activePos =
          balancesRes.value.find((pos) => pos.balanceType.toLowerCase() === "active") ??
          balancesRes.value[0];

        if (activePos !== undefined) {
          if (resolvedAmount === undefined && POSITIVE_DECIMAL_PATTERN.test(activePos.amount)) {
            resolvedAmount = activePos.amount;
          }

          if (resolvedValidator === undefined && activePos.validatorAddress !== null) {
            resolvedValidator = activePos.validatorAddress;
          }
        }
      }
    }

    if (resolvedAmount === undefined) {
      return err(AppError.validation("No active balance or amount found to unstake for this yield."));
    }

    return await this.#gateway.exitYield({
      yieldId: cleanYieldId,
      address: cleanPubkey,
      amount: resolvedAmount,
      validatorAddress: resolvedValidator,
      useInstantExecution: input.useInstantExecution,
    });
  }

  async prepareManageYield(input: {
    readonly publicKey: string;
    readonly yieldId: string;
    readonly action: string;
    readonly passthrough: string;
    readonly amount?: string | undefined;
  }): Promise<Result<YieldActionPrepared, AppError>> {
    const cleanPubkey = input.publicKey.trim();

    if (!decodeSolanaPublicKey(cleanPubkey).ok) {
      return err(AppError.validation("Invalid Solana wallet public key."));
    }

    const cleanYieldId = input.yieldId.trim();

    if (!SAFE_YIELD_ID_PATTERN.test(cleanYieldId)) {
      return err(AppError.validation("Invalid Yield.xyz yieldId format."));
    }

    const cleanAction = input.action.trim();
    const cleanPassthrough = input.passthrough.trim();

    if (cleanAction.length === 0 || cleanAction.length > 64) {
      return err(AppError.validation("Invalid pending yield action type."));
    }

    if (cleanPassthrough.length === 0 || cleanPassthrough.length > 4_096) {
      return err(AppError.validation("Invalid yield manage passthrough token."));
    }

    const cleanAmount = input.amount?.trim();

    if (cleanAmount !== undefined && cleanAmount.length > 0 && !POSITIVE_DECIMAL_PATTERN.test(cleanAmount)) {
      return err(AppError.validation("Manage action amount must be a positive decimal number."));
    }

    return await this.#gateway.manageYield({
      yieldId: cleanYieldId,
      address: cleanPubkey,
      action: cleanAction,
      passthrough: cleanPassthrough,
      amount: cleanAmount !== undefined && cleanAmount.length > 0 ? cleanAmount : undefined,
    });
  }

  async submitTransactionHash(input: {
    readonly walletId: string;
    readonly publicKey: string;
    readonly transactionId: string;
    readonly hash: string;
  }): Promise<Result<YieldSubmittedHashResult, AppError>> {
    const cleanTxId = input.transactionId.trim();

    if (!SAFE_TX_ID_PATTERN.test(cleanTxId)) {
      return err(AppError.validation("Invalid Yield.xyz transactionId format."));
    }

    const cleanHash = input.hash.trim();

    if (!decodeSolanaSignature(cleanHash).ok) {
      return err(AppError.validation("Invalid Solana transaction signature hash."));
    }

    const submitted = await this.#gateway.submitTransactionHash(cleanTxId, cleanHash);

    if (!submitted.ok) {
      return submitted;
    }

    try {
      this.#walletEvents?.publishPortfolioInvalidation(
        input.walletId,
        cleanHash,
        "yield_tx_submitted",
      );
    } catch (error) {
      this.#logger.warn({
        event: "yield.portfolio_event_failed",
        detail: error instanceof Error ? error.message : String(error),
      });
    }

    return submitted;
  }
}
