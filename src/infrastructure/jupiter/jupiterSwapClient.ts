import { z } from "zod";

import type { JupiterConfig } from "@/config/environment.ts";
import type {
  JupiterExecuteOutcome,
  JupiterExecuteRequest,
  JupiterOrderQuote,
  JupiterOrderRequest,
  JupiterSwapGateway,
} from "@/domain/swap/ports.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const JUPITER_TIMEOUT_MS = 10_000;

const jupiterOrderResponseSchema = z.object({
  inputMint: z.string(),
  outputMint: z.string(),
  inAmount: z.union([z.string(), z.number()]).transform(String),
  outAmount: z.union([z.string(), z.number()]).transform(String),
  priceImpactPct: z.union([z.string(), z.number()]).optional().default("0").transform(String),
  slippageBps: z.coerce.number().int().nonnegative().optional().default(50),
  requestId: z.string().min(1),
  outUsdValue: z.union([z.string(), z.number()]).optional().transform((val) =>
    val === undefined ? undefined : String(val),
  ),
  transaction: z.string().nullable().optional(),
  router: z.string().optional(),
  errorMessage: z.string().optional(),
});

const jupiterExecuteResponseSchema = z.object({
  status: z.string(),
  signature: z.string().optional(),
  error: z.string().optional(),
});

export class HttpJupiterSwapGateway implements JupiterSwapGateway {
  readonly #config: JupiterConfig;

  constructor(config: JupiterConfig) {
    this.#config = config;
  }

  #buildHeaders(includeContentType: boolean): Headers {
    const headers = new Headers({ Accept: "application/json" });

    if (includeContentType) {
      headers.set("Content-Type", "application/json");
    }

    if (this.#config.apiKey.length > 0) {
      headers.set("x-api-key", this.#config.apiKey);
    }

    return headers;
  }

  async fetchOrder(request: JupiterOrderRequest): Promise<Result<JupiterOrderQuote, AppError>> {
    const url = new URL("/swap/v2/order", this.#config.baseUrl);

    url.searchParams.set("inputMint", request.inputMint);
    url.searchParams.set("outputMint", request.outputMint);
    url.searchParams.set("amount", request.amountBaseUnits);

    if (request.slippageBps !== undefined) {
      url.searchParams.set("slippageBps", String(request.slippageBps));
    }

    if (request.takerPublicKey !== undefined) {
      url.searchParams.set("taker", request.takerPublicKey);
    }

    if (this.#config.referralAccount.length > 0 && this.#config.referralFeeBps > 0) {
      url.searchParams.set("referralAccount", this.#config.referralAccount);
      url.searchParams.set("referralFee", String(this.#config.referralFeeBps));
    }

    try {
      const response = await fetch(url.toString(), {
        method: "GET",
        headers: this.#buildHeaders(false),
        signal: AbortSignal.timeout(JUPITER_TIMEOUT_MS),
      });

      const rawText = await response.text();

      if (!response.ok) {
        return err(
          response.status >= 500
            ? AppError.upstream("Jupiter Swap API is temporarily unavailable.")
            : AppError.validation("Jupiter Swap API rejected the swap quote parameters."),
        );
      }

      const parsed = jupiterOrderResponseSchema.safeParse(JSON.parse(rawText));

      if (!parsed.success) {
        return err(AppError.upstream("Unexpected response from Jupiter Swap API."));
      }

      if (parsed.data.errorMessage !== undefined && parsed.data.errorMessage.length > 0) {
        return err(AppError.validation(parsed.data.errorMessage));
      }

      return ok({
        inputMint: parsed.data.inputMint,
        outputMint: parsed.data.outputMint,
        inAmount: parsed.data.inAmount,
        outAmount: parsed.data.outAmount,
        priceImpactPct: parsed.data.priceImpactPct,
        slippageBps: parsed.data.slippageBps,
        requestId: parsed.data.requestId,
        outUsdValue: parsed.data.outUsdValue,
        transaction: parsed.data.transaction ?? undefined,
        router: parsed.data.router,
      });
    } catch {
      return err(AppError.upstream("Jupiter Swap API request timed out or failed."));
    }
  }

  async executeSignedOrder(
    request: JupiterExecuteRequest,
  ): Promise<Result<JupiterExecuteOutcome, AppError>> {
    const url = new URL("/swap/v2/execute", this.#config.baseUrl);

    try {
      const response = await fetch(url.toString(), {
        method: "POST",
        headers: this.#buildHeaders(true),
        body: JSON.stringify({
          signedTransaction: request.signedTransaction,
          requestId: request.requestId,
        }),
        signal: AbortSignal.timeout(JUPITER_TIMEOUT_MS),
      });

      const rawText = await response.text();

      if (!response.ok) {
        return err(
          response.status >= 500
            ? AppError.upstream("Jupiter Swap execution service unavailable.")
            : AppError.validation("Jupiter Swap API rejected the signed transaction."),
        );
      }

      const parsed = jupiterExecuteResponseSchema.safeParse(JSON.parse(rawText));

      if (!parsed.success) {
        return err(AppError.upstream("Unexpected execute reply from Jupiter Swap API."));
      }

      if (parsed.data.error !== undefined && parsed.data.error.length > 0) {
        return err(AppError.validation(parsed.data.error));
      }

      if (parsed.data.signature === undefined || parsed.data.signature.length === 0) {
        return err(
          AppError.upstream("Jupiter Swap API did not return a transaction signature."),
        );
      }

      return ok({
        signature: parsed.data.signature,
        status: parsed.data.status,
      });
    } catch {
      return err(AppError.upstream("Jupiter Swap execution timed out or failed."));
    }
  }
}
