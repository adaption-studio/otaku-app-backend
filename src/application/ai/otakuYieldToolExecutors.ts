import {
  buildYieldOpportunitiesCard,
  buildYieldPositionsCard,
} from "@/application/ai/yieldCardMappers.ts";
import type { YieldApplicationService } from "@/application/yield/yieldUseCases.ts";
import type {
  AssistantTxProposal,
  CardLoadingContract,
  OtakuCardContract,
} from "@/domain/ai/schemas.ts";
import type { YieldActionPrepared } from "@/domain/yield/ports.ts";

export interface YieldToolExecutorDeps {
  readonly publicKey: string;
  readonly yieldService?: YieldApplicationService | undefined;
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
      | "yield_xyz_rpc"
      | undefined;
    readonly yieldMeta?:
      | {
          readonly transactionId: string;
          readonly actionId: string;
          readonly yieldId: string;
          readonly stepIndex: number;
          readonly totalSteps: number;
        }
      | undefined;
  }) => { readonly ok: true; readonly proposal: AssistantTxProposal } | { readonly ok: false; readonly error: string };
}

function emitOrderedYieldProposals(
  deps: YieldToolExecutorDeps,
  kind: "yield_enter" | "yield_exit" | "yield_manage",
  prepared: YieldActionPrepared,
  baseTitle: string,
): { readonly ok: true; readonly proposalIds: readonly string[] } | { readonly ok: false; readonly error: string } {
  const totalSteps = prepared.transactions.length;
  const proposalIds: string[] = [];

  for (let idx = 0; idx < totalSteps; idx += 1) {
    const step = prepared.transactions[idx];

    if (step === undefined) {
      continue;
    }

    const titlePrefix = totalSteps > 1 ? `[Step ${idx + 1}/${totalSteps}] ` : "";
    const advisoryTitle = `${titlePrefix}${step.title || baseTitle}`.slice(0, 120);

    const emitted = deps.emitProposal({
      kind,
      transactionBase64: step.unsignedTransactionBase64,
      advisoryTitle,
      submitMode: "yield_xyz_rpc",
      yieldMeta: {
        transactionId: step.id,
        actionId: prepared.actionId,
        yieldId: prepared.yieldId,
        stepIndex: idx,
        totalSteps,
      },
    });

    if (!emitted.ok) {
      return { ok: false, error: emitted.error };
    }

    proposalIds.push(emitted.proposal.id);
  }

  return { ok: true, proposalIds };
}

export function createOtakuYieldToolExecutors(deps: YieldToolExecutorDeps) {
  return {
    getSolanaYields: async ({
      type = null,
      token = null,
      limit = null,
    }: {
      readonly type?: "staking" | "restaking" | "lending" | "vault" | "liquid-staking" | null | undefined;
      readonly token?: string | null | undefined;
      readonly limit?: number | null | undefined;
    }) => {
      if (deps.yieldService === undefined) {
        return { ok: false, error: "Yield.xyz staking and earn service is not configured." };
      }

      deps.onCardLoading?.({
        cardType: "yield_opportunities",
        toolName: "getSolanaYields",
        label: "Fetching live Solana staking & earn yields...",
        status: "loading",
      });

      const resolvedLimit = Math.min(Math.max(limit ?? 8, 1), 12);

      const res = await deps.yieldService.listSolanaYields({
        type: type ?? undefined,
        token: token ?? undefined,
        limit: resolvedLimit,
      });

      if (!res.ok) {
        deps.onCardLoading?.({
          cardType: "yield_opportunities",
          toolName: "getSolanaYields",
          label: "Unable to load Solana yield opportunities",
          status: "error",
        });

        return { ok: false, error: res.error.message };
      }

      const filterParts: string[] = [];

      if (type !== null && type !== undefined) {
        filterParts.push(type);
      }

      if (token !== null && token !== undefined && token.trim().length > 0) {
        filterParts.push(token.trim().toUpperCase());
      }

      const card = buildYieldOpportunitiesCard(res.value, {
        title: "Solana Yield & Staking",
        subtitle: filterParts.length > 0 ? filterParts.join(" · ") : "Staking, Liquid Staking & DeFi Vaults",
      });

      deps.onPreliminaryCard?.(card);

      return {
        ok: true,
        count: card.opportunities.length,
        opportunities: card.opportunities,
        card,
      };
    },

    getYieldValidators: async ({
      yieldId,
      limit = null,
    }: {
      readonly yieldId: string;
      readonly limit?: number | null | undefined;
    }) => {
      if (deps.yieldService === undefined) {
        return { ok: false, error: "Yield.xyz staking and earn service is not configured." };
      }

      const res = await deps.yieldService.listValidators(yieldId, Math.min(Math.max(limit ?? 8, 1), 25));

      if (!res.ok) {
        return { ok: false, error: res.error.message };
      }

      return {
        ok: true,
        yieldId,
        count: res.value.length,
        validators: res.value,
      };
    },

    getMyYieldPositions: async ({
      yieldId = null,
    }: {
      readonly yieldId?: string | null | undefined;
    } = {}) => {
      if (deps.yieldService === undefined) {
        return { ok: false, error: "Yield.xyz staking and earn service is not configured." };
      }

      deps.onCardLoading?.({
        cardType: "yield_positions",
        toolName: "getMyYieldPositions",
        label: "Scanning Solana staking & earn positions...",
        status: "loading",
      });

      const res = await deps.yieldService.getWalletPositions({
        publicKey: deps.publicKey,
        yieldId: yieldId ?? undefined,
      });

      if (!res.ok) {
        deps.onCardLoading?.({
          cardType: "yield_positions",
          toolName: "getMyYieldPositions",
          label: "Unable to load yield positions",
          status: "error",
        });

        return { ok: false, error: res.error.message };
      }

      const card = buildYieldPositionsCard(deps.publicKey, res.value);
      deps.onPreliminaryCard?.(card);

      return {
        ok: true,
        count: card.positions.length,
        totalUsd: card.totalUsd,
        positions: card.positions,
        card,
      };
    },

    prepareEnterYield: async ({
      yieldId,
      amount,
      validatorAddress = null,
    }: {
      readonly yieldId: string;
      readonly amount: string;
      readonly validatorAddress?: string | null | undefined;
    }) => {
      if (deps.yieldService === undefined) {
        return { ok: false, error: "Yield.xyz staking and earn service is not configured." };
      }

      const quotaErr = await deps.enforcePrepareQuota();

      if (quotaErr !== undefined) {
        return { ok: false, error: quotaErr };
      }

      deps.onCardLoading?.({
        cardType: "yield_opportunities",
        toolName: "prepareEnterYield",
        label: "Building unsigned Solana staking transaction...",
        status: "loading",
      });

      const preparedRes = await deps.yieldService.prepareEnterYield({
        publicKey: deps.publicKey,
        yieldId,
        amount,
        validatorAddress: validatorAddress ?? undefined,
      });

      if (!preparedRes.ok) {
        deps.onCardLoading?.({
          cardType: "yield_opportunities",
          toolName: "prepareEnterYield",
          label: "Could not prepare yield deposit",
          status: "error",
        });

        return { ok: false, error: preparedRes.error.message };
      }

      const emitted = emitOrderedYieldProposals(
        deps,
        "yield_enter",
        preparedRes.value,
        `Stake ${amount} (${yieldId})`,
      );

      if (!emitted.ok) {
        return { ok: false, error: emitted.error };
      }

      return {
        ok: true,
        actionId: preparedRes.value.actionId,
        yieldId: preparedRes.value.yieldId,
        amount: preparedRes.value.amount ?? amount,
        totalSteps: preparedRes.value.transactions.length,
        proposalIds: emitted.proposalIds,
        requiresClientSignature: true,
        message: "Prepared unsigned Yield.xyz deposit transaction(s) for on-device Biometric review & signing.",
      };
    },

    prepareExitYield: async ({
      yieldId,
      amount = null,
      validatorAddress = null,
      useInstantExecution = null,
    }: {
      readonly yieldId: string;
      readonly amount?: string | null | undefined;
      readonly validatorAddress?: string | null | undefined;
      readonly useInstantExecution?: boolean | null | undefined;
    }) => {
      if (deps.yieldService === undefined) {
        return { ok: false, error: "Yield.xyz staking and earn service is not configured." };
      }

      const quotaErr = await deps.enforcePrepareQuota();

      if (quotaErr !== undefined) {
        return { ok: false, error: quotaErr };
      }

      deps.onCardLoading?.({
        cardType: "yield_positions",
        toolName: "prepareExitYield",
        label: "Building unsigned unstake / exit transaction...",
        status: "loading",
      });

      const preparedRes = await deps.yieldService.prepareExitYield({
        publicKey: deps.publicKey,
        yieldId,
        amount: amount ?? undefined,
        validatorAddress: validatorAddress ?? undefined,
        useInstantExecution: useInstantExecution ?? undefined,
      });

      if (!preparedRes.ok) {
        deps.onCardLoading?.({
          cardType: "yield_positions",
          toolName: "prepareExitYield",
          label: "Could not prepare yield exit",
          status: "error",
        });

        return { ok: false, error: preparedRes.error.message };
      }

      const emitted = emitOrderedYieldProposals(
        deps,
        "yield_exit",
        preparedRes.value,
        `Unstake ${amount ?? "position"} (${yieldId})`,
      );

      if (!emitted.ok) {
        return { ok: false, error: emitted.error };
      }

      return {
        ok: true,
        actionId: preparedRes.value.actionId,
        yieldId: preparedRes.value.yieldId,
        amount: preparedRes.value.amount ?? amount,
        totalSteps: preparedRes.value.transactions.length,
        proposalIds: emitted.proposalIds,
        requiresClientSignature: true,
        message: "Prepared unsigned Yield.xyz exit/unstake transaction(s) for on-device Biometric review & signing.",
      };
    },

    prepareManageYield: async ({
      yieldId,
      action,
      passthrough,
      amount = null,
    }: {
      readonly yieldId: string;
      readonly action: string;
      readonly passthrough: string;
      readonly amount?: string | null | undefined;
    }) => {
      if (deps.yieldService === undefined) {
        return { ok: false, error: "Yield.xyz staking and earn service is not configured." };
      }

      const quotaErr = await deps.enforcePrepareQuota();

      if (quotaErr !== undefined) {
        return { ok: false, error: quotaErr };
      }

      deps.onCardLoading?.({
        cardType: "yield_positions",
        toolName: "prepareManageYield",
        label: `Building unsigned ${action} transaction...`,
        status: "loading",
      });

      const preparedRes = await deps.yieldService.prepareManageYield({
        publicKey: deps.publicKey,
        yieldId,
        action,
        passthrough,
        amount: amount ?? undefined,
      });

      if (!preparedRes.ok) {
        deps.onCardLoading?.({
          cardType: "yield_positions",
          toolName: "prepareManageYield",
          label: `Could not prepare ${action} transaction`,
          status: "error",
        });

        return { ok: false, error: preparedRes.error.message };
      }

      const emitted = emitOrderedYieldProposals(
        deps,
        "yield_manage",
        preparedRes.value,
        `${action} (${yieldId})`,
      );

      if (!emitted.ok) {
        return { ok: false, error: emitted.error };
      }

      return {
        ok: true,
        actionId: preparedRes.value.actionId,
        yieldId: preparedRes.value.yieldId,
        action,
        totalSteps: preparedRes.value.transactions.length,
        proposalIds: emitted.proposalIds,
        requiresClientSignature: true,
        message: `Prepared unsigned Yield.xyz ${action} transaction(s) for on-device Biometric review & signing.`,
      };
    },
  };
}
