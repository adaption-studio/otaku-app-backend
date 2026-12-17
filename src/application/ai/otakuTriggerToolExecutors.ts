import {
  formatIntervalLabel,
  resolveMintAndMeta,
} from "@/application/ai/otakuExtendedToolExecutors.ts";
import {
  buildDcaOrdersListCard,
  buildLimitOrdersListCard,
} from "@/application/ai/triggerCardMappers.ts";
import {
  isTriggerAuthRequiredError,
  type TriggerOrderApplicationService,
} from "@/application/trigger/triggerUseCases.ts";
import type {
  SolanaTransferBuilder,
  TokenIntelligenceGateway,
} from "@/domain/ai/ports.ts";
import type {
  AssistantTxProposal,
  CardLoadingContract,
  DcaScheduleCardContract,
  LimitOrderCardContract,
  OtakuCardContract,
} from "@/domain/ai/schemas.ts";
import { parseDecimalToBaseUnits } from "@/infrastructure/solana/solanaTransferBuilder.ts";

const SOL_MINT = "So11111111111111111111111111111111111111112";

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

const JUP_MINT = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";

const BONK_MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

const DECIMAL_AMOUNT_PATTERN = /^\d+(?:\.\d+)?$/u;

export interface TriggerToolExecutorDeps {
  readonly walletId: string;
  readonly publicKey: string;
  readonly triggerService?: TriggerOrderApplicationService | undefined;
  readonly tokenIntelligence: TokenIntelligenceGateway;
  readonly transferBuilder?: SolanaTransferBuilder | undefined;
  readonly onCardLoading?: ((loading: CardLoadingContract) => void) | undefined;
  readonly onPreliminaryCard?: ((card: OtakuCardContract) => void) | undefined;
  readonly enforcePrepareQuota: () => Promise<string | undefined>;
  readonly emitProposal: (input: {
    readonly kind: AssistantTxProposal["kind"];
    readonly transactionBase64: string;
    readonly advisoryTitle: string;
    readonly submitMode?:
      | "rpc"
      | "jupiter_studio"
      | "jupiter_prediction"
      | "jupiter_trigger_create_price"
      | "jupiter_trigger_cancel_price"
      | "jupiter_trigger_create_dca"
      | "jupiter_trigger_cancel_dca"
      | undefined;
    readonly triggerMeta?: { readonly requestId: string; readonly orderId?: string | undefined } | undefined;
  }) => { readonly ok: true; readonly proposal: AssistantTxProposal } | { readonly ok: false; readonly error: string };
}

function resolveCanonicalDecimals(mint: string): number | undefined {
  switch (mint) {
    case SOL_MINT:
      return 9;
    case USDC_MINT:
    case USDT_MINT:
    case JUP_MINT:
      return 6;
    case BONK_MINT:
      return 5;
    default:
      return undefined;
  }
}

async function resolveInputBaseUnits(
  transferBuilder: SolanaTransferBuilder | undefined,
  mint: string,
  amountStr: string,
): Promise<{ readonly ok: true; readonly baseUnits: string } | { readonly ok: false; readonly error: string }> {
  let decimals = resolveCanonicalDecimals(mint);

  if (transferBuilder !== undefined) {
    const metaRes = await transferBuilder.getMintMetadata(mint);

    if (metaRes.ok) {
      decimals = metaRes.value.decimals;
    } else if (decimals === undefined) {
      return { ok: false, error: metaRes.error.message };
    }
  }

  if (decimals === undefined) {
    return { ok: false, error: "Could not resolve SPL token decimals for input mint." };
  }

  const parsed = parseDecimalToBaseUnits(amountStr, decimals);

  if (!parsed.ok) {
    return { ok: false, error: parsed.error.message };
  }

  return { ok: true, baseUnits: parsed.value.toString() };
}

function isStablecoinMint(mint: string): boolean {
  return mint === USDC_MINT || mint === USDT_MINT;
}

export function createOtakuTriggerToolExecutors(deps: TriggerToolExecutorDeps) {
  return {
    prepareCreateLimitOrder: async ({
      orderKind = "single",
      inputToken,
      outputToken,
      amount,
      triggerPriceUsd = null,
      tpPriceUsd = null,
      slPriceUsd = null,
      triggerCondition = null,
      trailingBps = null,
      slippageBps = null,
      expiresInDays = 7,
    }: {
      readonly orderKind?: "single" | "oco" | "otoco" | undefined;
      readonly inputToken: string;
      readonly outputToken: string;
      readonly amount: string;
      readonly triggerPriceUsd?: number | null | undefined;
      readonly tpPriceUsd?: number | null | undefined;
      readonly slPriceUsd?: number | null | undefined;
      readonly triggerCondition?: "above" | "below" | null | undefined;
      readonly trailingBps?: number | null | undefined;
      readonly slippageBps?: number | null | undefined;
      readonly expiresInDays?: number | undefined;
    }) => {
      if (deps.triggerService === undefined) {
        return { ok: false, error: "Jupiter Trigger limit orders are currently unavailable." };
      }

      const cleanAmount = amount.trim();

      if (!DECIMAL_AMOUNT_PATTERN.test(cleanAmount) || Number(cleanAmount) <= 0) {
        return { ok: false, error: "amount must be a positive decimal string." };
      }

      const boundedDays = Math.max(1, Math.min(365, Math.trunc(expiresInDays)));

      if (orderKind === "single" && triggerPriceUsd === null && trailingBps === null) {
        return { ok: false, error: "Single limit orders require triggerPriceUsd or trailingBps." };
      }

      if (orderKind === "oco" && (tpPriceUsd === null || slPriceUsd === null)) {
        return { ok: false, error: "OCO orders require both tpPriceUsd and slPriceUsd." };
      }

      if (
        orderKind === "otoco" &&
        (triggerPriceUsd === null || tpPriceUsd === null || slPriceUsd === null)
      ) {
        return { ok: false, error: "OTOCO orders require triggerPriceUsd, tpPriceUsd, and slPriceUsd." };
      }

      if (tpPriceUsd !== null && slPriceUsd !== null && tpPriceUsd <= slPriceUsd) {
        return { ok: false, error: "Take-profit price must be above stop-loss price." };
      }

      const rateError = await deps.enforcePrepareQuota();

      if (rateError !== undefined) {
        return { ok: false, error: rateError };
      }

      deps.onCardLoading?.({
        cardType: "limit_order",
        toolName: "prepareCreateLimitOrder",
        label: "Building Jupiter Trigger limit order…",
        status: "loading",
      });

      const [inResolved, outResolved] = await Promise.all([
        resolveMintAndMeta(deps.tokenIntelligence, inputToken),
        resolveMintAndMeta(deps.tokenIntelligence, outputToken),
      ]);

      if (!inResolved.ok) {
        return { ok: false, error: inResolved.error };
      }

      if (!outResolved.ok) {
        return { ok: false, error: outResolved.error };
      }

      if (inResolved.mint === outResolved.mint) {
        return { ok: false, error: "Input and output tokens must be different." };
      }

      const baseUnitsRes = await resolveInputBaseUnits(
        deps.transferBuilder,
        inResolved.mint,
        cleanAmount,
      );

      if (!baseUnitsRes.ok) {
        return { ok: false, error: baseUnitsRes.error };
      }

      const defaultTriggerMint = isStablecoinMint(inResolved.mint)
        ? outResolved.mint
        : inResolved.mint;

      const resolvedCondition: "above" | "below" =
        triggerCondition ??
        (triggerPriceUsd !== null &&
        (defaultTriggerMint === outResolved.mint ? outResolved.priceUsd : inResolved.priceUsd) !==
          null
          ? triggerPriceUsd >=
            (defaultTriggerMint === outResolved.mint
              ? (outResolved.priceUsd ?? 0)
              : (inResolved.priceUsd ?? 0))
            ? "above"
            : "below"
          : isStablecoinMint(inResolved.mint)
            ? "below"
            : "above");

      const triggerMint =
        orderKind === "single" && trailingBps !== null
          ? resolvedCondition === "below"
            ? inResolved.mint
            : outResolved.mint
          : defaultTriggerMint;

      const currentPriceUsd =
        triggerMint === outResolved.mint ? outResolved.priceUsd : inResolved.priceUsd;

      const totalValueUsd =
        inResolved.priceUsd !== null && inResolved.priceUsd > 0
          ? Number((Number(cleanAmount) * inResolved.priceUsd).toFixed(2))
          : null;

      const label =
        orderKind === "oco"
          ? "OCO (TP/SL)"
          : orderKind === "otoco"
            ? "OTOCO (Entry + TP/SL)"
            : isStablecoinMint(inResolved.mint)
              ? "Limit Buy"
              : "Limit Sell";

      const targetPriceLabel =
        orderKind === "oco"
          ? `TP $${tpPriceUsd} / SL $${slPriceUsd}`
          : orderKind === "otoco"
            ? `Entry $${triggerPriceUsd ?? "-"} · TP $${tpPriceUsd ?? "-"} / SL $${slPriceUsd ?? "-"}`
            : trailingBps !== null
              ? `Trailing ${(trailingBps / 100).toFixed(1)}%`
              : `$${triggerPriceUsd}`;

      const effectiveTriggerPrice =
        orderKind === "oco" || (orderKind === "single" && trailingBps !== null)
          ? undefined
          : triggerPriceUsd ?? undefined;

      const prepared = await deps.triggerService.prepareCreateLimitOrder({
        walletId: deps.walletId,
        publicKey: deps.publicKey,
        orderKind,
        inputMint: inResolved.mint,
        outputMint: outResolved.mint,
        inputAmountBaseUnits: baseUnitsRes.baseUnits,
        triggerMint,
        triggerCondition: orderKind === "oco" ? undefined : resolvedCondition,
        triggerPriceUsd: effectiveTriggerPrice,
        trailingBps: orderKind === "single" ? (trailingBps ?? undefined) : undefined,
        tpPriceUsd: tpPriceUsd ?? undefined,
        slPriceUsd: slPriceUsd ?? undefined,
        slippageBps: slippageBps ?? undefined,
        expiresInDays: boundedDays,
      });

      if (!prepared.ok) {
        if (isTriggerAuthRequiredError(prepared.error)) {
          const authCard: LimitOrderCardContract = {
            type: "limit_order",
            orderId: null,
            orderType: label,
            orderKind,
            inputSymbol: inResolved.symbol,
            inputMint: inResolved.mint,
            outputSymbol: outResolved.symbol,
            outputMint: outResolved.mint,
            amount: cleanAmount,
            totalValueUsd,
            currentPriceUsd,
            targetPriceLabel,
            triggerPriceUsd,
            tpPriceUsd,
            slPriceUsd,
            expiresInDays: boundedDays,
            requiresTriggerAuth: true,
            status: "preview",
          };

          deps.onPreliminaryCard?.(authCard);

          return {
            ok: true,
            requiresTriggerAuth: true,
            message:
              "Jupiter Trigger V2 authorization required. Ask the user to tap Connect & Create Order on the card.",
            card: authCard,
          };
        }

        return { ok: false, error: prepared.error.message };
      }

      const readyCard: LimitOrderCardContract = {
        type: "limit_order",
        orderId: null,
        orderType: label,
        orderKind,
        inputSymbol: inResolved.symbol,
        inputMint: inResolved.mint,
        outputSymbol: outResolved.symbol,
        outputMint: outResolved.mint,
        amount: cleanAmount,
        totalValueUsd,
        currentPriceUsd,
        targetPriceLabel,
        triggerPriceUsd,
        tpPriceUsd,
        slPriceUsd,
        expiresInDays: boundedDays,
        requiresTriggerAuth: false,
        status: "ready",
      };

      deps.onPreliminaryCard?.(readyCard);

      const emitted = deps.emitProposal({
        kind: "limit_order_create",
        transactionBase64: prepared.value.transactionBase64,
        advisoryTitle: `${label}: ${cleanAmount} ${inResolved.symbol} → ${outResolved.symbol}`,
        submitMode: "jupiter_trigger_create_price",
        triggerMeta: { requestId: prepared.value.depositRequestId },
      });

      if (!emitted.ok) {
        return { ok: false, error: emitted.error };
      }

      return {
        ok: true,
        proposalId: emitted.proposal.id,
        kind: emitted.proposal.kind,
        awaitingOnDeviceApproval: true,
        depositRequestId: prepared.value.depositRequestId,
        receiverAddress: prepared.value.receiverAddress,
        expiresAtMs: prepared.value.expiresAtMs,
        card: readyCard,
      };
    },

    getOpenLimitOrders: async ({
      state = "active",
      mint = null,
      limit = 20,
    }: {
      readonly state?: "active" | "past" | null | undefined;
      readonly mint?: string | null | undefined;
      readonly limit?: number | null | undefined;
    }) => {
      if (deps.triggerService === undefined) {
        return { ok: false, error: "Jupiter Trigger limit orders are currently unavailable." };
      }

      deps.onCardLoading?.({
        cardType: "limit_orders_list",
        toolName: "getOpenLimitOrders",
        label: "Loading your Jupiter Trigger limit orders…",
        status: "loading",
      });

      const listRes = await deps.triggerService.listLimitOrders({
        walletId: deps.walletId,
        publicKey: deps.publicKey,
        state: state ?? "active",
        mint: mint ?? undefined,
        limit: limit ?? 20,
      });

      if (!listRes.ok) {
        if (isTriggerAuthRequiredError(listRes.error)) {
          const authCard = buildLimitOrdersListCard({
            walletAddress: deps.publicKey,
            orders: [],
            requiresTriggerAuth: true,
          });

          deps.onPreliminaryCard?.(authCard);

          return {
            ok: true,
            requiresTriggerAuth: true,
            openCount: 0,
            orders: [],
            card: authCard,
          };
        }

        return { ok: false, error: listRes.error.message };
      }

      const card = buildLimitOrdersListCard({
        walletAddress: deps.publicKey,
        orders: listRes.value,
        requiresTriggerAuth: false,
      });

      deps.onPreliminaryCard?.(card);

      return {
        ok: true,
        requiresTriggerAuth: false,
        openCount: card.openCount,
        orders: card.orders,
        card,
      };
    },

    prepareCancelLimitOrder: async ({
      orderId,
      marketLabel = null,
    }: {
      readonly orderId: string;
      readonly marketLabel?: string | null | undefined;
    }) => {
      if (deps.triggerService === undefined) {
        return { ok: false, error: "Jupiter Trigger order cancellation is currently unavailable." };
      }

      const rateError = await deps.enforcePrepareQuota();

      if (rateError !== undefined) {
        return { ok: false, error: rateError };
      }

      const prepared = await deps.triggerService.prepareCancelLimitOrder({
        walletId: deps.walletId,
        publicKey: deps.publicKey,
        orderId,
      });

      if (!prepared.ok) {
        if (isTriggerAuthRequiredError(prepared.error)) {
          return {
            ok: true,
            requiresTriggerAuth: true,
            message:
              "Jupiter Trigger V2 session required before cancelling. Ask the user to connect Trigger V2 first.",
          };
        }

        return { ok: false, error: prepared.error.message };
      }

      const cleanLabel = marketLabel?.trim().slice(0, 64);

      const emitted = deps.emitProposal({
        kind: "limit_order_cancel",
        transactionBase64: prepared.value.transactionBase64,
        advisoryTitle:
          cleanLabel !== undefined && cleanLabel.length > 0
            ? `Cancel Limit Order: ${cleanLabel}`
            : `Cancel Limit Order (${prepared.value.orderId.slice(0, 8)}…)`,
        submitMode: "jupiter_trigger_cancel_price",
        triggerMeta: {
          requestId: prepared.value.cancelRequestId,
          orderId: prepared.value.orderId,
        },
      });

      if (!emitted.ok) {
        return { ok: false, error: emitted.error };
      }

      return {
        ok: true,
        proposalId: emitted.proposal.id,
        kind: emitted.proposal.kind,
        awaitingOnDeviceApproval: true,
        orderId: prepared.value.orderId,
        cancelRequestId: prepared.value.cancelRequestId,
      };
    },

    prepareCreateDcaOrder: async ({
      inputToken,
      outputToken,
      totalAmount,
      orderCount,
      intervalSeconds,
      dcaMode = "time_based",
      minPriceUsd = null,
      maxPriceUsd = null,
    }: {
      readonly inputToken: string;
      readonly outputToken: string;
      readonly totalAmount: string;
      readonly orderCount: number;
      readonly intervalSeconds: number;
      readonly dcaMode?: "time_based" | "price_conditional" | undefined;
      readonly minPriceUsd?: number | null | undefined;
      readonly maxPriceUsd?: number | null | undefined;
    }) => {
      if (deps.triggerService === undefined) {
        return { ok: false, error: "Jupiter Trigger DCA orders are currently unavailable." };
      }

      const cleanTotal = totalAmount.trim();

      if (!DECIMAL_AMOUNT_PATTERN.test(cleanTotal) || Number(cleanTotal) <= 0) {
        return { ok: false, error: "totalAmount must be a positive decimal string." };
      }

      const boundedOrders = Math.max(2, Math.min(365, Math.trunc(orderCount)));
      const boundedInterval = Math.max(60, Math.min(31_536_000, Math.trunc(intervalSeconds)));

      const rateError = await deps.enforcePrepareQuota();

      if (rateError !== undefined) {
        return { ok: false, error: rateError };
      }

      deps.onCardLoading?.({
        cardType: "dca_schedule",
        toolName: "prepareCreateDcaOrder",
        label: "Building Jupiter Trigger DCA order…",
        status: "loading",
      });

      const [inResolved, outResolved] = await Promise.all([
        resolveMintAndMeta(deps.tokenIntelligence, inputToken),
        resolveMintAndMeta(deps.tokenIntelligence, outputToken),
      ]);

      if (!inResolved.ok) {
        return { ok: false, error: inResolved.error };
      }

      if (!outResolved.ok) {
        return { ok: false, error: outResolved.error };
      }

      if (inResolved.mint === outResolved.mint) {
        return { ok: false, error: "Input and output tokens must be different." };
      }

      const baseUnitsRes = await resolveInputBaseUnits(
        deps.transferBuilder,
        inResolved.mint,
        cleanTotal,
      );

      if (!baseUnitsRes.ok) {
        return { ok: false, error: baseUnitsRes.error };
      }

      const perOrder = Number(cleanTotal) / boundedOrders;
      const perOrderFormatted = Number(perOrder.toFixed(4)).toString();
      const frequency = `Every ${formatIntervalLabel(boundedInterval)}`;

      const prepared = await deps.triggerService.prepareCreateDcaOrder({
        walletId: deps.walletId,
        publicKey: deps.publicKey,
        inputMint: inResolved.mint,
        outputMint: outResolved.mint,
        inputAmountBaseUnits: baseUnitsRes.baseUnits,
        orderCount: boundedOrders,
        intervalSeconds: boundedInterval,
        dcaMode,
        minPriceUsd: minPriceUsd ?? undefined,
        maxPriceUsd: maxPriceUsd ?? undefined,
        triggerMint: outResolved.mint,
      });

      if (!prepared.ok) {
        if (isTriggerAuthRequiredError(prepared.error)) {
          const authCard: DcaScheduleCardContract = {
            type: "dca_schedule",
            orderId: null,
            inputSymbol: inResolved.symbol,
            inputMint: inResolved.mint,
            outputSymbol: outResolved.symbol,
            outputMint: outResolved.mint,
            totalAmount: cleanTotal,
            orderAmount: perOrderFormatted,
            frequency,
            intervalSeconds: boundedInterval,
            totalOrders: boundedOrders,
            completedOrders: 0,
            avgEntryPrice: "Pending",
            nextExecution: "After Connect & Approve",
            requiresTriggerAuth: true,
            status: "preview",
          };

          deps.onPreliminaryCard?.(authCard);

          return {
            ok: true,
            requiresTriggerAuth: true,
            message:
              "Jupiter Trigger V2 authorization required. Ask the user to tap Connect & Start DCA on the card.",
            card: authCard,
          };
        }

        return { ok: false, error: prepared.error.message };
      }

      const readyCard: DcaScheduleCardContract = {
        type: "dca_schedule",
        orderId: null,
        inputSymbol: inResolved.symbol,
        inputMint: inResolved.mint,
        outputSymbol: outResolved.symbol,
        outputMint: outResolved.mint,
        totalAmount: cleanTotal,
        orderAmount: perOrderFormatted,
        frequency,
        intervalSeconds: boundedInterval,
        totalOrders: boundedOrders,
        completedOrders: 0,
        avgEntryPrice: "Pending",
        nextExecution: "On approval",
        requiresTriggerAuth: false,
        status: "ready",
      };

      deps.onPreliminaryCard?.(readyCard);

      const emitted = deps.emitProposal({
        kind: "dca_order_create",
        transactionBase64: prepared.value.transactionBase64,
        advisoryTitle: `DCA: ${cleanTotal} ${inResolved.symbol} → ${outResolved.symbol} (${boundedOrders}x)`,
        submitMode: "jupiter_trigger_create_dca",
        triggerMeta: { requestId: prepared.value.depositRequestId },
      });

      if (!emitted.ok) {
        return { ok: false, error: emitted.error };
      }

      return {
        ok: true,
        proposalId: emitted.proposal.id,
        kind: emitted.proposal.kind,
        awaitingOnDeviceApproval: true,
        depositRequestId: prepared.value.depositRequestId,
        receiverAddress: prepared.value.receiverAddress,
        card: readyCard,
      };
    },

    getActiveDcaOrders: async ({
      state = "active",
      mint = null,
      limit = 20,
    }: {
      readonly state?: "active" | "past" | null | undefined;
      readonly mint?: string | null | undefined;
      readonly limit?: number | null | undefined;
    }) => {
      if (deps.triggerService === undefined) {
        return { ok: false, error: "Jupiter Trigger DCA orders are currently unavailable." };
      }

      deps.onCardLoading?.({
        cardType: "dca_orders_list",
        toolName: "getActiveDcaOrders",
        label: "Loading your active Jupiter DCA schedules…",
        status: "loading",
      });

      const listRes = await deps.triggerService.listDcaOrders({
        walletId: deps.walletId,
        publicKey: deps.publicKey,
        state: state ?? "active",
        mint: mint ?? undefined,
        limit: limit ?? 20,
      });

      if (!listRes.ok) {
        if (isTriggerAuthRequiredError(listRes.error)) {
          const authCard = buildDcaOrdersListCard({
            walletAddress: deps.publicKey,
            orders: [],
            requiresTriggerAuth: true,
          });

          deps.onPreliminaryCard?.(authCard);

          return {
            ok: true,
            requiresTriggerAuth: true,
            activeCount: 0,
            orders: [],
            card: authCard,
          };
        }

        return { ok: false, error: listRes.error.message };
      }

      const card = buildDcaOrdersListCard({
        walletAddress: deps.publicKey,
        orders: listRes.value,
        requiresTriggerAuth: false,
      });

      deps.onPreliminaryCard?.(card);

      return {
        ok: true,
        requiresTriggerAuth: false,
        activeCount: card.activeCount,
        orders: card.orders,
        card,
      };
    },

    prepareCancelDcaOrder: async ({
      orderId,
      pairLabel = null,
    }: {
      readonly orderId: string;
      readonly pairLabel?: string | null | undefined;
    }) => {
      if (deps.triggerService === undefined) {
        return { ok: false, error: "Jupiter Trigger DCA cancellation is currently unavailable." };
      }

      const rateError = await deps.enforcePrepareQuota();

      if (rateError !== undefined) {
        return { ok: false, error: rateError };
      }

      const prepared = await deps.triggerService.prepareCancelDcaOrder({
        walletId: deps.walletId,
        publicKey: deps.publicKey,
        orderId,
      });

      if (!prepared.ok) {
        if (isTriggerAuthRequiredError(prepared.error)) {
          return {
            ok: true,
            requiresTriggerAuth: true,
            message:
              "Jupiter Trigger V2 session required before cancelling DCA. Ask the user to connect Trigger V2 first.",
          };
        }

        return { ok: false, error: prepared.error.message };
      }

      const cleanLabel = pairLabel?.trim().slice(0, 64);

      const emitted = deps.emitProposal({
        kind: "dca_order_cancel",
        transactionBase64: prepared.value.transactionBase64,
        advisoryTitle:
          cleanLabel !== undefined && cleanLabel.length > 0
            ? `Cancel DCA: ${cleanLabel}`
            : `Cancel DCA Schedule (${prepared.value.orderId.slice(0, 8)}…)`,
        submitMode: "jupiter_trigger_cancel_dca",
        triggerMeta: {
          requestId: prepared.value.cancelRequestId,
          orderId: prepared.value.orderId,
        },
      });

      if (!emitted.ok) {
        return { ok: false, error: emitted.error };
      }

      return {
        ok: true,
        proposalId: emitted.proposal.id,
        kind: emitted.proposal.kind,
        awaitingOnDeviceApproval: true,
        orderId: prepared.value.orderId,
        cancelRequestId: prepared.value.cancelRequestId,
        roundsRemaining: prepared.value.roundsRemaining,
        refundAmount: prepared.value.refundAmount,
      };
    },
  };
}
