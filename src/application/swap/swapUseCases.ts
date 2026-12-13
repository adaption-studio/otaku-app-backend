import { z } from "zod";

import type { KeyValueCache } from "@/domain/shared/ports.ts";
import type {
  JupiterOrderQuote,
  JupiterSwapGateway,
  SignedTransactionBroadcaster,
  WalletEventPublisher,
} from "@/domain/swap/ports.ts";
import { decodeSolanaPublicKey } from "@/security/base58.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const QUOTE_CACHE_TTL_SECONDS = 5;

const cachedQuoteSchema = z.object({
  inputMint: z.string(),
  outputMint: z.string(),
  inAmount: z.string(),
  outAmount: z.string(),
  priceImpactPct: z.string(),
  slippageBps: z.number(),
  requestId: z.string(),
  outUsdValue: z.string().optional(),
  router: z.string().optional(),
});

export interface SwapServiceDependencies {
  readonly jupiterGateway: JupiterSwapGateway;
  readonly transactionBroadcaster: SignedTransactionBroadcaster;
  readonly cache: KeyValueCache;
  readonly eventPublisher?: WalletEventPublisher | undefined;
}

export interface RequestSwapQuoteCommand {
  readonly inputMint: string;
  readonly outputMint: string;
  readonly amountBaseUnits: string;
  readonly slippageBps: number;
}

export interface BuildSwapTransactionCommand {
  readonly takerPublicKey: string;
  readonly inputMint: string;
  readonly outputMint: string;
  readonly amountBaseUnits: string;
  readonly slippageBps: number;
  readonly gasless: boolean;
}

export interface SubmitSignedSwapCommand {
  readonly walletId: string;
  readonly signedTransaction: string;
  readonly jupiterRequestId?: string | undefined;
}

export interface SwapQuoteView {
  readonly inputMint: string;
  readonly outputMint: string;
  readonly inAmount: number;
  readonly outAmount: number;
  readonly priceImpactPct: string;
  readonly slippageBps: number;
  readonly quoteResponse: JupiterOrderQuote;
}

export interface BuiltSwapView {
  readonly swapTransaction: string;
  readonly jupiterRequestId: string;
}

const POSITIVE_INT_STRING_PATTERN = /^[1-9]\d{0,29}$/u;

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/u;

function validateMintPair(inputMint: string, outputMint: string): Result<void, AppError> {
  const inputCheck = decodeSolanaPublicKey(inputMint);

  if (!inputCheck.ok) {
    return err(AppError.validation("Invalid Solana inputMint address."));
  }

  const outputCheck = decodeSolanaPublicKey(outputMint);

  if (!outputCheck.ok) {
    return err(AppError.validation("Invalid Solana outputMint address."));
  }

  if (inputMint === outputMint) {
    return err(AppError.validation("inputMint and outputMint must be different."));
  }

  return ok(undefined);
}

export class SwapApplicationService {
  readonly #jupiterGateway: JupiterSwapGateway;
  readonly #transactionBroadcaster: SignedTransactionBroadcaster;
  readonly #cache: KeyValueCache;
  readonly #eventPublisher: WalletEventPublisher | undefined;

  constructor(deps: SwapServiceDependencies) {
    this.#jupiterGateway = deps.jupiterGateway;
    this.#transactionBroadcaster = deps.transactionBroadcaster;
    this.#cache = deps.cache;
    this.#eventPublisher = deps.eventPublisher;
  }

  async getQuote(command: RequestSwapQuoteCommand): Promise<Result<SwapQuoteView, AppError>> {
    const mintCheck = validateMintPair(command.inputMint, command.outputMint);

    if (!mintCheck.ok) {
      return mintCheck;
    }

    if (!POSITIVE_INT_STRING_PATTERN.test(command.amountBaseUnits)) {
      return err(AppError.validation("Swap amount must be a positive base-unit integer."));
    }

    const cacheKey = `swap:quote:${command.inputMint}:${command.outputMint}:${command.amountBaseUnits}:${command.slippageBps}`;
    const cached = await this.#cache.readString(cacheKey);

    if (cached.present) {
      try {
        const parsed = cachedQuoteSchema.safeParse(JSON.parse(cached.value));

        if (parsed.success) {
          return ok(this.#toQuoteView(parsed.data));
        }
      } catch {
        await this.#cache.remove(cacheKey);
      }
    }

    const orderResult = await this.#jupiterGateway.fetchOrder({
      inputMint: command.inputMint,
      outputMint: command.outputMint,
      amountBaseUnits: command.amountBaseUnits,
      slippageBps: command.slippageBps,
    });

    if (!orderResult.ok) {
      return orderResult;
    }

    await this.#cache.writeString({
      key: cacheKey,
      value: JSON.stringify(orderResult.value),
      ttlSeconds: QUOTE_CACHE_TTL_SECONDS,
    });

    return ok(this.#toQuoteView(orderResult.value));
  }

  async buildSwapTransaction(
    command: BuildSwapTransactionCommand,
  ): Promise<Result<BuiltSwapView, AppError>> {
    const mintCheck = validateMintPair(command.inputMint, command.outputMint);

    if (!mintCheck.ok) {
      return mintCheck;
    }

    if (!POSITIVE_INT_STRING_PATTERN.test(command.amountBaseUnits)) {
      return err(AppError.validation("Swap amount must be a positive base-unit integer."));
    }

    const orderResult = await this.#jupiterGateway.fetchOrder({
      inputMint: command.inputMint,
      outputMint: command.outputMint,
      amountBaseUnits: command.amountBaseUnits,
      slippageBps: command.slippageBps,
      takerPublicKey: command.takerPublicKey,
      gasless: command.gasless,
    });

    if (!orderResult.ok) {
      return orderResult;
    }

    const unsignedTx = orderResult.value.transaction;

    if (unsignedTx === undefined || unsignedTx.length === 0) {
      return err(
        AppError.upstream("Jupiter Swap API did not return an unsigned transaction."),
      );
    }

    return ok({
      swapTransaction: unsignedTx,
      jupiterRequestId: orderResult.value.requestId,
    });
  }

  async submitSignedTransaction(
    command: SubmitSignedSwapCommand,
  ): Promise<Result<{ readonly signature: string; readonly status: string }, AppError>> {
    const trimmedTx = command.signedTransaction.trim();

    if (trimmedTx.length < 32 || !BASE64_PATTERN.test(trimmedTx)) {
      return err(AppError.validation("signedTransaction must be a valid base64 payload."));
    }

    if (command.jupiterRequestId !== undefined && command.jupiterRequestId.trim().length > 0) {
      const executed = await this.#jupiterGateway.executeSignedOrder({
        signedTransaction: trimmedTx,
        requestId: command.jupiterRequestId.trim(),
      });

      if (!executed.ok) {
        return executed;
      }

      this.#eventPublisher?.publishPortfolioInvalidation(
        command.walletId,
        executed.value.signature,
        "swap.executed",
      );

      return executed;
    }

    const broadcasted = await this.#transactionBroadcaster.broadcastSignedTransaction(trimmedTx);

    if (!broadcasted.ok) {
      return broadcasted;
    }

    this.#eventPublisher?.publishPortfolioInvalidation(
      command.walletId,
      broadcasted.value,
      "transaction.submitted",
    );

    return ok({ signature: broadcasted.value, status: "submitted" });
  }

  #toQuoteView(quote: JupiterOrderQuote): SwapQuoteView {
    return {
      inputMint: quote.inputMint,
      outputMint: quote.outputMint,
      inAmount: Number(quote.inAmount),
      outAmount: Number(quote.outAmount),
      priceImpactPct: quote.priceImpactPct,
      slippageBps: quote.slippageBps,
      quoteResponse: quote,
    };
  }
}
