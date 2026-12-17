import type {
  CreateStudioTokenInput,
  JupiterStudioGateway,
  PreparedStudioTokenLaunch,
  StudioPoolAddresses,
  SubmittedStudioTokenLaunch,
  SubmitStudioTokenInput,
} from "@/domain/studio/ports.ts";
import { decodeSolanaPublicKey } from "@/security/base58.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

export interface StudioCreatorFeeSummary {
  readonly mintAddress: string | null;
  readonly poolAddress: string;
  readonly configKey: string | null;
  readonly dammV2PoolAddress: string | null;
  readonly unclaimedRaw: string;
  readonly totalRaw: string;
  readonly unclaimedUi: number;
  readonly totalUi: number;
  readonly quoteDecimals: number;
  readonly quoteSymbol: string;
  readonly canClaim: boolean;
}

export interface PreparedStudioCreatorFeeClaim {
  readonly summary: StudioCreatorFeeSummary;
  readonly transactionBase64: string;
  readonly maxQuoteAmount: number;
}

export interface StudioApplicationDependencies {
  readonly gateway: JupiterStudioGateway;
}

export class StudioApplicationService {
  readonly #gateway: JupiterStudioGateway;

  constructor(deps: StudioApplicationDependencies) {
    this.#gateway = deps.gateway;
  }

  async prepareTokenLaunch(
    input: CreateStudioTokenInput,
  ): Promise<Result<PreparedStudioTokenLaunch, AppError>> {
    if (!decodeSolanaPublicKey(input.creatorPublicKey).ok) {
      return err(AppError.validation("Invalid creator wallet public key."));
    }

    const cleanName = input.tokenName.trim();
    const cleanSymbol = input.tokenSymbol.trim().replace(/^\$+/u, "").toUpperCase();
    const cleanDesc = input.description.trim();

    if (cleanName.length === 0 || cleanSymbol.length === 0 || cleanDesc.length === 0) {
      return err(AppError.validation("Token name, symbol, and description are required."));
    }

    return this.#gateway.prepareTokenLaunch({
      ...input,
      tokenName: cleanName,
      tokenSymbol: cleanSymbol,
      description: cleanDesc,
    });
  }

  async submitSignedTokenLaunch(
    input: SubmitStudioTokenInput,
  ): Promise<Result<SubmittedStudioTokenLaunch, AppError>> {
    if (!decodeSolanaPublicKey(input.ownerPublicKey).ok) {
      return err(AppError.validation("Invalid owner wallet public key."));
    }

    if (input.signedTransactionBase64.trim().length < 32) {
      return err(AppError.validation("Signed transaction must be non-empty base64."));
    }

    return this.#gateway.submitSignedTokenLaunch({
      ...input,
      signedTransactionBase64: input.signedTransactionBase64.trim(),
    });
  }

  async getPoolAddressesByMint(mint: string): Promise<Result<StudioPoolAddresses, AppError>> {
    if (!decodeSolanaPublicKey(mint.trim()).ok) {
      return err(AppError.validation("Invalid Solana token mint address."));
    }

    return this.#gateway.getPoolAddressesByMint(mint.trim());
  }

  async getCreatorFees(input: {
    readonly mint?: string | undefined;
    readonly poolAddress?: string | undefined;
    readonly quoteDecimals?: number | undefined;
    readonly quoteSymbol?: string | undefined;
  }): Promise<Result<StudioCreatorFeeSummary, AppError>> {
    const cleanMint = input.mint?.trim() ?? "";
    const cleanPool = input.poolAddress?.trim() ?? "";

    if (cleanMint.length === 0 && cleanPool.length === 0) {
      return err(
        AppError.validation("Either a launched token mint or DBC poolAddress is required."),
      );
    }

    if (cleanMint.length > 0 && !decodeSolanaPublicKey(cleanMint).ok) {
      return err(AppError.validation("Invalid Solana token mint address."));
    }

    if (cleanPool.length > 0 && !decodeSolanaPublicKey(cleanPool).ok) {
      return err(AppError.validation("Invalid Jupiter Studio DBC pool address."));
    }

    let resolvedPoolAddress = cleanPool;
    let configKey: string | null = null;
    let dammV2PoolAddress: string | null = null;

    if (resolvedPoolAddress.length === 0) {
      const poolLookup = await this.#gateway.getPoolAddressesByMint(cleanMint);

      if (!poolLookup.ok) {
        return poolLookup;
      }

      configKey = poolLookup.value.configKey;
      dammV2PoolAddress = poolLookup.value.dammV2PoolAddress;

      if (poolLookup.value.dbcPoolAddress === null) {
        return err(
          AppError.notFound("No Jupiter Studio bonding curve pool found for this token mint."),
        );
      }

      resolvedPoolAddress = poolLookup.value.dbcPoolAddress;
    }

    const feesResult = await this.#gateway.getCreatorFees(resolvedPoolAddress);

    if (!feesResult.ok) {
      return feesResult;
    }

    const quoteDecimals =
      input.quoteDecimals === 9 || input.quoteSymbol?.toUpperCase() === "SOL" ? 9 : 6;

    const quoteSymbol =
      input.quoteSymbol?.trim().toUpperCase() || (quoteDecimals === 9 ? "SOL" : "USDC");

    const scale = 10 ** quoteDecimals;
    const unclaimedRaw = feesResult.value.unclaimedRaw;
    const totalRaw = feesResult.value.totalRaw;
    const unclaimedUi = Number(unclaimedRaw) / scale;
    const totalUi = Number(totalRaw) / scale;

    return ok({
      mintAddress: cleanMint.length > 0 ? cleanMint : null,
      poolAddress: resolvedPoolAddress,
      configKey,
      dammV2PoolAddress,
      unclaimedRaw,
      totalRaw,
      unclaimedUi: Number.isFinite(unclaimedUi) ? unclaimedUi : 0,
      totalUi: Number.isFinite(totalUi) ? totalUi : 0,
      quoteDecimals,
      quoteSymbol,
      canClaim: BigInt(unclaimedRaw) > 0n,
    });
  }

  async prepareClaimCreatorFees(input: {
    readonly ownerPublicKey: string;
    readonly mint?: string | undefined;
    readonly poolAddress?: string | undefined;
    readonly maxQuoteAmount?: number | undefined;
    readonly quoteDecimals?: number | undefined;
    readonly quoteSymbol?: string | undefined;
  }): Promise<Result<PreparedStudioCreatorFeeClaim, AppError>> {
    if (!decodeSolanaPublicKey(input.ownerPublicKey).ok) {
      return err(AppError.validation("Invalid owner wallet public key."));
    }

    const summaryResult = await this.getCreatorFees({
      mint: input.mint,
      poolAddress: input.poolAddress,
      quoteDecimals: input.quoteDecimals,
      quoteSymbol: input.quoteSymbol,
    });

    if (!summaryResult.ok) {
      return summaryResult;
    }

    const summary = summaryResult.value;
    let claimAmount: number;

    if (input.maxQuoteAmount !== undefined) {
      if (!Number.isSafeInteger(input.maxQuoteAmount) || input.maxQuoteAmount <= 0) {
        return err(
          AppError.validation("maxQuoteAmount must be a positive integer in quote base units."),
        );
      }

      claimAmount = input.maxQuoteAmount;
    } else {
      if (BigInt(summary.unclaimedRaw) <= 0n) {
        return err(
          AppError.validation(
            "No unclaimed creator fees are currently available to claim for this pool.",
          ),
        );
      }

      claimAmount = Number(summary.unclaimedRaw);

      if (!Number.isSafeInteger(claimAmount) || claimAmount <= 0) {
        return err(
          AppError.validation("Unclaimed creator fee amount exceeds safe integer bounds."),
        );
      }
    }

    const prepared = await this.#gateway.prepareClaimCreatorFees({
      ownerPublicKey: input.ownerPublicKey,
      poolAddress: summary.poolAddress,
      maxQuoteAmount: claimAmount,
    });

    if (!prepared.ok) {
      return prepared;
    }

    return ok({
      summary,
      transactionBase64: prepared.value.transactionBase64,
      maxQuoteAmount: prepared.value.maxQuoteAmount,
    });
  }
}
