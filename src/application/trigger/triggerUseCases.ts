import { z } from "zod";

import type { Clock } from "@/domain/shared/ports.ts";
import type { WalletEventPublisher } from "@/domain/swap/ports.ts";
import type {
  JupiterTriggerV2Gateway,
  TriggerAuthChallenge,
  TriggerCancelConfirmed,
  TriggerDcaOrderCreated,
  TriggerDcaOrderItem,
  TriggerPriceOrderCreated,
  TriggerPriceOrderItem,
  TriggerSessionRecord,
  TriggerSessionStore,
} from "@/domain/trigger/ports.ts";
import { decodeSolanaPublicKey } from "@/security/base58.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

export const TRIGGER_AUTH_REQUIRED_PREFIX = "TRIGGER_AUTH_REQUIRED:";

const SAFE_ORDER_ID_PATTERN = /^[\w-]{6,96}$/u;

const BASE64_TX_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/u;

const BASE58_SIG_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{64,128}$/u;

const pendingPriceDraftSchema = z.object({
  family: z.literal("price"),
  orderType: z.enum(["single", "oco", "otoco"]),
  userPubkey: z.string(),
  inputMint: z.string(),
  inputAmount: z.string(),
  outputMint: z.string(),
  triggerMint: z.string(),
  triggerCondition: z.enum(["above", "below"]).optional(),
  triggerPriceUsd: z.number().optional(),
  trailingBps: z.number().optional(),
  slippageBps: z.number().optional(),
  tpPriceUsd: z.number().optional(),
  slPriceUsd: z.number().optional(),
  tpSlippageBps: z.number().optional(),
  slSlippageBps: z.number().optional(),
  expiresAt: z.number(),
});

const pendingDcaDraftSchema = z.object({
  family: z.literal("dca"),
  userPubkey: z.string(),
  inputMint: z.string(),
  outputMint: z.string(),
  inputAmount: z.string(),
  orderCount: z.number().int().min(2),
  intervalSeconds: z.number().int().min(60),
  orderType: z.enum(["time_based", "price_conditional"]),
  minPriceUsd: z.number().optional(),
  maxPriceUsd: z.number().optional(),
  triggerMint: z.string().optional(),
});

export interface TriggerSessionStatusView {
  readonly connected: boolean;
  readonly vaultPubkey: string | null;
}

export interface PreparedLimitOrderView {
  readonly depositRequestId: string;
  readonly transactionBase64: string;
  readonly receiverAddress: string;
  readonly expiresAtMs: number;
}

export interface PreparedDcaOrderView {
  readonly depositRequestId: string;
  readonly transactionBase64: string;
  readonly receiverAddress: string;
}

export interface PreparedTriggerCancelView {
  readonly orderId: string;
  readonly cancelRequestId: string;
  readonly transactionBase64: string;
  readonly roundsRemaining?: number | undefined;
  readonly refundAmount?: string | undefined;
}

export interface TriggerOrderServiceDependencies {
  readonly gateway: JupiterTriggerV2Gateway;
  readonly sessionStore: TriggerSessionStore;
  readonly clock: Clock;
  readonly eventPublisher?: WalletEventPublisher | undefined;
}

export function isTriggerAuthRequiredError(error: AppError): boolean {
  return error.httpStatus === 401 && error.message.startsWith(TRIGGER_AUTH_REQUIRED_PREFIX);
}

export class TriggerOrderApplicationService {
  readonly #gateway: JupiterTriggerV2Gateway;
  readonly #sessionStore: TriggerSessionStore;
  readonly #clock: Clock;
  readonly #eventPublisher: WalletEventPublisher | undefined;

  constructor(deps: TriggerOrderServiceDependencies) {
    this.#gateway = deps.gateway;
    this.#sessionStore = deps.sessionStore;
    this.#clock = deps.clock;
    this.#eventPublisher = deps.eventPublisher;
  }

  async getSessionStatus(walletId: string): Promise<TriggerSessionStatusView> {
    const existing = await this.#sessionStore.readSession(walletId);

    if (!existing.present) {
      return { connected: false, vaultPubkey: null };
    }

    const session = existing.value;

    if (session.expiresAtMs - this.#clock.nowMs() <= 60_000) {
      const refreshed = await this.#refreshAndSave(walletId, session);

      if (!refreshed.ok) {
        return { connected: false, vaultPubkey: null };
      }

      return { connected: true, vaultPubkey: refreshed.value.vaultPubkey };
    }

    return { connected: true, vaultPubkey: session.vaultPubkey };
  }

  async requestAuthChallenge(publicKey: string): Promise<Result<TriggerAuthChallenge, AppError>> {
    const cleanPubkey = publicKey.trim();

    if (!decodeSolanaPublicKey(cleanPubkey).ok) {
      return err(AppError.validation("Invalid Solana wallet public key."));
    }

    return await this.#gateway.requestChallenge(cleanPubkey);
  }

  async verifyAuthChallenge(input: {
    readonly walletId: string;
    readonly publicKey: string;
    readonly signature: string;
  }): Promise<Result<TriggerSessionStatusView, AppError>> {
    const cleanPubkey = input.publicKey.trim();
    const cleanSig = input.signature.trim();

    if (!decodeSolanaPublicKey(cleanPubkey).ok) {
      return err(AppError.validation("Invalid Solana wallet public key."));
    }

    if (!BASE58_SIG_PATTERN.test(cleanSig)) {
      return err(AppError.validation("Invalid Base58 wallet signature."));
    }

    const verified = await this.#gateway.verifyChallenge({
      walletPubkey: cleanPubkey,
      signature: cleanSig,
    });

    if (!verified.ok) {
      return verified;
    }

    let vaultRes = await this.#gateway.getVault(verified.value.accessToken);

    if (!vaultRes.ok && vaultRes.error.httpStatus === 404) {
      vaultRes = await this.#gateway.registerVault(verified.value.accessToken);
    }

    if (!vaultRes.ok) {
      return vaultRes;
    }

    const parsedExpiry = Date.parse(verified.value.expiresAt);

    const expiresAtMs = Number.isFinite(parsedExpiry)
      ? parsedExpiry
      : this.#clock.nowMs() + 14 * 60_000;

    await this.#sessionStore.writeSession(input.walletId, {
      accessToken: verified.value.accessToken,
      refreshToken: verified.value.refreshToken,
      expiresAtMs,
      vaultPubkey: vaultRes.value.vaultPubkey,
      publicKey: cleanPubkey,
    });

    return ok({
      connected: true,
      vaultPubkey: vaultRes.value.vaultPubkey,
    });
  }

  async prepareCreateLimitOrder(input: {
    readonly walletId: string;
    readonly publicKey: string;
    readonly orderKind: "single" | "oco" | "otoco";
    readonly inputMint: string;
    readonly outputMint: string;
    readonly inputAmountBaseUnits: string;
    readonly triggerMint: string;
    readonly triggerCondition?: "above" | "below" | undefined;
    readonly triggerPriceUsd?: number | undefined;
    readonly trailingBps?: number | undefined;
    readonly tpPriceUsd?: number | undefined;
    readonly slPriceUsd?: number | undefined;
    readonly slippageBps?: number | undefined;
    readonly expiresInDays?: number | undefined;
  }): Promise<Result<PreparedLimitOrderView, AppError>> {
    const cleanInputMint = input.inputMint.trim();
    const cleanOutputMint = input.outputMint.trim();
    const cleanTriggerMint = input.triggerMint.trim();

    if (
      !decodeSolanaPublicKey(cleanInputMint).ok ||
      !decodeSolanaPublicKey(cleanOutputMint).ok ||
      !decodeSolanaPublicKey(cleanTriggerMint).ok
    ) {
      return err(AppError.validation("Invalid Solana token mint address."));
    }

    if (cleanInputMint === cleanOutputMint) {
      return err(AppError.validation("Input and output mints must be different."));
    }

    if (!/^[1-9]\d{0,29}$/u.test(input.inputAmountBaseUnits.trim())) {
      return err(AppError.validation("inputAmountBaseUnits must be a positive base-unit integer."));
    }

    if (input.orderKind === "single" && input.triggerPriceUsd === undefined && input.trailingBps === undefined) {
      return err(AppError.validation("Single limit orders require triggerPriceUsd or trailingBps."));
    }

    if (input.orderKind === "oco" && (input.tpPriceUsd === undefined || input.slPriceUsd === undefined)) {
      return err(AppError.validation("OCO orders require both tpPriceUsd and slPriceUsd."));
    }

    if (
      input.orderKind === "otoco" &&
      (input.triggerPriceUsd === undefined ||
        input.tpPriceUsd === undefined ||
        input.slPriceUsd === undefined)
    ) {
      return err(AppError.validation("OTOCO orders require triggerPriceUsd, tpPriceUsd, and slPriceUsd."));
    }

    if (
      input.tpPriceUsd !== undefined &&
      input.slPriceUsd !== undefined &&
      input.tpPriceUsd <= input.slPriceUsd
    ) {
      return err(AppError.validation("Take-profit price must be above stop-loss price."));
    }

    const boundedDays = Math.max(1, Math.min(365, Math.trunc(input.expiresInDays ?? 7)));
    const expiresAtMs = this.#clock.nowMs() + boundedDays * 86_400_000;

    const craftedRes = await this.#withAuthenticatedAccessToken(
      input.walletId,
      input.publicKey,
      (accessToken) =>
        this.#gateway.craftDeposit({
          accessToken,
          inputMint: cleanInputMint,
          outputMint: cleanOutputMint,
          userAddress: input.publicKey,
          amount: input.inputAmountBaseUnits.trim(),
          orderType: "price",
          orderSubType: input.orderKind,
        }),
    );

    if (!craftedRes.ok) {
      return craftedRes;
    }

    const crafted = craftedRes.value;

    const isTrailingSingle =
      input.orderKind === "single" && input.trailingBps !== undefined;

    const draftJson = JSON.stringify({
      family: "price",
      orderType: input.orderKind,
      userPubkey: input.publicKey,
      inputMint: cleanInputMint,
      inputAmount: input.inputAmountBaseUnits.trim(),
      outputMint: cleanOutputMint,
      triggerMint: cleanTriggerMint,
      triggerCondition:
        input.orderKind === "single" || input.orderKind === "otoco"
          ? (input.triggerCondition ?? "below")
          : undefined,
      triggerPriceUsd:
        (input.orderKind === "single" && !isTrailingSingle) || input.orderKind === "otoco"
          ? input.triggerPriceUsd
          : undefined,
      trailingBps: isTrailingSingle ? input.trailingBps : undefined,
      slippageBps:
        input.orderKind === "single" || input.orderKind === "otoco"
          ? (input.slippageBps ?? 100)
          : undefined,
      tpPriceUsd:
        input.orderKind === "oco" || input.orderKind === "otoco" ? input.tpPriceUsd : undefined,
      slPriceUsd:
        input.orderKind === "oco" || input.orderKind === "otoco" ? input.slPriceUsd : undefined,
      tpSlippageBps:
        input.orderKind === "oco" || input.orderKind === "otoco"
          ? (input.slippageBps ?? 100)
          : undefined,
      slSlippageBps:
        input.orderKind === "oco" || input.orderKind === "otoco"
          ? (input.slippageBps ?? 100)
          : undefined,
      expiresAt: expiresAtMs,
    });

    await this.#sessionStore.savePendingOrderDraft({
      walletId: input.walletId,
      requestId: crafted.requestId,
      draftJson,
      ttlSeconds: 600,
    });

    return ok({
      depositRequestId: crafted.requestId,
      transactionBase64: crafted.transaction,
      receiverAddress: crafted.receiverAddress,
      expiresAtMs,
    });
  }

  async confirmCreateLimitOrder(input: {
    readonly walletId: string;
    readonly publicKey: string;
    readonly depositRequestId: string;
    readonly depositSignedTx: string;
  }): Promise<Result<TriggerPriceOrderCreated, AppError>> {
    const cleanRequestId = input.depositRequestId.trim();
    const cleanSignedTx = input.depositSignedTx.trim();

    if (!SAFE_ORDER_ID_PATTERN.test(cleanRequestId)) {
      return err(AppError.validation("Invalid depositRequestId."));
    }

    if (cleanSignedTx.length < 32 || !BASE64_TX_PATTERN.test(cleanSignedTx)) {
      return err(AppError.validation("depositSignedTx must be valid base64."));
    }

    const draftOpt = await this.#sessionStore.consumePendingOrderDraft(input.walletId, cleanRequestId);

    if (!draftOpt.present) {
      return err(AppError.notFound("Pending Trigger limit order draft expired or not found."));
    }

    let parsedDraft: z.infer<typeof pendingPriceDraftSchema>;

    try {
      const validated = pendingPriceDraftSchema.safeParse(JSON.parse(draftOpt.value));

      if (!validated.success || validated.data.userPubkey !== input.publicKey) {
        return err(AppError.forbidden("Pending limit order draft does not belong to this wallet."));
      }

      parsedDraft = validated.data;
    } catch {
      return err(AppError.validation("Corrupted limit order draft payload."));
    }

    const created = await this.#withAuthenticatedAccessToken(
      input.walletId,
      input.publicKey,
      (accessToken) =>
        this.#gateway.createPriceOrder({
          accessToken,
          orderType: parsedDraft.orderType,
          depositRequestId: cleanRequestId,
          depositSignedTx: cleanSignedTx,
          userPubkey: parsedDraft.userPubkey,
          inputMint: parsedDraft.inputMint,
          inputAmount: parsedDraft.inputAmount,
          outputMint: parsedDraft.outputMint,
          triggerMint: parsedDraft.triggerMint,
          triggerCondition: parsedDraft.triggerCondition,
          triggerPriceUsd: parsedDraft.triggerPriceUsd,
          trailingBps: parsedDraft.trailingBps,
          slippageBps: parsedDraft.slippageBps,
          tpPriceUsd: parsedDraft.tpPriceUsd,
          slPriceUsd: parsedDraft.slPriceUsd,
          tpSlippageBps: parsedDraft.tpSlippageBps,
          slSlippageBps: parsedDraft.slSlippageBps,
          expiresAt: parsedDraft.expiresAt,
        }),
    );

    if (!created.ok) {
      if (created.error.httpStatus >= 500 || created.error.httpStatus === 429) {
        await this.#sessionStore.savePendingOrderDraft({
          walletId: input.walletId,
          requestId: cleanRequestId,
          draftJson: draftOpt.value,
          ttlSeconds: 300,
        });
      }

      return created;
    }

    this.#eventPublisher?.publishPortfolioInvalidation(
      input.walletId,
      created.value.txSignature,
      "trigger.limit_order.created",
    );

    return created;
  }

  async listLimitOrders(input: {
    readonly walletId: string;
    readonly publicKey: string;
    readonly state?: "active" | "past" | undefined;
    readonly mint?: string | undefined;
    readonly limit?: number | undefined;
  }): Promise<Result<readonly TriggerPriceOrderItem[], AppError>> {
    return await this.#withAuthenticatedAccessToken(
      input.walletId,
      input.publicKey,
      (accessToken) =>
        this.#gateway.listPriceOrders({
          accessToken,
          state: input.state,
          mint: input.mint,
          limit: input.limit,
        }),
    );
  }

  async prepareCancelLimitOrder(input: {
    readonly walletId: string;
    readonly publicKey: string;
    readonly orderId: string;
  }): Promise<Result<PreparedTriggerCancelView, AppError>> {
    const cleanOrderId = input.orderId.trim();

    if (!SAFE_ORDER_ID_PATTERN.test(cleanOrderId)) {
      return err(AppError.validation("Invalid limit orderId."));
    }

    const res = await this.#withAuthenticatedAccessToken(
      input.walletId,
      input.publicKey,
      (accessToken) => this.#gateway.cancelPriceOrder({ accessToken, orderId: cleanOrderId }),
    );

    if (!res.ok) {
      return res;
    }

    return ok({
      orderId: res.value.id,
      cancelRequestId: res.value.requestId,
      transactionBase64: res.value.transaction,
    });
  }

  async confirmCancelLimitOrder(input: {
    readonly walletId: string;
    readonly publicKey: string;
    readonly orderId: string;
    readonly cancelRequestId: string;
    readonly signedTransaction: string;
  }): Promise<Result<TriggerCancelConfirmed, AppError>> {
    const cleanOrderId = input.orderId.trim();
    const cleanReqId = input.cancelRequestId.trim();
    const cleanSigned = input.signedTransaction.trim();

    if (!SAFE_ORDER_ID_PATTERN.test(cleanOrderId) || !SAFE_ORDER_ID_PATTERN.test(cleanReqId)) {
      return err(AppError.validation("Invalid limit order cancellation parameters."));
    }

    if (cleanSigned.length < 32 || !BASE64_TX_PATTERN.test(cleanSigned)) {
      return err(AppError.validation("signedTransaction must be valid base64."));
    }

    const res = await this.#withAuthenticatedAccessToken(
      input.walletId,
      input.publicKey,
      (accessToken) =>
        this.#gateway.confirmCancelPriceOrder({
          accessToken,
          orderId: cleanOrderId,
          cancelRequestId: cleanReqId,
          signedTransaction: cleanSigned,
        }),
    );

    if (!res.ok) {
      return res;
    }

    this.#eventPublisher?.publishPortfolioInvalidation(
      input.walletId,
      res.value.txSignature,
      "trigger.limit_order.cancelled",
    );

    return res;
  }

  async prepareCreateDcaOrder(input: {
    readonly walletId: string;
    readonly publicKey: string;
    readonly inputMint: string;
    readonly outputMint: string;
    readonly inputAmountBaseUnits: string;
    readonly orderCount: number;
    readonly intervalSeconds: number;
    readonly dcaMode?: "time_based" | "price_conditional" | undefined;
    readonly minPriceUsd?: number | undefined;
    readonly maxPriceUsd?: number | undefined;
    readonly triggerMint?: string | undefined;
  }): Promise<Result<PreparedDcaOrderView, AppError>> {
    const cleanInputMint = input.inputMint.trim();
    const cleanOutputMint = input.outputMint.trim();

    if (!decodeSolanaPublicKey(cleanInputMint).ok || !decodeSolanaPublicKey(cleanOutputMint).ok) {
      return err(AppError.validation("Invalid Solana token mint address."));
    }

    if (cleanInputMint === cleanOutputMint) {
      return err(AppError.validation("Input and output mints must be different."));
    }

    if (!/^[1-9]\d{0,29}$/u.test(input.inputAmountBaseUnits.trim())) {
      return err(AppError.validation("inputAmountBaseUnits must be a positive base-unit integer."));
    }

    const orderCount = Math.trunc(input.orderCount);
    const intervalSeconds = Math.trunc(input.intervalSeconds);

    if (orderCount < 2 || orderCount > 10_000) {
      return err(AppError.validation("orderCount must be an integer >= 2."));
    }

    if (intervalSeconds < 60 || intervalSeconds > 31_536_000) {
      return err(AppError.validation("intervalSeconds must be between 60 and 31,536,000."));
    }

    const dcaMode = input.dcaMode ?? "time_based";
    const resolvedTriggerMint = input.triggerMint?.trim() || cleanOutputMint;

    if (dcaMode === "price_conditional") {
      if (!decodeSolanaPublicKey(resolvedTriggerMint).ok) {
        return err(AppError.validation("Invalid triggerMint for price-conditional DCA."));
      }

      if (input.minPriceUsd === undefined && input.maxPriceUsd === undefined) {
        return err(
          AppError.validation("price_conditional DCA requires minPriceUsd or maxPriceUsd."),
        );
      }
    }

    const craftedRes = await this.#withAuthenticatedAccessToken(
      input.walletId,
      input.publicKey,
      (accessToken) =>
        this.#gateway.craftDeposit({
          accessToken,
          inputMint: cleanInputMint,
          outputMint: cleanOutputMint,
          userAddress: input.publicKey,
          amount: input.inputAmountBaseUnits.trim(),
          orderType: "dca",
        }),
    );

    if (!craftedRes.ok) {
      return craftedRes;
    }

    const crafted = craftedRes.value;

    const draftJson = JSON.stringify({
      family: "dca",
      userPubkey: input.publicKey,
      inputMint: cleanInputMint,
      outputMint: cleanOutputMint,
      inputAmount: input.inputAmountBaseUnits.trim(),
      orderCount,
      intervalSeconds,
      orderType: dcaMode,
      minPriceUsd: input.minPriceUsd,
      maxPriceUsd: input.maxPriceUsd,
      triggerMint: dcaMode === "price_conditional" ? resolvedTriggerMint : undefined,
    });

    await this.#sessionStore.savePendingOrderDraft({
      walletId: input.walletId,
      requestId: crafted.requestId,
      draftJson,
      ttlSeconds: 600,
    });

    return ok({
      depositRequestId: crafted.requestId,
      transactionBase64: crafted.transaction,
      receiverAddress: crafted.receiverAddress,
    });
  }

  async confirmCreateDcaOrder(input: {
    readonly walletId: string;
    readonly publicKey: string;
    readonly depositRequestId: string;
    readonly depositSignedTx: string;
  }): Promise<Result<TriggerDcaOrderCreated, AppError>> {
    const cleanRequestId = input.depositRequestId.trim();
    const cleanSignedTx = input.depositSignedTx.trim();

    if (!SAFE_ORDER_ID_PATTERN.test(cleanRequestId)) {
      return err(AppError.validation("Invalid depositRequestId."));
    }

    if (cleanSignedTx.length < 32 || !BASE64_TX_PATTERN.test(cleanSignedTx)) {
      return err(AppError.validation("depositSignedTx must be valid base64."));
    }

    const draftOpt = await this.#sessionStore.consumePendingOrderDraft(input.walletId, cleanRequestId);

    if (!draftOpt.present) {
      return err(AppError.notFound("Pending DCA order draft expired or not found."));
    }

    let parsedDraft: z.infer<typeof pendingDcaDraftSchema>;

    try {
      const validated = pendingDcaDraftSchema.safeParse(JSON.parse(draftOpt.value));

      if (!validated.success || validated.data.userPubkey !== input.publicKey) {
        return err(AppError.forbidden("Pending DCA order draft does not belong to this wallet."));
      }

      parsedDraft = validated.data;
    } catch {
      return err(AppError.validation("Corrupted DCA order draft payload."));
    }

    const created = await this.#withAuthenticatedAccessToken(
      input.walletId,
      input.publicKey,
      (accessToken) =>
        this.#gateway.createDcaOrder({
          accessToken,
          depositRequestId: cleanRequestId,
          depositSignedTx: cleanSignedTx,
          userPubkey: parsedDraft.userPubkey,
          inputMint: parsedDraft.inputMint,
          outputMint: parsedDraft.outputMint,
          inputAmount: parsedDraft.inputAmount,
          orderCount: parsedDraft.orderCount,
          intervalSeconds: parsedDraft.intervalSeconds,
          orderType: parsedDraft.orderType,
          minPriceUsd: parsedDraft.minPriceUsd,
          maxPriceUsd: parsedDraft.maxPriceUsd,
          triggerMint: parsedDraft.triggerMint,
        }),
    );

    if (!created.ok) {
      if (created.error.httpStatus >= 500 || created.error.httpStatus === 429) {
        await this.#sessionStore.savePendingOrderDraft({
          walletId: input.walletId,
          requestId: cleanRequestId,
          draftJson: draftOpt.value,
          ttlSeconds: 300,
        });
      }

      return created;
    }

    this.#eventPublisher?.publishPortfolioInvalidation(
      input.walletId,
      created.value.txSignature,
      "trigger.dca_order.created",
    );

    return created;
  }

  async listDcaOrders(input: {
    readonly walletId: string;
    readonly publicKey: string;
    readonly state?: "active" | "past" | undefined;
    readonly mint?: string | undefined;
    readonly limit?: number | undefined;
  }): Promise<Result<readonly TriggerDcaOrderItem[], AppError>> {
    return await this.#withAuthenticatedAccessToken(
      input.walletId,
      input.publicKey,
      (accessToken) =>
        this.#gateway.listDcaOrders({
          accessToken,
          state: input.state,
          mint: input.mint,
          limit: input.limit,
        }),
    );
  }

  async prepareCancelDcaOrder(input: {
    readonly walletId: string;
    readonly publicKey: string;
    readonly orderId: string;
  }): Promise<Result<PreparedTriggerCancelView, AppError>> {
    const cleanOrderId = input.orderId.trim();

    if (!SAFE_ORDER_ID_PATTERN.test(cleanOrderId)) {
      return err(AppError.validation("Invalid DCA orderId."));
    }

    const res = await this.#withAuthenticatedAccessToken(
      input.walletId,
      input.publicKey,
      (accessToken) => this.#gateway.cancelDcaOrder({ accessToken, orderId: cleanOrderId }),
    );

    if (!res.ok) {
      return res;
    }

    return ok({
      orderId: res.value.id,
      cancelRequestId: res.value.requestId,
      transactionBase64: res.value.transaction,
      roundsRemaining: res.value.roundsRemaining,
      refundAmount: res.value.refundAmount,
    });
  }

  async confirmCancelDcaOrder(input: {
    readonly walletId: string;
    readonly publicKey: string;
    readonly orderId: string;
    readonly cancelRequestId: string;
    readonly signedTransaction: string;
  }): Promise<Result<TriggerCancelConfirmed, AppError>> {
    const cleanOrderId = input.orderId.trim();
    const cleanReqId = input.cancelRequestId.trim();
    const cleanSigned = input.signedTransaction.trim();

    if (!SAFE_ORDER_ID_PATTERN.test(cleanOrderId) || !SAFE_ORDER_ID_PATTERN.test(cleanReqId)) {
      return err(AppError.validation("Invalid DCA cancellation parameters."));
    }

    if (cleanSigned.length < 32 || !BASE64_TX_PATTERN.test(cleanSigned)) {
      return err(AppError.validation("signedTransaction must be valid base64."));
    }

    const res = await this.#withAuthenticatedAccessToken(
      input.walletId,
      input.publicKey,
      (accessToken) =>
        this.#gateway.confirmCancelDcaOrder({
          accessToken,
          orderId: cleanOrderId,
          cancelRequestId: cleanReqId,
          signedTransaction: cleanSigned,
        }),
    );

    if (!res.ok) {
      return res;
    }

    this.#eventPublisher?.publishPortfolioInvalidation(
      input.walletId,
      res.value.txSignature,
      "trigger.dca_order.cancelled",
    );

    return res;
  }

  async #refreshAndSave(
    walletId: string,
    session: TriggerSessionRecord,
  ): Promise<Result<TriggerSessionRecord, AppError>> {
    const refreshed = await this.#gateway.refreshTokens(session.refreshToken);

    if (!refreshed.ok) {
      await this.#sessionStore.clearSession(walletId);

      return err(
        AppError.unauthorized(
          `${TRIGGER_AUTH_REQUIRED_PREFIX} Jupiter Trigger session expired. Please re-authorize.`,
        ),
      );
    }

    const parsedExpiry = Date.parse(refreshed.value.expiresAt);

    const nextRecord: TriggerSessionRecord = {
      accessToken: refreshed.value.accessToken,
      refreshToken: refreshed.value.refreshToken,
      expiresAtMs: Number.isFinite(parsedExpiry) ? parsedExpiry : this.#clock.nowMs() + 14 * 60_000,
      vaultPubkey: session.vaultPubkey,
      publicKey: session.publicKey,
    };

    await this.#sessionStore.writeSession(walletId, nextRecord);

    return ok(nextRecord);
  }

  async #withAuthenticatedAccessToken<T>(
    walletId: string,
    publicKey: string,
    action: (accessToken: string) => Promise<Result<T, AppError>>,
  ): Promise<Result<T, AppError>> {
    const sessionOpt = await this.#sessionStore.readSession(walletId);

    if (!sessionOpt.present || sessionOpt.value.publicKey !== publicKey) {
      return err(
        AppError.unauthorized(
          `${TRIGGER_AUTH_REQUIRED_PREFIX} One-time Jupiter Trigger authorization is required.`,
        ),
      );
    }

    let currentSession = sessionOpt.value;

    if (currentSession.expiresAtMs - this.#clock.nowMs() <= 60_000) {
      const refreshed = await this.#refreshAndSave(walletId, currentSession);

      if (!refreshed.ok) {
        return refreshed;
      }

      currentSession = refreshed.value;
    }

    const firstAttempt = await action(currentSession.accessToken);

    if (firstAttempt.ok || firstAttempt.error.httpStatus !== 401) {
      return firstAttempt;
    }

    const retriedRefresh = await this.#refreshAndSave(walletId, currentSession);

    if (!retriedRefresh.ok) {
      return retriedRefresh;
    }

    return await action(retriedRefresh.value.accessToken);
  }
}
