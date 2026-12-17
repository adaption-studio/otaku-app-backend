import type { AppError } from "@/shared/errors.ts";
import type { Result } from "@/shared/result.ts";

export type JupiterStudioPreset = "meme" | "indie" | "custom";

export type JupiterStudioImageContentType =
  | "image/jpeg"
  | "image/png"
  | "image/gif"
  | "image/webp";

export interface CreateStudioTokenInput {
  readonly creatorPublicKey: string;
  readonly tokenName: string;
  readonly tokenSymbol: string;
  readonly description: string;
  readonly preset: JupiterStudioPreset;
  readonly quoteMint?: string | undefined;
  readonly initialMarketCap?: number | undefined;
  readonly migrationMarketCap?: number | undefined;
  readonly antiSniping?: boolean | undefined;
  readonly feeBps?: 100 | 200 | undefined;
  readonly isLpLocked?: boolean | undefined;
  readonly websiteUrl?: string | undefined;
  readonly twitterUrl?: string | undefined;
  readonly telegramUrl?: string | undefined;
  readonly imageBytesBase64?: string | undefined;
  readonly imageContentType?: JupiterStudioImageContentType | undefined;
}

export interface PreparedStudioTokenLaunch {
  readonly transactionBase64: string;
  readonly mint: string;
  readonly imageUrl: string;
  readonly preset: JupiterStudioPreset;
  readonly quoteMint: string;
  readonly initialMarketCap: number;
  readonly migrationMarketCap: number;
  readonly antiSniping: boolean;
  readonly feeBps: 100 | 200;
  readonly isLpLocked: boolean;
  readonly studioUrl: string;
}

export interface SubmitStudioTokenInput {
  readonly ownerPublicKey: string;
  readonly signedTransactionBase64: string;
  readonly content?: string | undefined;
}

export interface SubmittedStudioTokenLaunch {
  readonly mint: string;
  readonly configKey: string;
  readonly studioUrl: string;
}

export interface StudioPoolAddresses {
  readonly dbcPoolAddress: string | null;
  readonly configKey: string | null;
  readonly dammV2PoolAddress: string | null;
}

export interface StudioCreatorFeeBalance {
  readonly poolAddress: string;
  readonly unclaimedRaw: string;
  readonly totalRaw: string;
}

export interface ClaimStudioCreatorFeeInput {
  readonly ownerPublicKey: string;
  readonly poolAddress: string;
  readonly maxQuoteAmount: number;
}

export interface PreparedStudioFeeClaim {
  readonly transactionBase64: string;
  readonly poolAddress: string;
  readonly maxQuoteAmount: number;
}

export interface JupiterStudioGateway {
  prepareTokenLaunch(
    input: CreateStudioTokenInput,
  ): Promise<Result<PreparedStudioTokenLaunch, AppError>>;
  submitSignedTokenLaunch(
    input: SubmitStudioTokenInput,
  ): Promise<Result<SubmittedStudioTokenLaunch, AppError>>;
  getPoolAddressesByMint(mint: string): Promise<Result<StudioPoolAddresses, AppError>>;
  getCreatorFees(poolAddress: string): Promise<Result<StudioCreatorFeeBalance, AppError>>;
  prepareClaimCreatorFees(
    input: ClaimStudioCreatorFeeInput,
  ): Promise<Result<PreparedStudioFeeClaim, AppError>>;
}
