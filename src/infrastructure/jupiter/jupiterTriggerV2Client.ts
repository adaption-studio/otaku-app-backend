import { z } from "zod";

import type { JupiterConfig } from "@/config/environment.ts";
import type {
  JupiterTriggerV2Gateway,
  TriggerAuthChallenge,
  TriggerAuthTokens,
  TriggerCancelConfirmed,
  TriggerCancelOrderPrepared,
  TriggerCraftDepositInput,
  TriggerCraftedDeposit,
  TriggerCreateDcaOrderInput,
  TriggerCreatePriceOrderInput,
  TriggerDcaOrderCreated,
  TriggerDcaOrderItem,
  TriggerPriceOrderCreated,
  TriggerPriceOrderItem,
  TriggerVaultInfo,
} from "@/domain/trigger/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const TRIGGER_TIMEOUT_MS = 12_000;

const upstreamErrorSchema = z.object({
  error: z.string().min(1).max(240),
});

const challengeReplySchema = z.object({
  type: z.literal("message"),
  challenge: z.string().min(10),
});

const tokensReplySchema = z.object({
  authMode: z.literal("access_refresh"),
  accessToken: z.string().min(10),
  refreshToken: z.string().min(10),
  expiresAt: z.string().min(10),
  tokenType: z.literal("Bearer"),
});

const vaultReplySchema = z.object({
  userPubkey: z.string().min(32).max(44),
  vaultPubkey: z.string().min(32).max(44),
  privyVaultId: z.string().min(1),
});

const craftDepositReplySchema = z.object({
  transaction: z.string().min(32),
  requestId: z.string().min(1),
  receiverAddress: z.string().min(32).max(44),
  mint: z.string().min(32).max(44),
  amount: z.string().regex(/^\d+$/u),
  tokenDecimals: z.number().int().min(0).max(18),
});

const createPriceOrderReplySchema = z.object({
  id: z.string().min(1),
  txSignature: z.string().min(32),
  depositConfirmed: z.boolean(),
});

const txSignatureReplySchema = z.object({
  id: z.string().min(1),
  txSignature: z.string().min(32),
});

const cancelOrderReplySchema = z.object({
  id: z.string().min(1),
  transaction: z.string().min(32),
  requestId: z.string().min(1),
  roundsRemaining: z.number().optional(),
  refundAmount: z.string().optional(),
});

const priceHistoryItemSchema = z.object({
  id: z.string(),
  orderType: z.enum(["single", "oco", "otoco"]),
  orderState: z.string(),
  inputMint: z.string(),
  initialInputAmount: z.string().optional().default("0"),
  remainingInputAmount: z.string().optional().default("0"),
  outputMint: z.string(),
  triggerMint: z.string().optional(),
  triggerCondition: z.enum(["above", "below"]).nullable().optional(),
  triggerPriceUsd: z.number().nullable().optional(),
  slippageBps: z.number().nullable().optional(),
  expiresAt: z.number().nullable().optional(),
  createdAt: z.number().nullable().optional(),
  fillPercent: z.number().nullable().optional(),
  trailingBps: z.number().nullable().optional(),
});

const priceHistoryReplySchema = z.object({
  orders: z.array(priceHistoryItemSchema),
});

const dcaHistoryItemSchema = z.object({
  id: z.string(),
  inputMint: z.string(),
  outputMint: z.string(),
  inputAmountInitial: z.string().optional().default("0"),
  inputAmountRemaining: z.string().optional().default("0"),
  amountPerRound: z.string().optional().default("0"),
  outputAmountTotal: z.string().optional().default("0"),
  orderType: z.enum(["time_based", "price_conditional"]).default("time_based"),
  minPriceUsd: z.number().nullable().optional(),
  maxPriceUsd: z.number().nullable().optional(),
  numberOfRounds: z.number().int().positive().optional().default(2),
  intervalSeconds: z.number().int().positive().optional().default(3_600),
  roundsFilled: z.number().int().nonnegative().optional().default(0),
  fillPercent: z.number().min(0).max(1).optional().default(0),
  nextFillAt: z.string().nullable().optional(),
  state: z.string(),
  displayState: z.string(),
});

const dcaHistoryReplySchema = z.object({
  orders: z.array(dcaHistoryItemSchema),
});

function extractUpstreamErrorMessage(rawText: string, fallback: string): string {
  try {
    const parsed = upstreamErrorSchema.safeParse(JSON.parse(rawText));

    if (parsed.success) {
      return parsed.data.error;
    }
  } catch {
    // Non-JSON upstream error body
  }

  return fallback;
}

export class HttpJupiterTriggerV2Gateway implements JupiterTriggerV2Gateway {
  readonly #config: JupiterConfig;
  readonly #logger: Logger;

  constructor(config: JupiterConfig, logger: Logger) {
    this.#config = config;
    this.#logger = logger;
  }

  #buildHeaders(accessToken?: string | undefined, hasBody = false): Headers {
    const headers = new Headers({ Accept: "application/json" });

    if (hasBody) {
      headers.set("Content-Type", "application/json");
    }

    if (this.#config.apiKey.length > 0) {
      headers.set("x-api-key", this.#config.apiKey);
    }

    if (accessToken !== undefined && accessToken.length > 0) {
      headers.set("Authorization", `Bearer ${accessToken}`);
    }

    return headers;
  }

  async #requestAndParse<T>(params: {
    readonly path: string;
    readonly method: "GET" | "POST";
    readonly accessToken?: string | undefined;
    readonly body?: string | undefined;
    readonly schema: z.ZodType<T>;
    readonly operation: string;
  }): Promise<Result<T, AppError>> {
    const url = new URL(params.path, this.#config.baseUrl);

    try {
      const response = await fetch(url.toString(), {
        method: params.method,
        headers: this.#buildHeaders(params.accessToken, params.body !== undefined),
        body: params.body,
        signal: AbortSignal.timeout(TRIGGER_TIMEOUT_MS),
      });

      const rawText = await response.text();

      if (response.status === 401) {
        return err(
          AppError.unauthorized(
            extractUpstreamErrorMessage(rawText, "Jupiter Trigger V2 session expired."),
          ),
        );
      }

      if (response.status === 403) {
        return err(
          AppError.forbidden(
            extractUpstreamErrorMessage(rawText, "Wallet mismatch or permission denied on Jupiter Trigger V2."),
          ),
        );
      }

      if (response.status === 404) {
        return err(
          AppError.notFound(
            extractUpstreamErrorMessage(rawText, "Jupiter Trigger order or vault was not found."),
          ),
        );
      }

      if (response.status === 429) {
        return err(
          AppError.rateLimited("Jupiter Trigger V2 rate limit reached. Please retry shortly."),
        );
      }

      if (!response.ok) {
        this.#logger.warn({
          event: `jupiter.trigger_${params.operation}_failed`,
          statusCode: response.status,
        });

        return err(
          response.status >= 500
            ? AppError.upstream("Jupiter Trigger V2 service is temporarily unavailable.")
            : AppError.validation(
                extractUpstreamErrorMessage(
                  rawText,
                  "Jupiter Trigger V2 rejected the order request.",
                ),
              ),
        );
      }

      const parsed = params.schema.safeParse(JSON.parse(rawText));

      if (!parsed.success) {
        return err(
          AppError.upstream(`Unexpected response schema from Jupiter Trigger V2 (${params.operation}).`),
        );
      }

      return ok(parsed.data);
    } catch (error) {
      this.#logger.warn({
        event: `jupiter.trigger_${params.operation}_error`,
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("Jupiter Trigger V2 request timed out or failed."));
    }
  }

  async requestChallenge(walletPubkey: string): Promise<Result<TriggerAuthChallenge, AppError>> {
    return await this.#requestAndParse({
      path: "/trigger/v2/auth/challenge",
      method: "POST",
      body: JSON.stringify({ walletPubkey, type: "message" }),
      schema: challengeReplySchema,
      operation: "challenge",
    });
  }

  async verifyChallenge(input: {
    readonly walletPubkey: string;
    readonly signature: string;
  }): Promise<Result<TriggerAuthTokens, AppError>> {
    return await this.#requestAndParse({
      path: "/trigger/v2/auth/verify",
      method: "POST",
      body: JSON.stringify({
        type: "message",
        walletPubkey: input.walletPubkey,
        signature: input.signature,
        authMode: "access_refresh",
      }),
      schema: tokensReplySchema,
      operation: "verify",
    });
  }

  async refreshTokens(refreshToken: string): Promise<Result<TriggerAuthTokens, AppError>> {
    return await this.#requestAndParse({
      path: "/trigger/v2/auth/refresh",
      method: "POST",
      body: JSON.stringify({ refreshToken }),
      schema: tokensReplySchema,
      operation: "refresh",
    });
  }

  async getVault(accessToken: string): Promise<Result<TriggerVaultInfo, AppError>> {
    return await this.#requestAndParse({
      path: "/trigger/v2/vault",
      method: "GET",
      accessToken,
      schema: vaultReplySchema,
      operation: "get_vault",
    });
  }

  async registerVault(accessToken: string): Promise<Result<TriggerVaultInfo, AppError>> {
    return await this.#requestAndParse({
      path: "/trigger/v2/vault/register",
      method: "GET",
      accessToken,
      schema: vaultReplySchema,
      operation: "register_vault",
    });
  }

  async craftDeposit(
    input: TriggerCraftDepositInput,
  ): Promise<Result<TriggerCraftedDeposit, AppError>> {
    return await this.#requestAndParse({
      path: "/trigger/v2/deposit/craft",
      method: "POST",
      accessToken: input.accessToken,
      body: JSON.stringify({
        inputMint: input.inputMint,
        outputMint: input.outputMint,
        userAddress: input.userAddress,
        amount: input.amount,
        orderType: input.orderType,
        orderSubType: input.orderType === "price" ? input.orderSubType : undefined,
      }),
      schema: craftDepositReplySchema,
      operation: "craft_deposit",
    });
  }

  async createPriceOrder(
    input: TriggerCreatePriceOrderInput,
  ): Promise<Result<TriggerPriceOrderCreated, AppError>> {
    return await this.#requestAndParse({
      path: "/trigger/v2/orders/price",
      method: "POST",
      accessToken: input.accessToken,
      body: JSON.stringify({
        orderType: input.orderType,
        depositRequestId: input.depositRequestId,
        depositSignedTx: input.depositSignedTx,
        userPubkey: input.userPubkey,
        inputMint: input.inputMint,
        inputAmount: input.inputAmount,
        outputMint: input.outputMint,
        triggerMint: input.triggerMint,
        triggerCondition: input.triggerCondition,
        triggerPriceUsd: input.triggerPriceUsd,
        trailingBps: input.trailingBps,
        slippageBps: input.slippageBps,
        tpPriceUsd: input.tpPriceUsd,
        slPriceUsd: input.slPriceUsd,
        tpSlippageBps: input.tpSlippageBps,
        slSlippageBps: input.slSlippageBps,
        expiresAt: input.expiresAt,
      }),
      schema: createPriceOrderReplySchema,
      operation: "create_price",
    });
  }

  async listPriceOrders(input: {
    readonly accessToken: string;
    readonly state?: "active" | "past" | undefined;
    readonly mint?: string | undefined;
    readonly limit?: number | undefined;
  }): Promise<Result<readonly TriggerPriceOrderItem[], AppError>> {
    const query = new URLSearchParams();

    if (input.state !== undefined) {
      query.set("state", input.state);
    }

    if (input.mint !== undefined && input.mint.trim().length > 0) {
      query.set("mint", input.mint.trim());
    }

    if (input.limit !== undefined) {
      query.set("limit", String(Math.max(1, Math.min(100, Math.trunc(input.limit)))));
    }

    const qs = query.toString();
    const path = qs.length > 0 ? `/trigger/v2/orders/history?${qs}` : "/trigger/v2/orders/history";

    const reply = await this.#requestAndParse({
      path,
      method: "GET",
      accessToken: input.accessToken,
      schema: priceHistoryReplySchema,
      operation: "list_price",
    });

    if (!reply.ok) {
      return reply;
    }

    const mapped: TriggerPriceOrderItem[] = [];

    for (const row of reply.value.orders) {
      mapped.push({
        id: row.id,
        orderType: row.orderType,
        orderState: row.orderState,
        inputMint: row.inputMint,
        initialInputAmount: row.initialInputAmount,
        remainingInputAmount: row.remainingInputAmount,
        outputMint: row.outputMint,
        triggerMint: row.triggerMint ?? row.inputMint,
        triggerCondition: row.triggerCondition ?? null,
        triggerPriceUsd: row.triggerPriceUsd ?? null,
        slippageBps: row.slippageBps ?? null,
        expiresAt: row.expiresAt ?? null,
        createdAt: row.createdAt ?? null,
        fillPercent: row.fillPercent ?? null,
        trailingBps: row.trailingBps ?? null,
      });
    }

    return ok(mapped);
  }

  async cancelPriceOrder(input: {
    readonly accessToken: string;
    readonly orderId: string;
  }): Promise<Result<TriggerCancelOrderPrepared, AppError>> {
    return await this.#requestAndParse({
      path: `/trigger/v2/orders/price/cancel/${encodeURIComponent(input.orderId.trim())}`,
      method: "POST",
      accessToken: input.accessToken,
      schema: cancelOrderReplySchema,
      operation: "cancel_price",
    });
  }

  async confirmCancelPriceOrder(input: {
    readonly accessToken: string;
    readonly orderId: string;
    readonly signedTransaction: string;
    readonly cancelRequestId: string;
  }): Promise<Result<TriggerCancelConfirmed, AppError>> {
    return await this.#requestAndParse({
      path: `/trigger/v2/orders/price/confirm-cancel/${encodeURIComponent(input.orderId.trim())}`,
      method: "POST",
      accessToken: input.accessToken,
      body: JSON.stringify({
        signedTransaction: input.signedTransaction,
        cancelRequestId: input.cancelRequestId,
      }),
      schema: txSignatureReplySchema,
      operation: "confirm_cancel_price",
    });
  }

  async createDcaOrder(
    input: TriggerCreateDcaOrderInput,
  ): Promise<Result<TriggerDcaOrderCreated, AppError>> {
    // Per trigger.yaml: /trigger/v2/orders/dca MUST NOT carry a trailing slash.
    return await this.#requestAndParse({
      path: "/trigger/v2/orders/dca",
      method: "POST",
      accessToken: input.accessToken,
      body: JSON.stringify({
        depositRequestId: input.depositRequestId,
        depositSignedTx: input.depositSignedTx,
        userPubkey: input.userPubkey,
        inputMint: input.inputMint,
        outputMint: input.outputMint,
        inputAmount: input.inputAmount,
        orderCount: input.orderCount,
        intervalSeconds: input.intervalSeconds,
        orderType: input.orderType,
        minPriceUsd: input.orderType === "price_conditional" ? input.minPriceUsd : undefined,
        maxPriceUsd: input.orderType === "price_conditional" ? input.maxPriceUsd : undefined,
        triggerMint: input.orderType === "price_conditional" ? input.triggerMint : undefined,
      }),
      schema: txSignatureReplySchema,
      operation: "create_dca",
    });
  }

  async listDcaOrders(input: {
    readonly accessToken: string;
    readonly state?: "active" | "past" | undefined;
    readonly mint?: string | undefined;
    readonly limit?: number | undefined;
  }): Promise<Result<readonly TriggerDcaOrderItem[], AppError>> {
    const query = new URLSearchParams();

    if (input.state !== undefined) {
      query.set("state", input.state);
    }

    if (input.mint !== undefined && input.mint.trim().length > 0) {
      query.set("mint", input.mint.trim());
    }

    if (input.limit !== undefined) {
      query.set("limit", String(Math.max(1, Math.min(100, Math.trunc(input.limit)))));
    }

    const qs = query.toString();

    const path =
      qs.length > 0 ? `/trigger/v2/orders/history/dca?${qs}` : "/trigger/v2/orders/history/dca";

    const reply = await this.#requestAndParse({
      path,
      method: "GET",
      accessToken: input.accessToken,
      schema: dcaHistoryReplySchema,
      operation: "list_dca",
    });

    if (!reply.ok) {
      return reply;
    }

    const mapped: TriggerDcaOrderItem[] = [];

    for (const row of reply.value.orders) {
      mapped.push({
        id: row.id,
        inputMint: row.inputMint,
        outputMint: row.outputMint,
        inputAmountInitial: row.inputAmountInitial,
        inputAmountRemaining: row.inputAmountRemaining,
        amountPerRound: row.amountPerRound,
        outputAmountTotal: row.outputAmountTotal,
        orderType: row.orderType,
        minPriceUsd: row.minPriceUsd ?? null,
        maxPriceUsd: row.maxPriceUsd ?? null,
        numberOfRounds: row.numberOfRounds,
        intervalSeconds: row.intervalSeconds,
        roundsFilled: row.roundsFilled,
        fillPercent: row.fillPercent,
        nextFillAt: row.nextFillAt ?? null,
        state: row.state,
        displayState: row.displayState,
      });
    }

    return ok(mapped);
  }

  async cancelDcaOrder(input: {
    readonly accessToken: string;
    readonly orderId: string;
  }): Promise<Result<TriggerCancelOrderPrepared, AppError>> {
    return await this.#requestAndParse({
      path: `/trigger/v2/orders/dca/cancel/${encodeURIComponent(input.orderId.trim())}`,
      method: "POST",
      accessToken: input.accessToken,
      schema: cancelOrderReplySchema,
      operation: "cancel_dca",
    });
  }

  async confirmCancelDcaOrder(input: {
    readonly accessToken: string;
    readonly orderId: string;
    readonly signedTransaction: string;
    readonly cancelRequestId: string;
  }): Promise<Result<TriggerCancelConfirmed, AppError>> {
    return await this.#requestAndParse({
      path: `/trigger/v2/orders/dca/confirm-cancel/${encodeURIComponent(input.orderId.trim())}`,
      method: "POST",
      accessToken: input.accessToken,
      body: JSON.stringify({
        signedTransaction: input.signedTransaction,
        cancelRequestId: input.cancelRequestId,
      }),
      schema: txSignatureReplySchema,
      operation: "confirm_cancel_dca",
    });
  }
}
