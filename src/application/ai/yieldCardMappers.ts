import type {
  YieldOpportunitiesCardContract,
  YieldOpportunityCardItemContract,
  YieldPositionCardItemContract,
  YieldPositionsCardContract,
} from "@/domain/ai/schemas.ts";
import type {
  SolanaYieldBalancePosition,
  SolanaYieldOpportunity,
} from "@/domain/yield/ports.ts";

export function buildYieldOpportunitiesCard(
  opportunities: readonly SolanaYieldOpportunity[],
  options?: {
    readonly title?: string | undefined;
    readonly subtitle?: string | null | undefined;
  },
): YieldOpportunitiesCardContract {
  const items: YieldOpportunityCardItemContract[] = [];

  for (const opp of opportunities.slice(0, 12)) {
    const cooldownDays =
      opp.cooldownSeconds !== null && opp.cooldownSeconds > 0
        ? Number((opp.cooldownSeconds / 86_400).toFixed(1))
        : null;

    items.push({
      id: opp.id,
      name: opp.name,
      providerId: opp.providerId,
      mechanicsType: opp.mechanicsType,
      apyPct: opp.apyPct,
      rateType: opp.rateType,
      tvlUsd: opp.tvlUsd,
      tokenSymbol: opp.inputToken?.symbol ?? "SOL",
      tokenAddress: opp.inputToken?.address ?? "",
      tokenLogoUri: opp.inputToken?.logoUri ?? opp.logoUri,
      logoUri: opp.logoUri ?? opp.inputToken?.logoUri ?? null,
      canEnter: opp.canEnter,
      requiresValidatorSelection: opp.requiresValidatorSelection,
      cooldownDays,
    });
  }

  return {
    type: "yield_opportunities",
    title: options?.title ?? "Solana Yield & Staking",
    subtitle: options?.subtitle ?? null,
    opportunities: items,
  };
}

export function buildYieldPositionsCard(
  walletAddress: string,
  positions: readonly SolanaYieldBalancePosition[],
): YieldPositionsCardContract {
  const items: YieldPositionCardItemContract[] = [];
  let totalUsd = 0;

  for (const pos of positions.slice(0, 25)) {
    if (pos.amountUsd !== null && Number.isFinite(pos.amountUsd)) {
      totalUsd += pos.amountUsd;
    }

    items.push({
      yieldId: pos.yieldId,
      yieldName: pos.yieldName,
      providerId: pos.providerId,
      balanceType: pos.balanceType,
      amount: pos.amount,
      amountUsd: pos.amountUsd,
      apyPct: pos.apyPct,
      isEarning: pos.isEarning,
      availableDate: pos.availableDate,
      tokenSymbol: pos.tokenSymbol,
      tokenLogoUri: pos.tokenLogoUri,
      validatorAddress: pos.validatorAddress,
      validatorName: pos.validatorName,
      pendingActions: pos.pendingActions.slice(0, 6).map((act) => ({
        intent: act.intent,
        type: act.type,
        passthrough: act.passthrough,
        amount: act.amount,
      })),
    });
  }

  return {
    type: "yield_positions",
    title: "Your Solana Yield Positions",
    walletAddress,
    totalUsd: Number(totalUsd.toFixed(2)),
    positions: items,
  };
}
