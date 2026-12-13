import type { AppError } from "@/shared/errors.ts";
import type { Result } from "@/shared/result.ts";

export interface JupiterOrderRequest {
  readonly inputMint: string;
  readonly outputMint: string;
  readonly amountBaseUnits: string;
  readonly slippageBps?: number | undefined;
  readonly takerPublicKey?: string | undefined;
  readonly gasless?: boolean | undefined;
}

export interface JupiterOrderQuote {
  readonly inputMint: string;
  readonly outputMint: string;
  readonly inAmount: string;
  readonly outAmount: string;
  readonly priceImpactPct: string;
  readonly slippageBps: number;
  readonly requestId: string;
  readonly outUsdValue?: string | undefined;
  readonly transaction?: string | undefined;
  readonly router?: string | undefined;
}

export interface JupiterExecuteRequest {
  readonly signedTransaction: string;
  readonly requestId: string;
}

export interface JupiterExecuteOutcome {
  readonly signature: string;
  readonly status: string;
}

export interface JupiterSwapGateway {
  fetchOrder(request: JupiterOrderRequest): Promise<Result<JupiterOrderQuote, AppError>>;
  executeSignedOrder(
    request: JupiterExecuteRequest,
  ): Promise<Result<JupiterExecuteOutcome, AppError>>;
}

export interface SignedTransactionBroadcaster {
  broadcastSignedTransaction(signedTransactionBase64: string): Promise<Result<string, AppError>>;
}

export interface WalletEventPublisher {
  publishPortfolioInvalidation(walletId: string, signature: string, eventType: string): void;
}
