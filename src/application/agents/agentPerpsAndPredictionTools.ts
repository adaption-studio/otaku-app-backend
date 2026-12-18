import { tool } from "ai";
import { z } from "zod";

import {
  evaluatePerpRiskGuard,
  evaluatePredictionRiskGuard,
  recordPerpCooldown,
  recordPredictionCooldown,
} from "@/application/agents/agentRiskGuard.ts";
import type { PerpsApplicationService } from "@/application/perps/perpsUseCases.ts";
import type { PredictionMarketApplicationService } from "@/application/prediction/predictionUseCases.ts";
import type {
  AgentRepository,
  AgentSignalQueue,
  AgentWalletGateway,
  AutonomousAgent,
} from "@/domain/agents/ports.ts";
import type { TxExecutedCardContract } from "@/domain/ai/schemas.ts";
import type { Clock, KeyValueCache } from "@/domain/shared/ports.ts";
import type { SignedTransactionBroadcaster } from "@/domain/swap/ports.ts";
import { parseDecimalToBaseUnits } from "@/infrastructure/solana/solanaTransferBuilder.ts";
import { jsonObjectSchema, type JsonObject, type JsonValue } from "@/shared/json.ts";

const USDC_DECIMALS = 6;

const txPayloadSchema = z.union([
  z.object({ transaction: z.string().trim().min(32).max(32_768) }),
  z.object({ serializedTransaction: z.string().trim().min(32).max(32_768) }),
]);

const orderbookLevelSchema = z.union([
  z.object({ price: z.coerce.number().positive() }),
  z.tuple([z.coerce.number().positive(), z.coerce.number()]),
]);

const orderbookPriceSchema = z.object({
  markPrice: z.coerce.number().positive().optional(),
  midPrice: z.coerce.number().positive().optional(),
  indexPrice: z.coerce.number().positive().optional(),
  bids: z.array(orderbookLevelSchema).optional(),
  asks: z.array(orderbookLevelSchema).optional(),
});

const traderRegisteredSchema = z.object({
  registered: z.boolean().optional(),
  traderState: z.union([z.null(), jsonObjectSchema]).optional(),
});

const executePredictionOrderInputSchema = z.object({
  marketId: z.string().trim().min(2).max(128).describe("Jupiter Prediction / Polymarket market ID."),
  side: z.enum(["yes", "no"]).describe("Outcome side to buy ('yes' or 'no')."),
  amountUsdc: z
    .string()
    .trim()
    .regex(/^(?:0|[1-9]\d*)(?:\.\d{1,6})?$/u)
    .describe("Human-readable USDC amount to stake (e.g. '10' or '25.5')."),
  thesis: z
    .string()
    .trim()
    .min(5)
    .max(240)
    .describe("Concise thesis grounded in live web/news/KOL research."),
});

const positionPubkeyInputSchema = z.object({
  positionPubkey: z
    .string()
    .trim()
    .min(32)
    .max(48)
    .describe("Solana position account public key from getAgentPredictionPositions."),
  marketTitle: z
    .string()
    .trim()
    .max(120)
    .nullable()
    .describe("Optional human-readable market question for audit/post-mortem logs, or null."),
});

const perpMarketContextInputSchema = z.object({
  symbol: z
    .string()
    .trim()
    .min(3)
    .max(24)
    .describe("Phoenix perp market symbol, e.g. 'BTC-PERP', 'SOL-PERP', 'ETH-PERP'."),
  timeframe: z
    .enum(["1m", "5m", "15m", "1h", "4h", "1d"])
    .describe("Candle timeframe for trend/support/resistance analysis."),
  candleLimit: z.number().int().min(5).max(50).describe("Number of recent candles (5-50)."),
});

const executePerpOrderInputSchema = z.object({
  symbol: z
    .string()
    .trim()
    .min(3)
    .max(24)
    .describe("Phoenix perp market symbol, e.g. 'BTC-PERP', 'SOL-PERP', 'ETH-PERP'."),
  side: z.enum(["buy", "sell"]).describe("Use 'buy' to open a LONG or 'sell' to open a SHORT."),
  size: z
    .string()
    .trim()
    .regex(/^(?:0|[1-9]\d*)(?:\.\d+)?$/u)
    .describe("Base asset contract size (e.g. '0.001' BTC or '0.5' SOL)."),
  leverage: z
    .number()
    .min(1)
    .max(10)
    .describe("Isolated leverage multiplier (bounded by agent maxPerpLeverage, default 3x)."),
  stopLossPrice: z
    .number()
    .positive()
    .describe("Mandatory on-chain stop-loss trigger price in USD."),
  takeProfitPrice: z
    .number()
    .positive()
    .describe("Mandatory on-chain reduce-only take-profit limit price in USD."),
  thesis: z
    .string()
    .trim()
    .min(5)
    .max(240)
    .describe("Concise directional thesis from web research, news, or market structure."),
});

const closePerpPositionInputSchema = z.object({
  symbol: z
    .string()
    .trim()
    .min(3)
    .max(24)
    .describe("Phoenix perp market symbol to close, e.g. 'BTC-PERP'."),
  closingSide: z
    .enum(["buy", "sell"])
    .describe("Opposite side of your open position ('sell' to close a LONG, 'buy' to close a SHORT)."),
  size: z
    .string()
    .trim()
    .regex(/^(?:0|[1-9]\d*)(?:\.\d+)?$/u)
    .describe("Base contract size to reduce/close."),
  cancelOrderIds: z
    .array(z.string().trim().min(1).max(96))
    .max(6)
    .describe("Optional resting SL/TP conditional order IDs to cancel after closing."),
  estimatedPnlUsd: z
    .number()
    .nullable()
    .describe("Optional estimated realized PnL in USD to trigger post-mortem learning if > 0, or null."),
});

const cancelPerpOrderInputSchema = z.object({
  symbol: z.string().trim().min(3).max(24).describe("Phoenix perp market symbol, e.g. 'BTC-PERP'."),
  orderId: z.string().trim().min(1).max(96).describe("Conditional order ID to cancel."),
});

const emptyInputSchema = z.object({});

export interface AgentPerpsAndPredictionToolsDependencies {
  readonly agent: AutonomousAgent;
  readonly agentRepository: AgentRepository;
  readonly walletGateway: AgentWalletGateway;
  readonly signalQueue?: AgentSignalQueue | undefined;
  readonly transactionBroadcaster: SignedTransactionBroadcaster;
  readonly predictionService?: PredictionMarketApplicationService | undefined;
  readonly perpsService?: PerpsApplicationService | undefined;
  readonly cache?: KeyValueCache | undefined;
  readonly onToolCardProduced?: ((card: TxExecutedCardContract) => void) | undefined;
  readonly clock: Clock;
}

function extractSerializedTx(payload: JsonObject): string | undefined {
  const parsed = txPayloadSchema.safeParse(payload);

  if (!parsed.success) {
    return undefined;
  }

  return "transaction" in parsed.data ? parsed.data.transaction : parsed.data.serializedTransaction;
}

function extractLevelPrice(level: z.infer<typeof orderbookLevelSchema> | undefined): number | undefined {
  if (level === undefined) {
    return undefined;
  }

  return Array.isArray(level) ? level[0] : level.price;
}

function extractReferencePrice(orderbook: JsonValue): number | undefined {
  const parsed = orderbookPriceSchema.safeParse(orderbook);

  if (!parsed.success) {
    return undefined;
  }

  if (parsed.data.markPrice !== undefined) {
    return parsed.data.markPrice;
  }

  if (parsed.data.midPrice !== undefined) {
    return parsed.data.midPrice;
  }

  if (parsed.data.indexPrice !== undefined) {
    return parsed.data.indexPrice;
  }

  const bestBid = extractLevelPrice(parsed.data.bids?.[0]);
  const bestAsk = extractLevelPrice(parsed.data.asks?.[0]);

  if (bestBid !== undefined && bestAsk !== undefined) {
    return (bestBid + bestAsk) / 2;
  }

  return bestBid ?? bestAsk;
}

async function ensurePhoenixTraderRegistered(input: {
  readonly agent: AutonomousAgent;
  readonly perpsService: PerpsApplicationService;
  readonly walletGateway: AgentWalletGateway;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
  const stateRes = await input.perpsService.getTraderState(input.agent.cdpWalletAddress);

  if (stateRes.ok) {
    const parsed = traderRegisteredSchema.safeParse(stateRes.value);

    if (parsed.success && parsed.data.registered !== false && parsed.data.traderState !== null) {
      return { ok: true };
    }
  }

  const regIxs = await input.perpsService.buildRegisterTraderIxs({
    traderAuthority: input.agent.cdpWalletAddress,
    txFeePayer: input.agent.cdpWalletAddress,
  });

  if (!regIxs.ok) {
    return { ok: false, error: regIxs.error.message };
  }

  const unsignedTx = extractSerializedTx(regIxs.value);

  if (unsignedTx === undefined) {
    return { ok: true };
  }

  const signed = await input.walletGateway.signTransaction({
    address: input.agent.cdpWalletAddress,
    unsignedTransactionBase64: unsignedTx,
    idempotencyKey: Bun.randomUUIDv7(),
  });

  if (!signed.ok) {
    return { ok: false, error: signed.error.message };
  }

  const submitted = await input.perpsService.submitRegisterTraderTx(`agent:${input.agent.id}`, {
    transaction: signed.value,
    traderAuthority: input.agent.cdpWalletAddress,
    txFeePayer: input.agent.cdpWalletAddress,
  });

  if (!submitted.ok) {
    return { ok: false, error: submitted.error.message };
  }

  return { ok: true };
}

export function createAgentPerpsAndPredictionTools(
  deps: AgentPerpsAndPredictionToolsDependencies,
) {
  const { agent } = deps;
  const walletId = `agent:${agent.id}`;

  return {
    getAgentPredictionPositions: tool({
      description:
        "Inspect this autonomous agent's open and claimable Jupiter Prediction / Polymarket positions.",
      strict: true,
      inputSchema: emptyInputSchema,
      execute: async () => {
        if (deps.predictionService === undefined) {
          return { ok: false, error: "Prediction markets are not configured on this worker." };
        }

        const positions = await deps.predictionService.getPositionsForWallet(agent.cdpWalletAddress);

        if (!positions.ok) {
          return { ok: false, error: positions.error.message };
        }

        return { ok: true, walletAddress: agent.cdpWalletAddress, positions: positions.value };
      },
    }),

    executeAgentPredictionOrder: tool({
      description:
        "Place and sign an autonomous YES/NO USDC bet on a Jupiter Prediction / Polymarket market via the agent's CDP wallet after deterministic risk checks.",
      strict: true,
      inputSchema: executePredictionOrderInputSchema,
      execute: async ({ marketId, side, amountUsdc, thesis }) => {
        if (deps.predictionService === undefined) {
          return { ok: false, error: "Prediction markets are not configured on this worker." };
        }

        const amountNum = Number(amountUsdc);

        const riskCheck = await evaluatePredictionRiskGuard({
          agent,
          marketId,
          amountUsdc: amountNum,
          cache: deps.cache,
        });

        if (!riskCheck.allowed) {
          return { ok: false, error: riskCheck.reason ?? "Blocked by agent prediction risk guard." };
        }

        const depositUnits = parseDecimalToBaseUnits(amountUsdc, USDC_DECIMALS);

        if (!depositUnits.ok || depositUnits.value <= 0n) {
          return { ok: false, error: "Invalid USDC deposit amount." };
        }

        const created = await deps.predictionService.createOrder({
          ownerPubkey: agent.cdpWalletAddress,
          marketId,
          isYes: side === "yes",
          isBuy: true,
          depositAmount: depositUnits.value.toString(),
        });

        if (!created.ok) {
          return { ok: false, error: created.error.message };
        }

        const signed = await deps.walletGateway.signTransaction({
          address: agent.cdpWalletAddress,
          unsignedTransactionBase64: created.value.transaction,
          idempotencyKey: Bun.randomUUIDv7(),
        });

        if (!signed.ok) {
          return { ok: false, error: signed.error.message };
        }

        const executed = await deps.predictionService.executeSignedOrder({
          walletId,
          signedTransaction: signed.value,
          executionContext: {
            marketId,
            side,
            orderId: created.value.orderId,
          },
        });

        if (!executed.ok) {
          return { ok: false, error: executed.error.message };
        }

        await recordPredictionCooldown({ cache: deps.cache, agent, marketId });

        const txSignature = executed.value.signature;
        const executedAt = deps.clock.nowDate().toISOString();

        const card: TxExecutedCardContract = {
          type: "tx_executed",
          actionKind: "order",
          title: `Prediction Bet: ${side.toUpperCase()} ($${amountUsdc} USDC)`,
          txSignature,
          status: "submitted",
          inputSymbol: "USDC",
          inputAmount: amountUsdc,
          outputSymbol: side.toUpperCase(),
          outputAmount: null,
          valueUsd: amountNum,
          slippageBps: null,
          protocol: "Jupiter Prediction",
          solscanUrl: `https://solscan.io/tx/${txSignature}`,
          executedAt,
        };

        deps.onToolCardProduced?.(card);

        await deps.agentRepository.recordAction({
          id: Bun.randomUUIDv7(),
          agentId: agent.id,
          ownerWalletId: agent.ownerWalletId,
          actionType: "buy",
          message: `Bought ${side.toUpperCase()} on prediction market ${marketId} for $${amountUsdc} USDC. Thesis: ${thesis}`,
          txSignature,
          metadata: {
            marketId,
            side,
            amountUsdc: amountNum,
            orderId: created.value.orderId,
            thesis,
            card,
          },
        });

        return { ok: true, txSignature, orderId: created.value.orderId, card };
      },
    }),

    closeAgentPredictionPosition: tool({
      description:
        "Close an open Jupiter Prediction market position early and sign with the agent's CDP wallet.",
      strict: true,
      inputSchema: positionPubkeyInputSchema,
      execute: async ({ positionPubkey, marketTitle }) => {
        if (deps.predictionService === undefined) {
          return { ok: false, error: "Prediction markets are not configured on this worker." };
        }

        const built = await deps.predictionService.closePosition(
          agent.cdpWalletAddress,
          positionPubkey,
        );

        if (!built.ok) {
          return { ok: false, error: built.error.message };
        }

        const signed = await deps.walletGateway.signTransaction({
          address: agent.cdpWalletAddress,
          unsignedTransactionBase64: built.value.transaction,
          idempotencyKey: Bun.randomUUIDv7(),
        });

        if (!signed.ok) {
          return { ok: false, error: signed.error.message };
        }

        const broadcast = await deps.transactionBroadcaster.broadcastSignedTransaction(signed.value);

        if (!broadcast.ok) {
          return { ok: false, error: broadcast.error.message };
        }

        const txSignature = broadcast.value;
        const executedAt = deps.clock.nowDate().toISOString();

        const card: TxExecutedCardContract = {
          type: "tx_executed",
          actionKind: "order",
          title: `Closed Prediction Position${marketTitle !== null ? `: ${marketTitle.slice(0, 48)}` : ""}`,
          txSignature,
          status: "submitted",
          inputSymbol: "SHARES",
          inputAmount: null,
          outputSymbol: "USDC",
          outputAmount: null,
          valueUsd: null,
          slippageBps: null,
          protocol: "Jupiter Prediction",
          solscanUrl: `https://solscan.io/tx/${txSignature}`,
          executedAt,
        };

        deps.onToolCardProduced?.(card);

        await deps.agentRepository.recordAction({
          id: Bun.randomUUIDv7(),
          agentId: agent.id,
          ownerWalletId: agent.ownerWalletId,
          actionType: "sell",
          message: `Closed prediction position ${positionPubkey}.`,
          txSignature,
          metadata: { positionPubkey, marketTitle, card },
        });

        return { ok: true, txSignature, card };
      },
    }),

    claimAgentPredictionWinnings: tool({
      description:
        "Claim resolved winning Jupiter Prediction market payouts into the agent's CDP wallet and trigger a post-mortem learning cycle.",
      strict: true,
      inputSchema: positionPubkeyInputSchema,
      execute: async ({ positionPubkey, marketTitle }) => {
        if (deps.predictionService === undefined) {
          return { ok: false, error: "Prediction markets are not configured on this worker." };
        }

        const built = await deps.predictionService.claimPosition(
          agent.cdpWalletAddress,
          positionPubkey,
        );

        if (!built.ok) {
          return { ok: false, error: built.error.message };
        }

        const signed = await deps.walletGateway.signTransaction({
          address: agent.cdpWalletAddress,
          unsignedTransactionBase64: built.value.transaction,
          idempotencyKey: Bun.randomUUIDv7(),
        });

        if (!signed.ok) {
          return { ok: false, error: signed.error.message };
        }

        const broadcast = await deps.transactionBroadcaster.broadcastSignedTransaction(signed.value);

        if (!broadcast.ok) {
          return { ok: false, error: broadcast.error.message };
        }

        const txSignature = broadcast.value;
        const executedAt = deps.clock.nowDate().toISOString();

        const card: TxExecutedCardContract = {
          type: "tx_executed",
          actionKind: "order",
          title: `Claimed Prediction Winnings${marketTitle !== null ? `: ${marketTitle.slice(0, 44)}` : ""}`,
          txSignature,
          status: "submitted",
          inputSymbol: "SHARES",
          inputAmount: null,
          outputSymbol: "USDC",
          outputAmount: null,
          valueUsd: null,
          slippageBps: null,
          protocol: "Jupiter Prediction",
          solscanUrl: `https://solscan.io/tx/${txSignature}`,
          executedAt,
        };

        deps.onToolCardProduced?.(card);

        await deps.agentRepository.recordAction({
          id: Bun.randomUUIDv7(),
          agentId: agent.id,
          ownerWalletId: agent.ownerWalletId,
          actionType: "sell",
          message: `Claimed winning prediction market payout for ${positionPubkey}.`,
          txSignature,
          metadata: { positionPubkey, marketTitle, card },
        });

        if (deps.signalQueue !== undefined) {
          await deps.signalQueue.enqueue({
            signalId: Bun.randomUUIDv7(),
            agentId: agent.id,
            ownerWalletId: agent.ownerWalletId,
            type: "TRADE_POSTMORTEM",
            summary: `Winning prediction market payout claimed (${marketTitle ?? positionPubkey}). Investigate the news/event catalyst via web search and save why the thesis succeeded.`,
            payload: {
              venue: "prediction",
              positionPubkey,
              marketTitle: marketTitle ?? "",
              txSignature,
            },
            createdAtMs: deps.clock.nowMs(),
          });
        }

        return { ok: true, txSignature, card };
      },
    }),

    getAgentPerpPositions: tool({
      description:
        "Inspect this autonomous agent's open Phoenix Trade perpetual positions, margin health, and recent order history.",
      strict: true,
      inputSchema: emptyInputSchema,
      execute: async () => {
        if (deps.perpsService === undefined) {
          return { ok: false, error: "Phoenix perpetual futures are not configured on this worker." };
        }

        const [traderState, orderHistory] = await Promise.all([
          deps.perpsService.getTraderState(agent.cdpWalletAddress),
          deps.perpsService.getOrderHistory({
            userPublicKey: agent.cdpWalletAddress,
            limit: 15,
          }),
        ]);

        return {
          ok: traderState.ok,
          walletAddress: agent.cdpWalletAddress,
          traderState: traderState.ok ? traderState.value : null,
          recentOrders: orderHistory.ok ? orderHistory.value : null,
          error: traderState.ok ? undefined : traderState.error.message,
        };
      },
    }),

    getPerpMarketContext: tool({
      description:
        "Fetch live Phoenix Trade orderbook, funding rate, and OHLCV candles for a perpetual market (e.g. 'BTC-PERP', 'SOL-PERP', 'ETH-PERP') to form a directional thesis and set Stop-Loss / Take-Profit levels.",
      strict: true,
      inputSchema: perpMarketContextInputSchema,
      execute: async ({ symbol, timeframe, candleLimit }) => {
        if (deps.perpsService === undefined) {
          return { ok: false, error: "Phoenix perpetual futures are not configured on this worker." };
        }

        const cleanSymbol = symbol.trim().toUpperCase();

        const [orderbook, funding, candles] = await Promise.all([
          deps.perpsService.getOrderbook(cleanSymbol),
          deps.perpsService.getFundingOverview(cleanSymbol),
          deps.perpsService.getCandles({ symbol: cleanSymbol, timeframe, limit: candleLimit }),
        ]);

        const referencePriceUsd = orderbook.ok ? extractReferencePrice(orderbook.value) : undefined;

        return {
          ok: orderbook.ok || funding.ok || candles.ok,
          symbol: cleanSymbol,
          referencePriceUsd: referencePriceUsd ?? null,
          orderbook: orderbook.ok ? orderbook.value : null,
          funding: funding.ok ? funding.value : null,
          candles: candles.ok ? candles.value : null,
        };
      },
    }),

    executeAgentPerpOrder: tool({
      description:
        "Open an isolated Phoenix Trade perpetual LONG ('buy') or SHORT ('sell') on BTC-PERP/SOL-PERP/ETH-PERP with MANDATORY on-chain Stop-Loss and reduce-only Take-Profit orders. Hitting either TP or SL closes the trade.",
      strict: true,
      inputSchema: executePerpOrderInputSchema,
      execute: async ({ symbol, side, size, leverage, stopLossPrice, takeProfitPrice, thesis }) => {
        if (deps.perpsService === undefined) {
          return { ok: false, error: "Phoenix perpetual futures are not configured on this worker." };
        }

        const cleanSymbol = symbol.trim().toUpperCase();
        const sizeNum = Number(size);
        const orderbookRes = await deps.perpsService.getOrderbook(cleanSymbol);
        const referencePriceUsd = orderbookRes.ok ? extractReferencePrice(orderbookRes.value) : undefined;

        const riskCheck = await evaluatePerpRiskGuard({
          agent,
          symbol: cleanSymbol,
          side,
          size: sizeNum,
          leverage,
          stopLossPrice,
          takeProfitPrice,
          referencePriceUsd,
          cache: deps.cache,
        });

        if (!riskCheck.allowed) {
          return { ok: false, error: riskCheck.reason ?? "Blocked by agent perp risk guard." };
        }

        const registered = await ensurePhoenixTraderRegistered({
          agent,
          perpsService: deps.perpsService,
          walletGateway: deps.walletGateway,
        });

        if (!registered.ok) {
          return { ok: false, error: `Phoenix trader onboarding failed: ${registered.error}` };
        }

        // 1. Entry isolated market order
        const entryBuilt = await deps.perpsService.buildIsolatedMarketOrder({
          authority: agent.cdpWalletAddress,
          symbol: cleanSymbol,
          side,
          size,
          leverage,
          reduceOnly: false,
        });

        if (!entryBuilt.ok) {
          return { ok: false, error: entryBuilt.error.message };
        }

        const entryTxBase64 = extractSerializedTx(entryBuilt.value);

        if (entryTxBase64 === undefined) {
          return { ok: false, error: "Phoenix did not return a serialized entry transaction." };
        }

        const entrySigned = await deps.walletGateway.signTransaction({
          address: agent.cdpWalletAddress,
          unsignedTransactionBase64: entryTxBase64,
          idempotencyKey: Bun.randomUUIDv7(),
        });

        if (!entrySigned.ok) {
          return { ok: false, error: entrySigned.error.message };
        }

        const entryBroadcast = await deps.transactionBroadcaster.broadcastSignedTransaction(
          entrySigned.value,
        );

        if (!entryBroadcast.ok) {
          return { ok: false, error: entryBroadcast.error.message };
        }

        const entryTxSignature = entryBroadcast.value;
        const exitSide = side === "buy" ? "sell" : "buy";

        // 2. Mandatory on-chain Stop-Loss order on opposite side
        let stopLossTxSignature: string | null = null;
        let stopLossWarning: string | null = null;

        const slBuilt = await deps.perpsService.buildStopLossOrder({
          authority: agent.cdpWalletAddress,
          symbol: cleanSymbol,
          side: exitSide,
          triggerPrice: String(stopLossPrice),
          size,
        });

        if (slBuilt.ok) {
          const slTxBase64 = extractSerializedTx(slBuilt.value);

          if (slTxBase64 !== undefined) {
            const slSigned = await deps.walletGateway.signTransaction({
              address: agent.cdpWalletAddress,
              unsignedTransactionBase64: slTxBase64,
              idempotencyKey: Bun.randomUUIDv7(),
            });

            if (slSigned.ok) {
              const slCast = await deps.transactionBroadcaster.broadcastSignedTransaction(
                slSigned.value,
              );

              if (slCast.ok) {
                stopLossTxSignature = slCast.value;
              } else {
                stopLossWarning = slCast.error.message;
              }
            } else {
              stopLossWarning = slSigned.error.message;
            }
          }
        } else {
          stopLossWarning = slBuilt.error.message;
        }

        // 3. Mandatory on-chain reduce-only Take-Profit limit order on opposite side
        let takeProfitTxSignature: string | null = null;
        let takeProfitWarning: string | null = null;

        const tpBuilt = await deps.perpsService.buildIsolatedLimitOrder({
          authority: agent.cdpWalletAddress,
          symbol: cleanSymbol,
          side: exitSide,
          price: String(takeProfitPrice),
          size,
          reduceOnly: true,
        });

        if (tpBuilt.ok) {
          const tpTxBase64 = extractSerializedTx(tpBuilt.value);

          if (tpTxBase64 !== undefined) {
            const tpSigned = await deps.walletGateway.signTransaction({
              address: agent.cdpWalletAddress,
              unsignedTransactionBase64: tpTxBase64,
              idempotencyKey: Bun.randomUUIDv7(),
            });

            if (tpSigned.ok) {
              const tpCast = await deps.transactionBroadcaster.broadcastSignedTransaction(
                tpSigned.value,
              );

              if (tpCast.ok) {
                takeProfitTxSignature = tpCast.value;
              } else {
                takeProfitWarning = tpCast.error.message;
              }
            } else {
              takeProfitWarning = tpSigned.error.message;
            }
          }
        } else {
          takeProfitWarning = tpBuilt.error.message;
        }

        await recordPerpCooldown({ cache: deps.cache, agent, symbol: cleanSymbol });

        const directionLabel = side === "buy" ? "LONG" : "SHORT";
        const executedAt = deps.clock.nowDate().toISOString();

        const notionalUsd =
          referencePriceUsd !== undefined ? Number((sizeNum * referencePriceUsd).toFixed(2)) : null;

        const card: TxExecutedCardContract = {
          type: "tx_executed",
          actionKind: "order",
          title: `${directionLabel} ${size} ${cleanSymbol} (${String(leverage)}x · SL $${String(stopLossPrice)} / TP $${String(takeProfitPrice)})`,
          txSignature: entryTxSignature,
          status: "submitted",
          inputSymbol: "USDC",
          inputAmount: notionalUsd !== null ? String(notionalUsd) : size,
          outputSymbol: cleanSymbol,
          outputAmount: size,
          valueUsd: notionalUsd,
          slippageBps: null,
          protocol: "Phoenix Trade Perps",
          solscanUrl: `https://solscan.io/tx/${entryTxSignature}`,
          executedAt,
        };

        deps.onToolCardProduced?.(card);

        await deps.agentRepository.recordAction({
          id: Bun.randomUUIDv7(),
          agentId: agent.id,
          ownerWalletId: agent.ownerWalletId,
          actionType: side === "buy" ? "buy" : "sell",
          message: `Opened ${directionLabel} ${size} ${cleanSymbol} at ${String(leverage)}x (SL $${String(stopLossPrice)}, TP $${String(takeProfitPrice)}). Thesis: ${thesis}`,
          txSignature: entryTxSignature,
          metadata: {
            symbol: cleanSymbol,
            side,
            size,
            leverage,
            stopLossPrice,
            takeProfitPrice,
            referencePriceUsd: referencePriceUsd ?? null,
            stopLossTxSignature,
            takeProfitTxSignature,
            stopLossWarning,
            takeProfitWarning,
            thesis,
            card,
          },
        });

        return {
          ok: true,
          symbol: cleanSymbol,
          direction: directionLabel,
          entryTxSignature,
          stopLossTxSignature,
          takeProfitTxSignature,
          stopLossWarning,
          takeProfitWarning,
          card,
        };
      },
    }),

    closeAgentPerpPosition: tool({
      description:
        "Close an open Phoenix Trade perp position with a reduce-only market order and cancel any leftover resting SL/TP conditional orders.",
      strict: true,
      inputSchema: closePerpPositionInputSchema,
      execute: async ({ symbol, closingSide, size, cancelOrderIds, estimatedPnlUsd }) => {
        if (deps.perpsService === undefined) {
          return { ok: false, error: "Phoenix perpetual futures are not configured on this worker." };
        }

        const cleanSymbol = symbol.trim().toUpperCase();

        const built = await deps.perpsService.buildIsolatedMarketOrder({
          authority: agent.cdpWalletAddress,
          symbol: cleanSymbol,
          side: closingSide,
          size,
          reduceOnly: true,
        });

        if (!built.ok) {
          return { ok: false, error: built.error.message };
        }

        const txBase64 = extractSerializedTx(built.value);

        if (txBase64 === undefined) {
          return { ok: false, error: "Phoenix did not return a serialized close transaction." };
        }

        const signed = await deps.walletGateway.signTransaction({
          address: agent.cdpWalletAddress,
          unsignedTransactionBase64: txBase64,
          idempotencyKey: Bun.randomUUIDv7(),
        });

        if (!signed.ok) {
          return { ok: false, error: signed.error.message };
        }

        const broadcast = await deps.transactionBroadcaster.broadcastSignedTransaction(signed.value);

        if (!broadcast.ok) {
          return { ok: false, error: broadcast.error.message };
        }

        const txSignature = broadcast.value;
        const cancelledOrderIds: string[] = [];

        for (const orderId of cancelOrderIds) {
          const cancelBuilt = await deps.perpsService.buildCancelConditionalOrder({
            authority: agent.cdpWalletAddress,
            symbol: cleanSymbol,
            orderId,
          });

          if (!cancelBuilt.ok) {
            continue;
          }

          const cancelTxBase64 = extractSerializedTx(cancelBuilt.value);

          if (cancelTxBase64 === undefined) {
            continue;
          }

          const cancelSigned = await deps.walletGateway.signTransaction({
            address: agent.cdpWalletAddress,
            unsignedTransactionBase64: cancelTxBase64,
            idempotencyKey: Bun.randomUUIDv7(),
          });

          if (cancelSigned.ok) {
            const cancelCast = await deps.transactionBroadcaster.broadcastSignedTransaction(
              cancelSigned.value,
            );

            if (cancelCast.ok) {
              cancelledOrderIds.push(orderId);
            }
          }
        }

        const executedAt = deps.clock.nowDate().toISOString();

        const card: TxExecutedCardContract = {
          type: "tx_executed",
          actionKind: "order",
          title: `Closed ${size} ${cleanSymbol} Perp Position`,
          txSignature,
          status: "submitted",
          inputSymbol: cleanSymbol,
          inputAmount: size,
          outputSymbol: "USDC",
          outputAmount: null,
          valueUsd: estimatedPnlUsd,
          slippageBps: null,
          protocol: "Phoenix Trade Perps",
          solscanUrl: `https://solscan.io/tx/${txSignature}`,
          executedAt,
        };

        deps.onToolCardProduced?.(card);

        await deps.agentRepository.recordAction({
          id: Bun.randomUUIDv7(),
          agentId: agent.id,
          ownerWalletId: agent.ownerWalletId,
          actionType: "sell",
          message: `Closed ${size} ${cleanSymbol} perp position.`,
          txSignature,
          metadata: {
            symbol: cleanSymbol,
            size,
            cancelledOrderIds,
            estimatedPnlUsd,
            card,
          },
        });

        if (estimatedPnlUsd !== null && estimatedPnlUsd > 0 && deps.signalQueue !== undefined) {
          await deps.signalQueue.enqueue({
            signalId: Bun.randomUUIDv7(),
            agentId: agent.id,
            ownerWalletId: agent.ownerWalletId,
            type: "TRADE_POSTMORTEM",
            summary: `Profitable ${cleanSymbol} perp trade closed (+$${estimatedPnlUsd.toFixed(2)} USD). Investigate the macro/news/funding catalyst via web search and save the lesson in Relate.`,
            payload: {
              venue: "perps",
              symbol: cleanSymbol,
              txSignature,
              realizedPnlUsd: estimatedPnlUsd,
            },
            createdAtMs: deps.clock.nowMs(),
          });
        }

        return { ok: true, txSignature, cancelledOrderIds, card };
      },
    }),

    cancelAgentPerpOrder: tool({
      description:
        "Cancel a leftover Phoenix Trade conditional Stop-Loss or Take-Profit order (for example, after the opposite side filled and closed the position).",
      strict: true,
      inputSchema: cancelPerpOrderInputSchema,
      execute: async ({ symbol, orderId }) => {
        if (deps.perpsService === undefined) {
          return { ok: false, error: "Phoenix perpetual futures are not configured on this worker." };
        }

        const cleanSymbol = symbol.trim().toUpperCase();

        const built = await deps.perpsService.buildCancelConditionalOrder({
          authority: agent.cdpWalletAddress,
          symbol: cleanSymbol,
          orderId,
        });

        if (!built.ok) {
          return { ok: false, error: built.error.message };
        }

        const txBase64 = extractSerializedTx(built.value);

        if (txBase64 === undefined) {
          return { ok: false, error: "Phoenix did not return a serialized cancel transaction." };
        }

        const signed = await deps.walletGateway.signTransaction({
          address: agent.cdpWalletAddress,
          unsignedTransactionBase64: txBase64,
          idempotencyKey: Bun.randomUUIDv7(),
        });

        if (!signed.ok) {
          return { ok: false, error: signed.error.message };
        }

        const broadcast = await deps.transactionBroadcaster.broadcastSignedTransaction(signed.value);

        if (!broadcast.ok) {
          return { ok: false, error: broadcast.error.message };
        }

        return { ok: true, symbol: cleanSymbol, orderId, txSignature: broadcast.value };
      },
    }),
  };
}
