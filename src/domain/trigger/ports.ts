import type { AppError } from "@/shared/errors.ts";
import type { Option, Result } from "@/shared/result.ts";

export interface TriggerAuthChallenge {
  readonly type: "message";
  readonly challenge: string;
}

export interface TriggerAuthTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAt: string;
  readonly tokenType: "Bearer";
}

export interface TriggerVaultInfo {
  readonly userPubkey: string;
  readonly vaultPubkey: string;
  readonly privyVaultId: string;
}

export interface TriggerSessionRecord {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAtMs: number;
  readonly vaultPubkey: string;
  readonly publicKey: string;
}

export interface TriggerCraftDepositInput {
  readonly accessToken: string;
  readonly inputMint: string;
  readonly outputMint: string;
  readonly userAddress: string;
  readonly amount: string;
  readonly orderType: "price" | "dca";
  readonly orderSubType?: "single" | "oco" | "otoco" | undefined;
}

export interface TriggerCraftedDeposit {
  readonly transaction: string;
  readonly requestId: string;
  readonly receiverAddress: string;
  readonly mint: string;
  readonly amount: string;
  readonly tokenDecimals: number;
}

export interface TriggerCreatePriceOrderInput {
  readonly accessToken: string;
  readonly orderType: "single" | "oco" | "otoco";
  readonly depositRequestId: string;
  readonly depositSignedTx: string;
  readonly userPubkey: string;
  readonly inputMint: string;
  readonly inputAmount: string;
  readonly outputMint: string;
  readonly triggerMint: string;
  readonly triggerCondition?: "above" | "below" | undefined;
  readonly triggerPriceUsd?: number | undefined;
  readonly trailingBps?: number | undefined;
  readonly slippageBps?: number | undefined;
  readonly tpPriceUsd?: number | undefined;
  readonly slPriceUsd?: number | undefined;
  readonly tpSlippageBps?: number | undefined;
  readonly slSlippageBps?: number | undefined;
  readonly expiresAt: number;
}

export interface TriggerPriceOrderCreated {
  readonly id: string;
  readonly txSignature: string;
  readonly depositConfirmed: boolean;
}

export interface TriggerCreateDcaOrderInput {
  readonly accessToken: string;
  readonly depositRequestId: string;
  readonly depositSignedTx: string;
  readonly userPubkey: string;
  readonly inputMint: string;
  readonly outputMint: string;
  readonly inputAmount: string;
  readonly orderCount: number;
  readonly intervalSeconds: number;
  readonly orderType: "time_based" | "price_conditional";
  readonly minPriceUsd?: number | undefined;
  readonly maxPriceUsd?: number | undefined;
  readonly triggerMint?: string | undefined;
}

export interface TriggerDcaOrderCreated {
  readonly id: string;
  readonly txSignature: string;
}

export interface TriggerCancelOrderPrepared {
  readonly id: string;
  readonly transaction: string;
  readonly requestId: string;
  readonly roundsRemaining?: number | undefined;
  readonly refundAmount?: string | undefined;
}

export interface TriggerCancelConfirmed {
  readonly id: string;
  readonly txSignature: string;
}

export interface TriggerPriceOrderItem {
  readonly id: string;
  readonly orderType: "single" | "oco" | "otoco";
  readonly orderState: string;
  readonly inputMint: string;
  readonly initialInputAmount: string;
  readonly remainingInputAmount: string;
  readonly outputMint: string;
  readonly triggerMint: string;
  readonly triggerCondition: "above" | "below" | null;
  readonly triggerPriceUsd: number | null;
  readonly slippageBps: number | null;
  readonly expiresAt: number | null;
  readonly createdAt: number | null;
  readonly fillPercent: number | null;
  readonly trailingBps: number | null;
}

export interface TriggerDcaOrderItem {
  readonly id: string;
  readonly inputMint: string;
  readonly outputMint: string;
  readonly inputAmountInitial: string;
  readonly inputAmountRemaining: string;
  readonly amountPerRound: string;
  readonly outputAmountTotal: string;
  readonly orderType: "time_based" | "price_conditional";
  readonly minPriceUsd: number | null;
  readonly maxPriceUsd: number | null;
  readonly numberOfRounds: number;
  readonly intervalSeconds: number;
  readonly roundsFilled: number;
  readonly fillPercent: number;
  readonly nextFillAt: string | null;
  readonly state: string;
  readonly displayState: string;
}

export interface JupiterTriggerV2Gateway {
  requestChallenge(walletPubkey: string): Promise<Result<TriggerAuthChallenge, AppError>>;
  verifyChallenge(input: {
    readonly walletPubkey: string;
    readonly signature: string;
  }): Promise<Result<TriggerAuthTokens, AppError>>;
  refreshTokens(refreshToken: string): Promise<Result<TriggerAuthTokens, AppError>>;
  getVault(accessToken: string): Promise<Result<TriggerVaultInfo, AppError>>;
  registerVault(accessToken: string): Promise<Result<TriggerVaultInfo, AppError>>;
  craftDeposit(input: TriggerCraftDepositInput): Promise<Result<TriggerCraftedDeposit, AppError>>;
  createPriceOrder(
    input: TriggerCreatePriceOrderInput,
  ): Promise<Result<TriggerPriceOrderCreated, AppError>>;
  listPriceOrders(input: {
    readonly accessToken: string;
    readonly state?: "active" | "past" | undefined;
    readonly mint?: string | undefined;
    readonly limit?: number | undefined;
  }): Promise<Result<readonly TriggerPriceOrderItem[], AppError>>;
  cancelPriceOrder(input: {
    readonly accessToken: string;
    readonly orderId: string;
  }): Promise<Result<TriggerCancelOrderPrepared, AppError>>;
  confirmCancelPriceOrder(input: {
    readonly accessToken: string;
    readonly orderId: string;
    readonly signedTransaction: string;
    readonly cancelRequestId: string;
  }): Promise<Result<TriggerCancelConfirmed, AppError>>;
  createDcaOrder(
    input: TriggerCreateDcaOrderInput,
  ): Promise<Result<TriggerDcaOrderCreated, AppError>>;
  listDcaOrders(input: {
    readonly accessToken: string;
    readonly state?: "active" | "past" | undefined;
    readonly mint?: string | undefined;
    readonly limit?: number | undefined;
  }): Promise<Result<readonly TriggerDcaOrderItem[], AppError>>;
  cancelDcaOrder(input: {
    readonly accessToken: string;
    readonly orderId: string;
  }): Promise<Result<TriggerCancelOrderPrepared, AppError>>;
  confirmCancelDcaOrder(input: {
    readonly accessToken: string;
    readonly orderId: string;
    readonly signedTransaction: string;
    readonly cancelRequestId: string;
  }): Promise<Result<TriggerCancelConfirmed, AppError>>;
}

export interface TriggerSessionStore {
  readSession(walletId: string): Promise<Option<TriggerSessionRecord>>;
  writeSession(walletId: string, session: TriggerSessionRecord): Promise<void>;
  clearSession(walletId: string): Promise<void>;
  savePendingOrderDraft(input: {
    readonly walletId: string;
    readonly requestId: string;
    readonly draftJson: string;
    readonly ttlSeconds: number;
  }): Promise<void>;
  consumePendingOrderDraft(walletId: string, requestId: string): Promise<Option<string>>;
}
