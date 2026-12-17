import { z } from "zod";

import type { StudioCreatorFeeSummary } from "@/application/studio/studioUseCases.ts";
import type {
  PerpPositionItemContract,
  PerpPositionsCardContract,
  PredictionPositionItemContract,
  PredictionPositionsCardContract,
  StudioFeesCardContract,
} from "@/domain/ai/schemas.ts";
import type { JsonValue } from "@/shared/json.ts";

const rawPredictionPositionSchema = z.object({
  pubkey: z.string().optional(),
  positionPubkey: z.string().optional(),
  id: z.string().optional(),
  marketId: z.string().optional(),
  eventId: z.string().nullable().optional(),
  marketTitle: z.string().nullable().optional(),
  eventTitle: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  imageUrl: z.string().nullable().optional(),
  category: z.string().nullable().optional(),
  isYes: z.boolean().optional(),
  side: z.string().optional(),
  contracts: z.union([z.string(), z.number()]).optional(),
  shares: z.union([z.string(), z.number()]).optional(),
  valueUsd: z.union([z.string(), z.number()]).optional(),
  pnlUsd: z.union([z.string(), z.number()]).optional(),
  phase: z.enum(["primary", "secondary", "resolved", "cancelled"]).optional(),
  claimable: z.boolean().optional(),
  claimed: z.boolean().optional(),
});

const rawPredictionPositionsEnvelopeSchema = z.union([
  z.array(rawPredictionPositionSchema),
  z.object({ data: z.array(rawPredictionPositionSchema) }),
  z.object({ positions: z.array(rawPredictionPositionSchema) }),
]);

const rawPerpPositionSchema = z.object({
  symbol: z.string().optional(),
  market: z.string().optional(),
  side: z.string().optional(),
  size: z.union([z.number(), z.string()]).optional(),
  baseSize: z.union([z.number(), z.string()]).optional(),
  notionalUsd: z.union([z.number(), z.string()]).optional(),
  entryPrice: z.union([z.number(), z.string()]).optional(),
  markPrice: z.union([z.number(), z.string()]).optional(),
  unrealizedPnl: z.union([z.number(), z.string()]).optional(),
  unrealizedPnlUsd: z.union([z.number(), z.string()]).optional(),
  leverage: z.union([z.number(), z.string()]).optional(),
});

const rawPhoenixTraderStateSchema = z.object({
  positions: z.array(rawPerpPositionSchema).optional(),
  traderState: z
    .object({
      positions: z.array(rawPerpPositionSchema).optional(),
    })
    .optional(),
});

function safeHttpsImage(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }

  const trimmed = raw.trim();

  if (!trimmed.startsWith("https://")) {
    return null;
  }

  try {
    const parsed = new URL(trimmed);

    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export function normalizePerpMarketBaseSymbol(raw: string): string {
  return raw.trim().replace(/-(PERP|USD)$/iu, "").toUpperCase();
}

export function formatFixedDecimalWithoutScientific(value: number, maxDecimals = 8): string {
  if (!Number.isFinite(value) || value <= 0) {
    return "0";
  }

  const fixed = value.toFixed(maxDecimals);

  return fixed.replace(/\.?0+$/u, "");
}

export function extractPredictionPositionRows(rawPositions: JsonValue): Array<z.infer<typeof rawPredictionPositionSchema>> {
  const parsed = rawPredictionPositionsEnvelopeSchema.safeParse(rawPositions);

  if (!parsed.success) {
    return [];
  }

  if (Array.isArray(parsed.data)) {
    return parsed.data;
  }

  if ("data" in parsed.data) {
    return parsed.data.data;
  }

  return parsed.data.positions;
}

export function buildPredictionPositionsCard(
  walletAddress: string,
  rawPositions: JsonValue,
): PredictionPositionsCardContract {
  const rows = extractPredictionPositionRows(rawPositions);
  const items: PredictionPositionItemContract[] = [];
  let totalValueUsd = 0;
  let totalPnlUsd = 0;
  let openCount = 0;
  let claimableCount = 0;

  for (const dto of rows) {
    if (items.length >= 20) {
      break;
    }

    const positionPubkey = (dto.pubkey ?? dto.positionPubkey ?? dto.id ?? dto.marketId ?? "").trim();

    if (positionPubkey.length === 0) {
      continue;
    }

    const rawShares = dto.shares ?? dto.contracts ?? "0";
    const numShares = Number(rawShares);

    const shares =
      Number.isFinite(numShares) && numShares >= 100_000
        ? (numShares / 1_000_000).toFixed(2)
        : String(rawShares);

    const rawVal = dto.valueUsd !== undefined ? Number(dto.valueUsd) : NaN;

    const valueUsd = Number.isFinite(rawVal)
      ? rawVal >= 10_000
        ? rawVal / 1_000_000
        : rawVal
      : null;

    const rawPnl = dto.pnlUsd !== undefined ? Number(dto.pnlUsd) : NaN;

    const pnlUsd = Number.isFinite(rawPnl)
      ? Math.abs(rawPnl) >= 10_000
        ? rawPnl / 1_000_000
        : rawPnl
      : null;

    const phase = dto.phase ?? "primary";
    const claimable = dto.claimable === true;
    const claimed = dto.claimed === true;
    const canClose = !claimable && !claimed && phase !== "resolved" && phase !== "cancelled";
    const side = dto.side?.toLowerCase() === "no" || dto.isYes === false ? "no" : "yes";

    if (!claimed) {
      openCount += 1;

      if (valueUsd !== null && valueUsd > 0) {
        totalValueUsd += valueUsd;
      }
    }

    if (claimable && !claimed) {
      claimableCount += 1;
    }

    if (pnlUsd !== null) {
      totalPnlUsd += pnlUsd;
    }

    items.push({
      positionPubkey,
      marketId: dto.marketId ?? positionPubkey,
      eventId: dto.eventId ?? null,
      title: (dto.marketTitle ?? dto.eventTitle ?? dto.title ?? "Prediction Position").trim(),
      imageUrl: safeHttpsImage(dto.imageUrl),
      side,
      shares,
      valueUsd,
      pnlUsd,
      phase,
      claimable,
      claimed,
      canClose,
    });
  }

  return {
    type: "prediction_positions",
    title: "Prediction Positions",
    walletAddress,
    totalValueUsd: Math.max(0, Number(totalValueUsd.toFixed(2))),
    totalPnlUsd: Number(totalPnlUsd.toFixed(2)),
    openCount,
    claimableCount,
    positions: items,
  };
}

export function extractPerpPositions(rawTraderState: JsonValue): PerpPositionItemContract[] {
  const parsed = rawPhoenixTraderStateSchema.safeParse(rawTraderState);

  if (!parsed.success) {
    return [];
  }

  const rawList = parsed.data.positions ?? parsed.data.traderState?.positions ?? [];
  const positions: PerpPositionItemContract[] = [];

  for (let idx = 0; idx < rawList.length; idx += 1) {
    const item = rawList[idx];

    if (item === undefined || positions.length >= 20) {
      continue;
    }

    const rawSize = Number(item.size ?? item.baseSize ?? 0);

    if (!Number.isFinite(rawSize) || rawSize === 0) {
      continue;
    }

    const symbol = normalizePerpMarketBaseSymbol(item.symbol ?? item.market ?? "SOL");
    const side = item.side?.toLowerCase() === "short" || rawSize < 0 ? "short" : "long";
    const sizeBase = Math.abs(rawSize);
    const entryPrice = Number(item.entryPrice ?? 0);
    const markPrice = Number(item.markPrice ?? entryPrice);
    const notionalRaw = Number(item.notionalUsd ?? sizeBase * markPrice);
    const pnlRaw = Number(item.unrealizedPnlUsd ?? item.unrealizedPnl ?? 0);
    const leverageRaw = item.leverage !== undefined ? Number(item.leverage) : NaN;

    positions.push({
      id: `${symbol}-${side}-${idx}`,
      symbol,
      side,
      sizeBase,
      notionalUsd: Number.isFinite(notionalRaw) ? Math.abs(notionalRaw) : 0,
      entryPrice: Number.isFinite(entryPrice) && entryPrice >= 0 ? entryPrice : 0,
      markPrice: Number.isFinite(markPrice) && markPrice >= 0 ? markPrice : 0,
      unrealizedPnlUsd: Number.isFinite(pnlRaw) ? pnlRaw : 0,
      leverage: Number.isFinite(leverageRaw) && leverageRaw > 0 ? leverageRaw : null,
    });
  }

  return positions;
}

export function buildPerpPositionsCard(
  walletAddress: string,
  rawTraderState: JsonValue,
): PerpPositionsCardContract {
  const positions = extractPerpPositions(rawTraderState);
  let totalNotionalUsd = 0;
  let totalUnrealizedPnlUsd = 0;

  for (const pos of positions) {
    totalNotionalUsd += pos.notionalUsd;
    totalUnrealizedPnlUsd += pos.unrealizedPnlUsd;
  }

  return {
    type: "perp_positions",
    title: "Phoenix Perp Positions",
    walletAddress,
    totalNotionalUsd: Math.max(0, Number(totalNotionalUsd.toFixed(2))),
    totalUnrealizedPnlUsd: Number(totalUnrealizedPnlUsd.toFixed(2)),
    openCount: positions.length,
    positions,
  };
}

export function buildStudioFeesCard(
  summary: StudioCreatorFeeSummary,
  status: "view" | "ready",
  tokenMeta?: { readonly name?: string | null | undefined; readonly symbol?: string | null | undefined },
): StudioFeesCardContract {
  return {
    type: "studio_fees",
    title: "Jupiter Studio Creator Fees",
    mintAddress: summary.mintAddress,
    poolAddress: summary.poolAddress,
    tokenName: tokenMeta?.name ?? null,
    tokenSymbol: tokenMeta?.symbol ?? null,
    quoteSymbol: summary.quoteSymbol,
    unclaimedRaw: summary.unclaimedRaw,
    totalRaw: summary.totalRaw,
    unclaimedUi: summary.unclaimedUi,
    totalUi: summary.totalUi,
    canClaim: summary.canClaim,
    status,
  };
}
