import { tool } from "ai";
import { z } from "zod";

import { evaluateSwapRiskGuard } from "@/application/agents/agentRiskGuard.ts";
import type { PortfolioApplicationService } from "@/application/portfolio/portfolioUseCases.ts";
import type { TriggerOrderApplicationService } from "@/application/trigger/triggerUseCases.ts";
import type {
  AgentRepository,
  AgentWalletGateway,
  AutonomousAgent,
} from "@/domain/agents/ports.ts";
import type { SolanaTransferBuilder, TokenIntelligenceGateway } from "@/domain/ai/ports.ts";
import type { TxExecutedCardContract } from "@/domain/ai/schemas.ts";
import type { TokenPriceGateway } from "@/domain/portfolio/ports.ts";
import type { Clock, KeyValueCache } from "@/domain/shared/ports.ts";
import {
  parseDecimalToBaseUnits,
  SOL_MINT_ADDRESS,
} from "@/infrastructure/solana/solanaTransferBuilder.ts";
import { decodeSolanaPublicKey } from "@/security/base58.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const USDC_MINT_ADDRESS = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const createAgentLimitOrderInputSchema = z.object({
  orderKind: z.enum(["single", "oco"]).describe("Use 'single' for one price target or 'oco' for linked Take-Profit + Stop-Loss."),
  inputMint: z.string().trim().min(32).max(48).describe("Token mint being deposited/sold."),
  outputMint: z.string().trim().min(32).max(48).describe("Token mint received when triggered."),
  amountDecimal: z.string().trim().regex(/^(?:0|[1-9]\d*)(?:\.\d+)?$/u).describe("Human-readable input amount."),
  triggerMint: z.string().trim().min(32).max(48).describe("Mint whose USD price triggers execution."),
  triggerCondition: z.enum(["above", "below"]).nullable().describe("Required for 'single' orders ('above' or 'below'), or null."),
  triggerPriceUsd: z.number().positive().nullable().describe("Target trigger USD price for 'single' orders, or null."),
  tpPriceUsd: z.number().positive().nullable().describe("Take-profit USD price for 'oco' orders, or null."),
  slPriceUsd: z.number().positive().nullable().describe("Stop-loss USD price for 'oco' orders, or null."),
  slippageBps: z.number().int().min(10).max(500).describe("Slippage tolerance in bps (10-500)."),
  expiresInDays: z.number().int().min(1).max(30).describe("Order expiration window in days (1-30)."),
});

const listAgentLimitOrdersInputSchema = z.object({
  state: z.enum(["active", "past"]).describe("Whether to list 'active' or 'past' Trigger V2 orders."),
});

const cancelAgentLimitOrderInputSchema = z.object({
  orderId: z.string().trim().min(6).max(96).describe("Jupiter Trigger V2 order ID to cancel."),
});

const createAgentDcaOrderInputSchema = z.object({
  inputMint: z.string().trim().min(32).max(48).describe("Input token mint deposited for DCA."),
  outputMint: z.string().trim().min(32).max(48).describe("Target token mint accumulated each round."),
  amountDecimal: z.string().trim().regex(/^(?:0|[1-9]\d*)(?:\.\d+)?$/u).describe("Total human-readable deposit amount."),
  orderCount: z.number().int().min(2).max(100).describe("Number of recurring DCA rounds (>= 2)."),
  intervalSeconds: z.number().int().min(60).max(2_592_000).describe("Seconds between DCA executions (>= 60)."),
});

export interface AgentTriggerToolsDependencies {
  readonly agent: AutonomousAgent;
  readonly agentRepository: AgentRepository;
  readonly walletGateway: AgentWalletGateway;
  readonly portfolioService: PortfolioApplicationService;
  readonly tokenIntelligence: TokenIntelligenceGateway;
  readonly triggerService?: TriggerOrderApplicationService | undefined;
  readonly transferBuilder?: SolanaTransferBuilder | undefined;
  readonly pricePool?: TokenPriceGateway | undefined;
  readonly cache?: KeyValueCache | undefined;
  readonly onToolCardProduced?: ((card: TxExecutedCardContract) => void) | undefined;
  readonly clock: Clock;
}

async function resolveTriggerBaseUnits(
  inputMint: string,
  amountDecimal: string,
  transferBuilder?: SolanaTransferBuilder,
): Promise<Result<string, AppError>> {
  if (transferBuilder !== undefined) {
    const meta = await transferBuilder.getMintMetadata(inputMint);

    if (!meta.ok) {
      return meta;
    }

    const units = parseDecimalToBaseUnits(amountDecimal, meta.value.decimals);

    return units.ok ? ok(units.value.toString()) : units;
  }

  if (inputMint === SOL_MINT_ADDRESS) {
    const units = parseDecimalToBaseUnits(amountDecimal, 9);

    return units.ok ? ok(units.value.toString()) : units;
  }

  if (inputMint === USDC_MINT_ADDRESS) {
    const units = parseDecimalToBaseUnits(amountDecimal, 6);

    return units.ok ? ok(units.value.toString()) : units;
  }

  return err(AppError.validation("Decimal conversion requires RPC mint metadata for this token."));
}

async function ensureAgentTriggerSession(
  triggerService: TriggerOrderApplicationService,
  walletGateway: AgentWalletGateway,
  agent: AutonomousAgent,
): Promise<Result<true, AppError>> {
  const walletId = `agent:${agent.id}`;
  const status = await triggerService.getSessionStatus(walletId);

  if (status.connected) {
    return ok(true);
  }

  const challenge = await triggerService.requestAuthChallenge(agent.cdpWalletAddress);

  if (!challenge.ok) {
    return challenge;
  }

  const signed = await walletGateway.signMessage({
    address: agent.cdpWalletAddress,
    message: challenge.value.challenge,
    idempotencyKey: Bun.randomUUIDv7(),
  });

  if (!signed.ok) {
    return signed;
  }

  const verified = await triggerService.verifyAuthChallenge({
    walletId,
    publicKey: agent.cdpWalletAddress,
    signature: signed.value,
  });

  if (!verified.ok) {
    return verified;
  }

  return ok(true);
}

export function createAgentTriggerTools(deps: AgentTriggerToolsDependencies) {
  const { agent } = deps;
  const walletId = `agent:${agent.id}`;

  return {
    createAgentLimitOrder: tool({
      description:
        "Create and sign a real on-chain Jupiter Trigger V2 Limit, Take-Profit, Stop-Loss, or OCO order using the agent's Coinbase CDP wallet.",
      strict: true,
      inputSchema: createAgentLimitOrderInputSchema,
      execute: async (args) => {
        if (deps.triggerService === undefined) {
          return { ok: false, error: "Jupiter Trigger V2 is not configured on this worker." };
        }

        const cleanInput = args.inputMint.trim();
        const cleanOutput = args.outputMint.trim();

        const riskCheck = await evaluateSwapRiskGuard({
          agent,
          inputMint: cleanInput,
          outputMint: cleanOutput,
          amountDecimal: args.amountDecimal,
          tokenIntelligence: deps.tokenIntelligence,
          portfolioService: deps.portfolioService,
          pricePool: deps.pricePool,
          cache: deps.cache,
        });

        if (!riskCheck.allowed) {
          return { ok: false, error: riskCheck.reason ?? "Blocked by agent risk policy." };
        }

        const baseUnits = await resolveTriggerBaseUnits(
          cleanInput,
          args.amountDecimal,
          deps.transferBuilder,
        );

        if (!baseUnits.ok) {
          return { ok: false, error: baseUnits.error.message };
        }

        const auth = await ensureAgentTriggerSession(
          deps.triggerService,
          deps.walletGateway,
          agent,
        );

        if (!auth.ok) {
          return { ok: false, error: auth.error.message };
        }

        const prepared = await deps.triggerService.prepareCreateLimitOrder({
          walletId,
          publicKey: agent.cdpWalletAddress,
          orderKind: args.orderKind,
          inputMint: cleanInput,
          outputMint: cleanOutput,
          inputAmountBaseUnits: baseUnits.value,
          triggerMint: args.triggerMint.trim(),
          triggerCondition: args.triggerCondition ?? undefined,
          triggerPriceUsd: args.triggerPriceUsd ?? undefined,
          tpPriceUsd: args.tpPriceUsd ?? undefined,
          slPriceUsd: args.slPriceUsd ?? undefined,
          slippageBps: args.slippageBps,
          expiresInDays: args.expiresInDays,
        });

        if (!prepared.ok) {
          return { ok: false, error: prepared.error.message };
        }

        const signed = await deps.walletGateway.signTransaction({
          address: agent.cdpWalletAddress,
          unsignedTransactionBase64: prepared.value.transactionBase64,
          idempotencyKey: Bun.randomUUIDv7(),
        });

        if (!signed.ok) {
          return { ok: false, error: signed.error.message };
        }

        const confirmed = await deps.triggerService.confirmCreateLimitOrder({
          walletId,
          publicKey: agent.cdpWalletAddress,
          depositRequestId: prepared.value.depositRequestId,
          depositSignedTx: signed.value,
        });

        if (!confirmed.ok) {
          return { ok: false, error: confirmed.error.message };
        }

        const card: TxExecutedCardContract = {
          type: "tx_executed",
          actionKind: "order",
          title: `Placed ${args.orderKind.toUpperCase()} Order (${args.amountDecimal})`,
          txSignature: confirmed.value.txSignature,
          status: "submitted",
          inputSymbol: cleanInput === SOL_MINT_ADDRESS ? "SOL" : cleanInput.slice(0, 6),
          inputAmount: args.amountDecimal,
          outputSymbol: cleanOutput === SOL_MINT_ADDRESS ? "SOL" : cleanOutput.slice(0, 6),
          outputAmount: null,
          valueUsd: null,
          slippageBps: args.slippageBps,
          protocol: "Jupiter Trigger V2",
          solscanUrl: `https://solscan.io/tx/${confirmed.value.txSignature}`,
          executedAt: deps.clock.nowDate().toISOString(),
        };

        deps.onToolCardProduced?.(card);

        await deps.agentRepository.recordAction({
          id: Bun.randomUUIDv7(),
          agentId: agent.id,
          ownerWalletId: agent.ownerWalletId,
          actionType: "swap",
          message: `Created Jupiter Trigger V2 ${args.orderKind} order (${confirmed.value.id}).`,
          txSignature: confirmed.value.txSignature,
          metadata: {
            orderId: confirmed.value.id,
            orderKind: args.orderKind,
            inputMint: cleanInput,
            outputMint: cleanOutput,
            card,
          },
        });

        return { ok: true, orderId: confirmed.value.id, txSignature: confirmed.value.txSignature, card };
      },
    }),

    listAgentLimitOrders: tool({
      description: "List this autonomous agent's active or past Jupiter Trigger V2 limit/TP/SL orders.",
      strict: true,
      inputSchema: listAgentLimitOrdersInputSchema,
      execute: async ({ state }) => {
        if (deps.triggerService === undefined) {
          return { ok: false, error: "Jupiter Trigger V2 is not configured on this worker." };
        }

        const auth = await ensureAgentTriggerSession(
          deps.triggerService,
          deps.walletGateway,
          agent,
        );

        if (!auth.ok) {
          return { ok: false, error: auth.error.message };
        }

        const listed = await deps.triggerService.listLimitOrders({
          walletId,
          publicKey: agent.cdpWalletAddress,
          state,
          limit: 20,
        });

        if (!listed.ok) {
          return { ok: false, error: listed.error.message };
        }

        return { ok: true, orders: listed.value };
      },
    }),

    cancelAgentLimitOrder: tool({
      description: "Cancel an active Jupiter Trigger V2 limit/TP/SL order belonging to this agent.",
      strict: true,
      inputSchema: cancelAgentLimitOrderInputSchema,
      execute: async ({ orderId }) => {
        if (deps.triggerService === undefined) {
          return { ok: false, error: "Jupiter Trigger V2 is not configured on this worker." };
        }

        const auth = await ensureAgentTriggerSession(
          deps.triggerService,
          deps.walletGateway,
          agent,
        );

        if (!auth.ok) {
          return { ok: false, error: auth.error.message };
        }

        const prepared = await deps.triggerService.prepareCancelLimitOrder({
          walletId,
          publicKey: agent.cdpWalletAddress,
          orderId,
        });

        if (!prepared.ok) {
          return { ok: false, error: prepared.error.message };
        }

        const signed = await deps.walletGateway.signTransaction({
          address: agent.cdpWalletAddress,
          unsignedTransactionBase64: prepared.value.transactionBase64,
          idempotencyKey: Bun.randomUUIDv7(),
        });

        if (!signed.ok) {
          return { ok: false, error: signed.error.message };
        }

        const confirmed = await deps.triggerService.confirmCancelLimitOrder({
          walletId,
          publicKey: agent.cdpWalletAddress,
          orderId: prepared.value.orderId,
          cancelRequestId: prepared.value.cancelRequestId,
          signedTransaction: signed.value,
        });

        if (!confirmed.ok) {
          return { ok: false, error: confirmed.error.message };
        }

        return { ok: true, orderId: confirmed.value.id, txSignature: confirmed.value.txSignature };
      },
    }),

    createAgentDcaOrder: tool({
      description:
        "Create and sign an automated on-chain Jupiter Trigger V2 DCA schedule using the agent's CDP wallet.",
      strict: true,
      inputSchema: createAgentDcaOrderInputSchema,
      execute: async ({ inputMint, outputMint, amountDecimal, orderCount, intervalSeconds }) => {
        if (deps.triggerService === undefined) {
          return { ok: false, error: "Jupiter Trigger V2 is not configured on this worker." };
        }

        const cleanInput = inputMint.trim();
        const cleanOutput = outputMint.trim();

        if (!decodeSolanaPublicKey(cleanInput).ok || !decodeSolanaPublicKey(cleanOutput).ok) {
          return { ok: false, error: "Invalid Solana mint address." };
        }

        const baseUnits = await resolveTriggerBaseUnits(
          cleanInput,
          amountDecimal,
          deps.transferBuilder,
        );

        if (!baseUnits.ok) {
          return { ok: false, error: baseUnits.error.message };
        }

        const auth = await ensureAgentTriggerSession(
          deps.triggerService,
          deps.walletGateway,
          agent,
        );

        if (!auth.ok) {
          return { ok: false, error: auth.error.message };
        }

        const prepared = await deps.triggerService.prepareCreateDcaOrder({
          walletId,
          publicKey: agent.cdpWalletAddress,
          inputMint: cleanInput,
          outputMint: cleanOutput,
          inputAmountBaseUnits: baseUnits.value,
          orderCount,
          intervalSeconds,
        });

        if (!prepared.ok) {
          return { ok: false, error: prepared.error.message };
        }

        const signed = await deps.walletGateway.signTransaction({
          address: agent.cdpWalletAddress,
          unsignedTransactionBase64: prepared.value.transactionBase64,
          idempotencyKey: Bun.randomUUIDv7(),
        });

        if (!signed.ok) {
          return { ok: false, error: signed.error.message };
        }

        const confirmed = await deps.triggerService.confirmCreateDcaOrder({
          walletId,
          publicKey: agent.cdpWalletAddress,
          depositRequestId: prepared.value.depositRequestId,
          depositSignedTx: signed.value,
        });

        if (!confirmed.ok) {
          return { ok: false, error: confirmed.error.message };
        }

        return { ok: true, orderId: confirmed.value.id, txSignature: confirmed.value.txSignature };
      },
    }),
  };
}
