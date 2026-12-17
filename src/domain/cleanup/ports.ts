import type { AppError } from "@/shared/errors.ts";
import type { Result } from "@/shared/result.ts";

export type CleanupMode = "close_empty" | "burn_and_close";

export type CleanupScanMode = "all" | "empty" | "burnable";

export type TokenProgramKind = "spl_token" | "token_2022";

export interface WalletTokenAccountCandidate {
  readonly tokenAccount: string;
  readonly mint: string;
  readonly tokenProgram: TokenProgramKind;
  readonly tokenProgramId: string;
  readonly rawAmount: string;
  readonly decimals: number;
  readonly uiAmount: number;
  readonly rentLamports: number;
  readonly isFrozen: boolean;
  readonly isWrappedSol: boolean;
  readonly hasWithheldFees: boolean;
  readonly eligibleForCloseEmpty: boolean;
  readonly eligibleForBurnAndClose: boolean;
  readonly ineligibleReason: string | null;
}

export interface EnrichedCleanupAccount extends WalletTokenAccountCandidate {
  readonly name: string;
  readonly symbol: string;
  readonly logoUrl: string | null;
  readonly usdValue: number | null;
}

export interface CleanupTargetPair {
  readonly tokenAccount: string;
  readonly mint: string;
  readonly tokenProgramId: string;
  readonly rawAmount: string;
  readonly decimals: number;
  readonly rentLamports: number;
}

export interface PreparedCleanupBatch {
  readonly batchIndex: number;
  readonly totalBatches: number;
  readonly mode: CleanupMode;
  readonly transactionBase64: string;
  readonly wireBytes: number;
  readonly accountCount: number;
  readonly estimatedReclaimLamports: number;
  readonly estimatedReclaimSol: number;
  readonly accounts: readonly string[];
}

export interface PreparedCleanupResult {
  readonly mode: CleanupMode;
  readonly totalAccounts: number;
  readonly totalEstimatedReclaimLamports: number;
  readonly totalEstimatedReclaimSol: number;
  readonly batches: readonly PreparedCleanupBatch[];
}

export interface BuildCleanupTransactionsInput {
  readonly ownerPublicKey: string;
  readonly pairs: readonly CleanupTargetPair[];
  readonly chunkSize?: number | undefined;
}

export interface TokenCleanupGateway {
  scanWalletTokenAccounts(
    ownerPublicKey: string,
  ): Promise<Result<readonly WalletTokenAccountCandidate[], AppError>>;
  buildCloseEmptyTransactions(
    input: BuildCleanupTransactionsInput,
  ): Promise<Result<PreparedCleanupResult, AppError>>;
  buildBurnAndCloseTransactions(
    input: BuildCleanupTransactionsInput,
  ): Promise<Result<PreparedCleanupResult, AppError>>;
}
