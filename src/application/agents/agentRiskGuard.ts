import { z } from "zod";

import type { PortfolioApplicationService } from "@/application/portfolio/portfolioUseCases.ts";
import type { AgentRepository, AutonomousAgent } from "@/domain/agents/ports.ts";
import type { TokenIntelligenceGateway } from "@/domain/ai/ports.ts";
import type { AgentAlertCardContract } from "@/domain/ai/schemas.ts";
import type { TokenPriceGateway } from "@/domain/portfolio/ports.ts";
import type { PushNotificationQueue } from "@/domain/push/ports.ts";
import type { Clock, KeyValueCache } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { SOL_MINT_ADDRESS } from "@/infrastructure/solana/solanaTransferBuilder.ts";
import type { JsonObject } from "@/shared/json.ts";

const USDC_MINT_ADDRESS = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const DEFAULT_MAX_TRADE_SOL = 2.0;

const DEFAULT_MAX_TRADE_PCT = 50;

const DEFAULT_MIN_LIQUIDITY_USD = 25_000;

const DEFAULT_COOLDOWN_SECONDS = 300;

const DEFAULT_MAX_PREDICTION_BET_USDC = 25;

const DEFAULT_MAX_PERP_LEVERAGE = 3;

const DEFAULT_MAX_PERP_NOTIONAL_USD = 100;

const OPENING_EQUITY_TTL_SECONDS = 36 * 3_600;

const riskPolicyInputSchema = z.object({
  maxTradeSol: z.number().positive().max(50).optional(),
  maxTradePctOfPortfolio: z.number().min(5).max(100).optional(),
  minLiquidityUsd: z.number().min(0).max(10_000_000).optional(),
  blockUnsafeTokens: z.boolean().optional(),
  tokenCooldownSeconds: z.number().int().min(0).max(86_400).optional(),
  dailyLossLimitPct: z.number().min(1).max(90).nullable().optional(),
  allowPredictionTrading: z.boolean().optional(),
  maxPredictionBetUsdc: z.number().positive().max(5_000).optional(),
  allowPerpsTrading: z.boolean().optional(),
  maxPerpLeverage: z.number().min(1).max(10).optional(),
  maxPerpNotionalUsd: z.number().positive().max(50_000).optional(),
});

export interface AgentRiskPolicy {
  readonly maxTradeSol: number;
  readonly maxTradePctOfPortfolio: number;
  readonly minLiquidityUsd: number;
  readonly blockUnsafeTokens: boolean;
  readonly tokenCooldownSeconds: number;
  readonly dailyLossLimitPct: number | null;
  readonly allowPredictionTrading: boolean;
  readonly maxPredictionBetUsdc: number;
  readonly allowPerpsTrading: boolean;
  readonly maxPerpLeverage: number;
  readonly maxPerpNotionalUsd: number;
}

export interface SwapRiskEvaluationResult {
  readonly allowed: boolean;
  readonly reason: string | undefined;
}

export interface CircuitBreakerCheckResult {
  readonly tripped: boolean;
  readonly drawdownPct: number | undefined;
}

export function parseAgentRiskPolicy(taskConfig: JsonObject): AgentRiskPolicy {
  const parsed = riskPolicyInputSchema.safeParse(taskConfig);

  if (!parsed.success) {
    return {
      maxTradeSol: DEFAULT_MAX_TRADE_SOL,
      maxTradePctOfPortfolio: DEFAULT_MAX_TRADE_PCT,
      minLiquidityUsd: DEFAULT_MIN_LIQUIDITY_USD,
      blockUnsafeTokens: true,
      tokenCooldownSeconds: DEFAULT_COOLDOWN_SECONDS,
      dailyLossLimitPct: null,
      allowPredictionTrading: true,
      maxPredictionBetUsdc: DEFAULT_MAX_PREDICTION_BET_USDC,
      allowPerpsTrading: true,
      maxPerpLeverage: DEFAULT_MAX_PERP_LEVERAGE,
      maxPerpNotionalUsd: DEFAULT_MAX_PERP_NOTIONAL_USD,
    };
  }

  return {
    maxTradeSol: parsed.data.maxTradeSol ?? DEFAULT_MAX_TRADE_SOL,
    maxTradePctOfPortfolio: parsed.data.maxTradePctOfPortfolio ?? DEFAULT_MAX_TRADE_PCT,
    minLiquidityUsd: parsed.data.minLiquidityUsd ?? DEFAULT_MIN_LIQUIDITY_USD,
    blockUnsafeTokens: parsed.data.blockUnsafeTokens ?? true,
    tokenCooldownSeconds: parsed.data.tokenCooldownSeconds ?? DEFAULT_COOLDOWN_SECONDS,
    dailyLossLimitPct: parsed.data.dailyLossLimitPct ?? null,
    allowPredictionTrading: parsed.data.allowPredictionTrading ?? true,
    maxPredictionBetUsdc: parsed.data.maxPredictionBetUsdc ?? DEFAULT_MAX_PREDICTION_BET_USDC,
    allowPerpsTrading: parsed.data.allowPerpsTrading ?? true,
    maxPerpLeverage: parsed.data.maxPerpLeverage ?? DEFAULT_MAX_PERP_LEVERAGE,
    maxPerpNotionalUsd: parsed.data.maxPerpNotionalUsd ?? DEFAULT_MAX_PERP_NOTIONAL_USD,
  };
}

function isQuoteAssetMint(mint: string): boolean {
  return mint === SOL_MINT_ADDRESS || mint === USDC_MINT_ADDRESS;
}

export async function evaluateSwapRiskGuard(input: {
  readonly agent: AutonomousAgent;
  readonly inputMint: string;
  readonly outputMint: string;
  readonly amountDecimal: string;
  readonly tokenIntelligence: TokenIntelligenceGateway;
  readonly portfolioService: PortfolioApplicationService;
  readonly pricePool?: TokenPriceGateway | undefined;
  readonly cache?: KeyValueCache | undefined;
}): Promise<SwapRiskEvaluationResult> {
  const policy = parseAgentRiskPolicy(input.agent.taskConfig);
  const amountNum = Number(input.amountDecimal);

  if (!Number.isFinite(amountNum) || amountNum <= 0) {
    return { allowed: false, reason: "Trade amount must be greater than zero." };
  }

  if (input.inputMint === SOL_MINT_ADDRESS && amountNum > policy.maxTradeSol) {
    return {
      allowed: false,
      reason: `Risk limit: ${input.amountDecimal} SOL exceeds maxTradeSol (${String(policy.maxTradeSol)} SOL).`,
    };
  }

  if (input.cache !== undefined && policy.tokenCooldownSeconds > 0 && !isQuoteAssetMint(input.outputMint)) {
    const cooldownKey = `agent:cooldown:${input.agent.id}:${input.outputMint}`;
    const cooling = await input.cache.readString(cooldownKey);

    if (cooling.present) {
      return {
        allowed: false,
        reason: `Token ${input.outputMint.slice(0, 8)} is in re-entry cooldown (${String(policy.tokenCooldownSeconds)}s) to prevent over-trading.`,
      };
    }
  }

  if (!isQuoteAssetMint(input.outputMint)) {
    if (policy.blockUnsafeTokens) {
      const safety = await input.tokenIntelligence.checkTokenSafety(input.outputMint);

      if (safety.ok && safety.value.audit === "fail") {
        return {
          allowed: false,
          reason: `Risk guard blocked swap: ${input.outputMint.slice(0, 8)} failed on-chain rug safety audit.`,
        };
      }
    }

    if (policy.minLiquidityUsd > 0) {
      const details = await input.tokenIntelligence.fetchTokenDetails(input.outputMint);

      if (
        details.ok &&
        details.value.liquidity !== null &&
        details.value.liquidity < policy.minLiquidityUsd
      ) {
        return {
          allowed: false,
          reason: `Risk guard blocked swap: liquidity ($${Math.round(details.value.liquidity)}) is below minimum $${String(policy.minLiquidityUsd)}.`,
        };
      }
    }
  }

  if (policy.maxTradePctOfPortfolio < 100 && input.pricePool !== undefined) {
    const [portfolioRes, pricesRes] = await Promise.all([
      input.portfolioService.getUnifiedPortfolio({
        walletId: `agent:${input.agent.id}`,
        publicKey: input.agent.cdpWalletAddress,
        bypassCache: false,
      }),
      input.pricePool.fetchTokenPrices([input.inputMint]),
    ]);

    const unitPriceUsd = pricesRes.ok ? pricesRes.value.get(input.inputMint)?.priceUsd : undefined;

    if (
      portfolioRes.ok &&
      portfolioRes.value.totalBalance > 0 &&
      unitPriceUsd !== undefined &&
      unitPriceUsd > 0
    ) {
      const tradeUsd = amountNum * unitPriceUsd;
      const maxUsd = portfolioRes.value.totalBalance * (policy.maxTradePctOfPortfolio / 100);

      if (tradeUsd > maxUsd) {
        return {
          allowed: false,
          reason: `Risk guard blocked swap: trade value ($${tradeUsd.toFixed(2)}) exceeds ${String(policy.maxTradePctOfPortfolio)}% of portfolio ($${maxUsd.toFixed(2)}).`,
        };
      }
    }
  }

  return { allowed: true, reason: undefined };
}

export async function recordTokenCooldown(input: {
  readonly cache?: KeyValueCache | undefined;
  readonly agent: AutonomousAgent;
  readonly mintAddress: string;
}): Promise<void> {
  if (input.cache === undefined || isQuoteAssetMint(input.mintAddress)) {
    return;
  }

  const policy = parseAgentRiskPolicy(input.agent.taskConfig);

  if (policy.tokenCooldownSeconds <= 0) {
    return;
  }

  await input.cache.writeString({
    key: `agent:cooldown:${input.agent.id}:${input.mintAddress}`,
    value: "1",
    ttlSeconds: policy.tokenCooldownSeconds,
  });
}

export async function evaluatePredictionRiskGuard(input: {
  readonly agent: AutonomousAgent;
  readonly marketId: string;
  readonly amountUsdc: number;
  readonly cache?: KeyValueCache | undefined;
}): Promise<SwapRiskEvaluationResult> {
  const policy = parseAgentRiskPolicy(input.agent.taskConfig);

  if (!policy.allowPredictionTrading) {
    return {
      allowed: false,
      reason: "Risk guard blocked order: prediction market trading is disabled for this agent.",
    };
  }

  if (!Number.isFinite(input.amountUsdc) || input.amountUsdc <= 0) {
    return { allowed: false, reason: "Prediction bet amount must be greater than zero." };
  }

  if (input.amountUsdc > policy.maxPredictionBetUsdc) {
    return {
      allowed: false,
      reason: `Risk limit: $${input.amountUsdc.toFixed(2)} USDC exceeds maxPredictionBetUsdc ($${String(policy.maxPredictionBetUsdc)}).`,
    };
  }

  if (input.cache !== undefined && policy.tokenCooldownSeconds > 0) {
    const cooling = await input.cache.readString(
      `agent:pred:cooldown:${input.agent.id}:${input.marketId}`,
    );

    if (cooling.present) {
      return {
        allowed: false,
        reason: `Prediction market ${input.marketId} is in cooldown (${String(policy.tokenCooldownSeconds)}s) to prevent duplicate entries.`,
      };
    }
  }

  return { allowed: true, reason: undefined };
}

export async function recordPredictionCooldown(input: {
  readonly cache?: KeyValueCache | undefined;
  readonly agent: AutonomousAgent;
  readonly marketId: string;
}): Promise<void> {
  if (input.cache === undefined) {
    return;
  }

  const policy = parseAgentRiskPolicy(input.agent.taskConfig);

  if (policy.tokenCooldownSeconds <= 0) {
    return;
  }

  await input.cache.writeString({
    key: `agent:pred:cooldown:${input.agent.id}:${input.marketId}`,
    value: "1",
    ttlSeconds: policy.tokenCooldownSeconds,
  });
}

export async function evaluatePerpRiskGuard(input: {
  readonly agent: AutonomousAgent;
  readonly symbol: string;
  readonly side: "buy" | "sell";
  readonly size: number;
  readonly leverage: number;
  readonly stopLossPrice: number;
  readonly takeProfitPrice: number;
  readonly referencePriceUsd?: number | undefined;
  readonly cache?: KeyValueCache | undefined;
}): Promise<SwapRiskEvaluationResult> {
  const policy = parseAgentRiskPolicy(input.agent.taskConfig);

  if (!policy.allowPerpsTrading) {
    return {
      allowed: false,
      reason: "Risk guard blocked order: perpetual futures trading is disabled for this agent.",
    };
  }

  if (!Number.isFinite(input.size) || input.size <= 0) {
    return { allowed: false, reason: "Perp order size must be greater than zero." };
  }

  if (!Number.isFinite(input.leverage) || input.leverage < 1 || input.leverage > policy.maxPerpLeverage) {
    return {
      allowed: false,
      reason: `Risk limit: leverage ${String(input.leverage)}x exceeds maxPerpLeverage (${String(policy.maxPerpLeverage)}x).`,
    };
  }

  if (
    !Number.isFinite(input.stopLossPrice) ||
    input.stopLossPrice <= 0 ||
    !Number.isFinite(input.takeProfitPrice) ||
    input.takeProfitPrice <= 0
  ) {
    return {
      allowed: false,
      reason: "Risk guard blocked perp order: both positive stopLossPrice and takeProfitPrice are mandatory.",
    };
  }

  const isLong = input.side === "buy";

  if (isLong && input.stopLossPrice >= input.takeProfitPrice) {
    return {
      allowed: false,
      reason: "Risk guard blocked LONG perp: stopLossPrice must be strictly below takeProfitPrice.",
    };
  }

  if (!isLong && input.takeProfitPrice >= input.stopLossPrice) {
    return {
      allowed: false,
      reason: "Risk guard blocked SHORT perp: takeProfitPrice must be strictly below stopLossPrice.",
    };
  }

  if (input.referencePriceUsd !== undefined && Number.isFinite(input.referencePriceUsd) && input.referencePriceUsd > 0) {
    if (isLong && (input.stopLossPrice >= input.referencePriceUsd || input.takeProfitPrice <= input.referencePriceUsd)) {
      return {
        allowed: false,
        reason: `Risk guard blocked LONG perp: require stopLossPrice ($${String(input.stopLossPrice)}) < mark price ($${input.referencePriceUsd.toFixed(2)}) < takeProfitPrice ($${String(input.takeProfitPrice)}).`,
      };
    }

    if (!isLong && (input.takeProfitPrice >= input.referencePriceUsd || input.stopLossPrice <= input.referencePriceUsd)) {
      return {
        allowed: false,
        reason: `Risk guard blocked SHORT perp: require takeProfitPrice ($${String(input.takeProfitPrice)}) < mark price ($${input.referencePriceUsd.toFixed(2)}) < stopLossPrice ($${String(input.stopLossPrice)}).`,
      };
    }

    const notionalUsd = input.size * input.referencePriceUsd;

    if (notionalUsd > policy.maxPerpNotionalUsd) {
      return {
        allowed: false,
        reason: `Risk limit: notional ($${notionalUsd.toFixed(2)}) exceeds maxPerpNotionalUsd ($${String(policy.maxPerpNotionalUsd)}).`,
      };
    }
  }

  if (input.cache !== undefined && policy.tokenCooldownSeconds > 0) {
    const cooling = await input.cache.readString(
      `agent:perp:cooldown:${input.agent.id}:${input.symbol.toUpperCase()}`,
    );

    if (cooling.present) {
      return {
        allowed: false,
        reason: `Perp market ${input.symbol.toUpperCase()} is in cooldown (${String(policy.tokenCooldownSeconds)}s) to prevent over-trading.`,
      };
    }
  }

  return { allowed: true, reason: undefined };
}

export async function recordPerpCooldown(input: {
  readonly cache?: KeyValueCache | undefined;
  readonly agent: AutonomousAgent;
  readonly symbol: string;
}): Promise<void> {
  if (input.cache === undefined) {
    return;
  }

  const policy = parseAgentRiskPolicy(input.agent.taskConfig);

  if (policy.tokenCooldownSeconds <= 0) {
    return;
  }

  await input.cache.writeString({
    key: `agent:perp:cooldown:${input.agent.id}:${input.symbol.toUpperCase()}`,
    value: "1",
    ttlSeconds: policy.tokenCooldownSeconds,
  });
}

export async function checkDailyLossCircuitBreaker(input: {
  readonly agent: AutonomousAgent;
  readonly agentRepository: AgentRepository;
  readonly portfolioService: PortfolioApplicationService;
  readonly pushQueue: PushNotificationQueue;
  readonly cache: KeyValueCache;
  readonly clock: Clock;
  readonly logger: Logger;
}): Promise<CircuitBreakerCheckResult> {
  const policy = parseAgentRiskPolicy(input.agent.taskConfig);

  if (policy.dailyLossLimitPct === null) {
    return { tripped: false, drawdownPct: undefined };
  }

  const portfolio = await input.portfolioService.getUnifiedPortfolio({
    walletId: `agent:${input.agent.id}`,
    publicKey: input.agent.cdpWalletAddress,
    bypassCache: true,
  });

  if (!portfolio.ok) {
    return { tripped: false, drawdownPct: undefined };
  }

  const currentEquity = portfolio.value.totalBalance;
  const utcDay = input.clock.nowDate().toISOString().slice(0, 10);
  const equityKey = `agent:equity:day:${input.agent.id}:${utcDay}`;
  const storedOpening = await input.cache.readString(equityKey);

  if (!storedOpening.present) {
    if (currentEquity > 0) {
      await input.cache.writeString({
        key: equityKey,
        value: String(currentEquity),
        ttlSeconds: OPENING_EQUITY_TTL_SECONDS,
      });
    }

    return { tripped: false, drawdownPct: undefined };
  }

  const openingEquity = Number(storedOpening.value);

  if (!Number.isFinite(openingEquity) || openingEquity <= 0) {
    return { tripped: false, drawdownPct: undefined };
  }

  const drawdownPct = ((openingEquity - currentEquity) / openingEquity) * 100;

  if (drawdownPct < policy.dailyLossLimitPct) {
    return { tripped: false, drawdownPct };
  }

  await input.agentRepository.updateStatus({
    agentId: input.agent.id,
    ownerWalletId: input.agent.ownerWalletId,
    status: "stopped",
    deploymentUiLabel: "Circuit Breaker",
  });

  const summary = `Daily loss circuit breaker tripped: portfolio dropped ${drawdownPct.toFixed(1)}% (limit ${String(policy.dailyLossLimitPct)}%). Agent paused automatically.`;

  const card: AgentAlertCardContract = {
    type: "agent_alert",
    severity: "critical",
    title: "Daily Loss Circuit Breaker Triggered",
    summary,
    triggerSource: "market_move",
    recommendedAction: "Review open holdings and resume manually when ready.",
    txSignature: null,
  };

  await input.agentRepository.recordAction({
    id: Bun.randomUUIDv7(),
    agentId: input.agent.id,
    ownerWalletId: input.agent.ownerWalletId,
    actionType: "alert",
    message: summary,
    metadata: { drawdownPct, dailyLossLimitPct: policy.dailyLossLimitPct, card },
  });

  await input.pushQueue.enqueue({
    walletId: input.agent.ownerWalletId,
    title: `${input.agent.name} Paused (Circuit Breaker)`,
    body: summary.slice(0, 220),
    eventType: "AGENT_CIRCUIT_BREAKER",
  });

  input.logger.warn({
    event: "agent.circuit_breaker_tripped",
    context: {
      agentId: input.agent.id,
      drawdownPct: Number(drawdownPct.toFixed(2)),
      limitPct: policy.dailyLossLimitPct,
    },
  });

  return { tripped: true, drawdownPct };
}
