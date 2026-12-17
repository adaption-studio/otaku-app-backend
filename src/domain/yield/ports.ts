import type { AppError } from "@/shared/errors.ts";
import type { Result } from "@/shared/result.ts";

export type YieldMechanicsType =
  | "staking"
  | "restaking"
  | "lending"
  | "vault"
  | "liquid-staking"
  | "other";

export interface SolanaYieldToken {
  readonly symbol: string;
  readonly name: string;
  readonly address: string;
  readonly decimals: number;
  readonly logoUri: string | null;
  readonly network: string;
}

export interface SolanaYieldOpportunity {
  readonly id: string;
  readonly name: string;
  readonly providerId: string;
  readonly network: string;
  readonly mechanicsType: YieldMechanicsType;
  readonly apyPct: number;
  readonly rateType: string;
  readonly tvlUsd: number | null;
  readonly canEnter: boolean;
  readonly canExit: boolean;
  readonly requiresValidatorSelection: boolean;
  readonly rewardSchedule: string;
  readonly rewardClaiming: string;
  readonly cooldownSeconds: number | null;
  readonly warmupSeconds: number | null;
  readonly logoUri: string | null;
  readonly description: string | null;
  readonly inputToken: SolanaYieldToken | null;
  readonly outputToken: SolanaYieldToken | null;
}

export interface SolanaYieldValidator {
  readonly address: string;
  readonly name: string;
  readonly logoUri: string | null;
  readonly apyPct: number | null;
  readonly commissionPct: number | null;
  readonly tvlUsd: number | null;
  readonly preferred: boolean;
  readonly minimumStake: string | null;
}

export interface SolanaYieldPendingAction {
  readonly intent: string;
  readonly type: string;
  readonly passthrough: string;
  readonly amount: string | null;
}

export interface SolanaYieldBalancePosition {
  readonly yieldId: string;
  readonly yieldName: string;
  readonly providerId: string;
  readonly balanceType: string;
  readonly amount: string;
  readonly amountUsd: number | null;
  readonly apyPct: number | null;
  readonly isEarning: boolean;
  readonly availableDate: string | null;
  readonly tokenSymbol: string;
  readonly tokenName: string;
  readonly tokenAddress: string | null;
  readonly tokenLogoUri: string | null;
  readonly validatorAddress: string | null;
  readonly validatorName: string | null;
  readonly pendingActions: readonly SolanaYieldPendingAction[];
}

export interface YieldTransactionStep {
  readonly id: string;
  readonly title: string;
  readonly description: string | null;
  readonly type: string;
  readonly status: string;
  readonly stepIndex: number;
  readonly unsignedTransactionBase64: string;
}

export interface YieldActionPrepared {
  readonly actionId: string;
  readonly actionType: string;
  readonly yieldId: string;
  readonly address: string;
  readonly amount: string | null;
  readonly amountUsd: number | null;
  readonly transactions: readonly YieldTransactionStep[];
}

export interface YieldSubmittedHashResult {
  readonly transactionId: string;
  readonly status: string;
  readonly hash: string;
}

export interface ListSolanaYieldsQuery {
  readonly type?: string | undefined;
  readonly token?: string | undefined;
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
}

export interface EnterYieldCommand {
  readonly yieldId: string;
  readonly address: string;
  readonly amount: string;
  readonly validatorAddress?: string | undefined;
}

export interface ExitYieldCommand {
  readonly yieldId: string;
  readonly address: string;
  readonly amount?: string | undefined;
  readonly validatorAddress?: string | undefined;
  readonly useInstantExecution?: boolean | undefined;
}

export interface ManageYieldCommand {
  readonly yieldId: string;
  readonly address: string;
  readonly action: string;
  readonly passthrough: string;
  readonly amount?: string | undefined;
}

export interface YieldXyzGateway {
  listSolanaYields(
    query: ListSolanaYieldsQuery,
  ): Promise<Result<readonly SolanaYieldOpportunity[], AppError>>;

  getYieldById(yieldId: string): Promise<Result<SolanaYieldOpportunity, AppError>>;

  listValidators(
    yieldId: string,
    limit: number,
  ): Promise<Result<readonly SolanaYieldValidator[], AppError>>;

  getSolanaBalances(
    address: string,
    yieldId?: string | undefined,
  ): Promise<Result<readonly SolanaYieldBalancePosition[], AppError>>;

  enterYield(command: EnterYieldCommand): Promise<Result<YieldActionPrepared, AppError>>;

  exitYield(command: ExitYieldCommand): Promise<Result<YieldActionPrepared, AppError>>;

  manageYield(command: ManageYieldCommand): Promise<Result<YieldActionPrepared, AppError>>;

  submitTransactionHash(
    transactionId: string,
    hash: string,
  ): Promise<Result<YieldSubmittedHashResult, AppError>>;
}
