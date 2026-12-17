import type {
  DcaOrdersListCardContract,
  LimitOrdersListCardContract,
} from "@/domain/ai/schemas.ts";
import type {
  TriggerDcaOrderItem,
  TriggerPriceOrderItem,
} from "@/domain/trigger/ports.ts";

const SOL_MINT = "So11111111111111111111111111111111111111112";

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

const JUP_MINT = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";

const BONK_MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

function resolveKnownMintSymbol(mint: string): string {
  switch (mint) {
    case SOL_MINT:
      return "SOL";
    case USDC_MINT:
      return "USDC";
    case USDT_MINT:
      return "USDT";
    case JUP_MINT:
      return "JUP";
    case BONK_MINT:
      return "BONK";
    default:
      return `${mint.slice(0, 4)}…${mint.slice(-4)}`;
  }
}

export function formatTriggerIntervalLabel(seconds: number): string {
  if (seconds % 604_800 === 0) {
    const weeks = seconds / 604_800;

    return weeks === 1 ? "Every 1 week" : `Every ${weeks} weeks`;
  }

  if (seconds % 86_400 === 0) {
    const days = seconds / 86_400;

    return days === 1 ? "Every 1 day" : `Every ${days} days`;
  }

  if (seconds % 3_600 === 0) {
    const hours = seconds / 3_600;

    return hours === 1 ? "Every 1 hour" : `Every ${hours} hours`;
  }

  const mins = Math.max(1, Math.round(seconds / 60));

  return mins === 1 ? "Every 1 min" : `Every ${mins} mins`;
}

export function buildLimitOrdersListCard(params: {
  readonly walletAddress: string;
  readonly orders: readonly TriggerPriceOrderItem[];
  readonly requiresTriggerAuth?: boolean | undefined;
}): LimitOrdersListCardContract {
  const mapped: LimitOrdersListCardContract["orders"] = [];

  for (const order of params.orders) {
    if (mapped.length >= 20) {
      break;
    }

    mapped.push({
      orderId: order.id,
      orderType: order.orderType,
      orderState: order.orderState,
      inputSymbol: resolveKnownMintSymbol(order.inputMint),
      inputMint: order.inputMint,
      outputSymbol: resolveKnownMintSymbol(order.outputMint),
      outputMint: order.outputMint,
      remainingInputRaw: order.remainingInputAmount,
      triggerCondition: order.triggerCondition,
      triggerPriceUsd: order.triggerPriceUsd,
      expiresAtMs: order.expiresAt,
      fillPercent: order.fillPercent,
    });
  }

  return {
    type: "limit_orders_list",
    title: "Open Limit Orders",
    walletAddress: params.walletAddress,
    openCount: mapped.length,
    requiresTriggerAuth: params.requiresTriggerAuth === true,
    orders: mapped,
  };
}

export function buildDcaOrdersListCard(params: {
  readonly walletAddress: string;
  readonly orders: readonly TriggerDcaOrderItem[];
  readonly requiresTriggerAuth?: boolean | undefined;
}): DcaOrdersListCardContract {
  const mapped: DcaOrdersListCardContract["orders"] = [];

  for (const order of params.orders) {
    if (mapped.length >= 20) {
      break;
    }

    mapped.push({
      orderId: order.id,
      dcaMode: order.orderType,
      inputSymbol: resolveKnownMintSymbol(order.inputMint),
      inputMint: order.inputMint,
      outputSymbol: resolveKnownMintSymbol(order.outputMint),
      outputMint: order.outputMint,
      inputAmountInitialRaw: order.inputAmountInitial,
      amountPerRoundRaw: order.amountPerRound,
      frequencyLabel: formatTriggerIntervalLabel(order.intervalSeconds),
      roundsFilled: order.roundsFilled,
      totalRounds: order.numberOfRounds,
      fillPercent: order.fillPercent,
      nextFillAt: order.nextFillAt,
      displayState: order.displayState,
    });
  }

  return {
    type: "dca_orders_list",
    title: "Active DCA Schedules",
    walletAddress: params.walletAddress,
    activeCount: mapped.length,
    requiresTriggerAuth: params.requiresTriggerAuth === true,
    orders: mapped,
  };
}
