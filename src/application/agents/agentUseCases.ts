import type {
  AgentActionRecord,
  AgentRepository,
  AgentSignalJob,
  AgentSignalQueue,
  AgentSignalType,
  AgentWalletGateway,
  AutonomousAgent,
} from "@/domain/agents/ports.ts";
import type {
  AgentMemoryGraphRepository,
  SolanaTransferBuilder,
} from "@/domain/ai/ports.ts";
import {
  otakuCardSchema,
  type OtakuCardContract,
  type TxExecutedCardContract,
} from "@/domain/ai/schemas.ts";
import type { Clock } from "@/domain/shared/ports.ts";
import type { SignedTransactionBroadcaster, WalletEventPublisher } from "@/domain/swap/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { SOL_MINT_ADDRESS } from "@/infrastructure/solana/solanaTransferBuilder.ts";
import { decodeSolanaPublicKey } from "@/security/base58.ts";
import { AppError } from "@/shared/errors.ts";
import type { JsonObject } from "@/shared/json.ts";
import { err, none, ok, some, type Option, type Result } from "@/shared/result.ts";

const MAX_AGENTS_PER_OWNER = 10;

const MAX_WATCH_WALLETS = 10;

const MAX_WATCH_TWITTER = 10;

const DEFAULT_AI_MODEL = "gpt-5.2";

const TWITTER_HANDLE_PATTERN = /^[A-Za-z0-9_]{1,30}$/u;

export interface AgentApplicationDependencies {
  readonly agentRepository: AgentRepository;
  readonly walletGateway: AgentWalletGateway;
  readonly signalQueue: AgentSignalQueue;
  readonly transferBuilder?: SolanaTransferBuilder | undefined;
  readonly transactionBroadcaster?: SignedTransactionBroadcaster | undefined;
  readonly memoryGraph?: AgentMemoryGraphRepository | undefined;
  readonly onAddressesChanged?: (() => void) | undefined;
  readonly eventPublisher?: WalletEventPublisher | undefined;
  readonly clock: Clock;
  readonly logger: Logger;
}

export interface AgentSummaryDto {
  readonly id: string;
  readonly name: string;
  readonly walletAddress: string;
  readonly status: string;
  readonly createdAt: string;
  readonly deploymentUiLabel: string;
}

export interface AgentConfigDto {
  readonly agent_id: string;
  readonly agent_name: string;
  readonly system_instruction: string;
  readonly wallet_address: string;
  readonly watch_wallets: readonly string[];
  readonly watch_twitter: readonly string[];
  readonly deployment_status: string;
  readonly deployment_ui_label: string;
  readonly task_config: JsonObject;
  readonly ai_model: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly last_active_at: string | undefined;
}

export interface AgentActionDto {
  readonly id: string;
  readonly type: string;
  readonly message: string;
  readonly timestamp: string;
  readonly txSignature: string | undefined;
  readonly metadata: JsonObject;
  readonly card: OtakuCardContract | undefined;
}

export interface CreateAgentCommand {
  readonly ownerWalletId: string;
  readonly ownerPublicKey: string;
  readonly agentName: string;
  readonly systemInstruction: string;
  readonly watchWallets: readonly string[];
  readonly watchTwitter: readonly string[];
  readonly taskConfig?: JsonObject | undefined;
}

export interface SignalAgentCommand {
  readonly agentId: string;
  readonly ownerWalletId: string;
  readonly signalType: "STOP" | "RESUME" | "USER_MESSAGE" | "MANUAL_PROMPT" | "CORRECTION";
  readonly message?: string | undefined;
  readonly payload?: JsonObject | undefined;
}

export interface WithdrawFromAgentCommand {
  readonly agentId: string;
  readonly ownerWalletId: string;
  readonly ownerPublicKey: string;
  readonly mint?: string | undefined;
  readonly amountDecimal: string;
}

export interface WithdrawFromAgentOutcome {
  readonly txSignature: string;
  readonly recipient: string;
  readonly mint: string;
  readonly amountDecimal: string;
}

export interface AgentWebhookNotice {
  readonly signature: string;
  readonly touchedAddresses: readonly string[];
  readonly transactionType?: string | undefined;
  readonly description?: string | undefined;
}

export interface AgentWebhookFanoutSummary {
  readonly matchedAgents: number;
  readonly enqueuedSignals: number;
}

function toAgentSummaryDto(agent: AutonomousAgent): AgentSummaryDto {
  return {
    id: agent.id,
    name: agent.name,
    walletAddress: agent.cdpWalletAddress,
    status: agent.status,
    createdAt: agent.createdAt,
    deploymentUiLabel: agent.deploymentUiLabel,
  };
}

function toAgentConfigDto(agent: AutonomousAgent): AgentConfigDto {
  return {
    agent_id: agent.id,
    agent_name: agent.name,
    system_instruction: agent.systemInstruction,
    wallet_address: agent.cdpWalletAddress,
    watch_wallets: agent.watchWallets,
    watch_twitter: agent.watchTwitter,
    deployment_status: agent.status,
    deployment_ui_label: agent.deploymentUiLabel,
    task_config: agent.taskConfig,
    ai_model: agent.aiModel,
    created_at: agent.createdAt,
    updated_at: agent.updatedAt,
    last_active_at: agent.lastActiveAt,
  };
}

function toAgentActionDto(record: AgentActionRecord): AgentActionDto {
  const parsedCard = otakuCardSchema.safeParse(record.metadata["card"]);

  return {
    id: record.id,
    type: record.actionType,
    message: record.message,
    timestamp: record.createdAt,
    txSignature: record.txSignature,
    metadata: record.metadata,
    card: parsedCard.success ? parsedCard.data : undefined,
  };
}

function normalizeWatchWallets(raw: readonly string[]): Result<readonly string[], AppError> {
  if (raw.length > MAX_WATCH_WALLETS) {
    return err(
      AppError.validation(`A maximum of ${String(MAX_WATCH_WALLETS)} watched wallets is allowed.`),
    );
  }

  const unique = new Set<string>();

  for (const item of raw) {
    const trimmed = item.trim();

    if (trimmed.length === 0) {
      continue;
    }

    const decoded = decodeSolanaPublicKey(trimmed);

    if (!decoded.ok) {
      return err(AppError.validation(`Invalid watched Solana wallet address: ${trimmed}`));
    }

    unique.add(trimmed);
  }

  return ok([...unique]);
}

function normalizeWatchTwitter(raw: readonly string[]): Result<readonly string[], AppError> {
  if (raw.length > MAX_WATCH_TWITTER) {
    return err(
      AppError.validation(`A maximum of ${String(MAX_WATCH_TWITTER)} X handles is allowed.`),
    );
  }

  const unique = new Set<string>();

  for (const item of raw) {
    const normalized = item.trim().replace(/^@+/u, "");

    if (normalized.length === 0) {
      continue;
    }

    if (!TWITTER_HANDLE_PATTERN.test(normalized)) {
      return err(AppError.validation(`Invalid X handle format: ${normalized}`));
    }

    unique.add(normalized);
  }

  return ok([...unique]);
}

export class AgentApplicationService {
  readonly #deps: AgentApplicationDependencies;

  constructor(deps: AgentApplicationDependencies) {
    this.#deps = deps;
  }

  async createAgent(command: CreateAgentCommand): Promise<Result<AgentSummaryDto, AppError>> {
    const ownerKeyCheck = decodeSolanaPublicKey(command.ownerPublicKey);

    if (!ownerKeyCheck.ok) {
      return err(AppError.validation("Invalid owner wallet public key."));
    }

    const name = command.agentName.trim();
    const systemInstruction = command.systemInstruction.trim();

    if (name.length === 0 || name.length > 64) {
      return err(AppError.validation("Agent name must be between 1 and 64 characters."));
    }

    if (systemInstruction.length === 0 || systemInstruction.length > 8000) {
      return err(
        AppError.validation("System instruction must be between 1 and 8000 characters."),
      );
    }

    const walletsResult = normalizeWatchWallets(command.watchWallets);

    if (!walletsResult.ok) {
      return walletsResult;
    }

    const twitterResult = normalizeWatchTwitter(command.watchTwitter);

    if (!twitterResult.ok) {
      return twitterResult;
    }

    const existingAgents = await this.#deps.agentRepository.listByOwner(command.ownerWalletId);

    if (existingAgents.length >= MAX_AGENTS_PER_OWNER) {
      return err(
        AppError.conflict(
          `Maximum limit of ${String(MAX_AGENTS_PER_OWNER)} deployed agents reached. Delete an existing agent before deploying a new one.`,
        ),
      );
    }

    const agentId = Bun.randomUUIDv7();

    const provisioned = await this.#deps.walletGateway.provisionWallet({
      agentId,
      ownerPublicKey: command.ownerPublicKey,
      agentName: name,
    });

    if (!provisioned.ok) {
      return provisioned;
    }

    const created = await this.#deps.agentRepository.create({
      id: agentId,
      ownerWalletId: command.ownerWalletId,
      ownerPublicKey: command.ownerPublicKey,
      name,
      systemInstruction,
      cdpWalletId: provisioned.value.cdpWalletId,
      cdpWalletAddress: provisioned.value.walletAddress,
      status: "active",
      deploymentUiLabel: "Online",
      watchWallets: walletsResult.value,
      watchTwitter: twitterResult.value,
      taskConfig: command.taskConfig ?? {},
      aiModel: DEFAULT_AI_MODEL,
    });

    await this.#deps.agentRepository.recordAction({
      id: Bun.randomUUIDv7(),
      agentId: created.id,
      ownerWalletId: created.ownerWalletId,
      actionType: "lifecycle",
      message: `Agent wallet ${created.cdpWalletAddress} provisioned and online.`,
      metadata: {
        walletAddress: created.cdpWalletAddress,
        watchWalletsCount: created.watchWallets.length,
        watchTwitterCount: created.watchTwitter.length,
      },
    });

    await this.#deps.signalQueue.enqueue({
      signalId: Bun.randomUUIDv7(),
      agentId: created.id,
      ownerWalletId: created.ownerWalletId,
      type: "AGENT_BOOT",
      summary: "Agent booted. Inspect wallet state and prepare for owner instructions.",
      payload: {
        watchWallets: [...created.watchWallets],
        watchTwitter: [...created.watchTwitter],
      },
      createdAtMs: this.#deps.clock.nowMs(),
    });

    this.#deps.onAddressesChanged?.();

    this.#deps.logger.info({
      event: "agent.deployed",
      detail: `walletId=${created.ownerWalletId} agentId=${created.id}`,
    });

    return ok(toAgentSummaryDto(created));
  }

  async listAgents(ownerWalletId: string): Promise<readonly AgentSummaryDto[]> {
    const agents = await this.#deps.agentRepository.listByOwner(ownerWalletId);
    const summaries: AgentSummaryDto[] = [];

    for (const agent of agents) {
      summaries.push(toAgentSummaryDto(agent));
    }

    return summaries;
  }

  async getAgentConfig(
    agentId: string,
    ownerWalletId: string,
  ): Promise<Result<AgentConfigDto, AppError>> {
    const found = await this.#deps.agentRepository.findByIdForOwner(agentId, ownerWalletId);

    if (!found.present) {
      return err(AppError.notFound("Agent not found."));
    }

    return ok(toAgentConfigDto(found.value));
  }

  async getAgentActions(
    agentId: string,
    ownerWalletId: string,
    limit: number,
  ): Promise<Result<readonly AgentActionDto[], AppError>> {
    const found = await this.#deps.agentRepository.findByIdForOwner(agentId, ownerWalletId);

    if (!found.present) {
      return err(AppError.notFound("Agent not found."));
    }

    const boundedLimit = Math.max(1, Math.min(200, Math.floor(limit)));

    const records = await this.#deps.agentRepository.listActionsForOwner(
      agentId,
      ownerWalletId,
      boundedLimit,
    );

    const dtos: AgentActionDto[] = [];

    for (const record of records) {
      dtos.push(toAgentActionDto(record));
    }

    return ok(dtos);
  }

  async signalAgent(
    command: SignalAgentCommand,
  ): Promise<Result<{ readonly accepted: true; readonly signalId: string }, AppError>> {
    const found = await this.#deps.agentRepository.findByIdForOwner(
      command.agentId,
      command.ownerWalletId,
    );

    if (!found.present) {
      return err(AppError.notFound("Agent not found."));
    }

    const agent = found.value;

    if (command.signalType === "STOP") {
      await this.#deps.agentRepository.updateStatus({
        agentId: agent.id,
        ownerWalletId: agent.ownerWalletId,
        status: "stopped",
        deploymentUiLabel: "Paused",
      });

      const signalId = Bun.randomUUIDv7();

      await this.#deps.agentRepository.recordAction({
        id: Bun.randomUUIDv7(),
        agentId: agent.id,
        ownerWalletId: agent.ownerWalletId,
        actionType: "lifecycle",
        message: "Agent paused by owner.",
        metadata: { signalId, signalType: "STOP" },
      });

      return ok({ accepted: true, signalId });
    }

    if (command.signalType === "RESUME") {
      await this.#deps.agentRepository.updateStatus({
        agentId: agent.id,
        ownerWalletId: agent.ownerWalletId,
        status: "active",
        deploymentUiLabel: "Online",
      });

      const signalId = Bun.randomUUIDv7();

      await this.#deps.agentRepository.recordAction({
        id: Bun.randomUUIDv7(),
        agentId: agent.id,
        ownerWalletId: agent.ownerWalletId,
        actionType: "lifecycle",
        message: "Agent resumed by owner.",
        metadata: { signalId, signalType: "RESUME" },
      });

      await this.#deps.signalQueue.enqueue({
        signalId,
        agentId: agent.id,
        ownerWalletId: agent.ownerWalletId,
        type: "RESUME",
        summary: "Owner resumed autonomous monitoring.",
        payload: command.payload ?? {},
        createdAtMs: this.#deps.clock.nowMs(),
      });

      return ok({ accepted: true, signalId });
    }

    if (agent.status !== "active") {
      return err(AppError.conflict("Agent is paused. Resume the agent before sending instructions."));
    }

    const trimmedMessage = (command.message ?? "").trim();

    if (trimmedMessage.length === 0 || trimmedMessage.length > 4000) {
      return err(AppError.validation("Signal message must be between 1 and 4000 characters."));
    }

    const signalId = Bun.randomUUIDv7();
    const signalType: AgentSignalType = command.signalType;

    await this.#deps.agentRepository.recordAction({
      id: Bun.randomUUIDv7(),
      agentId: agent.id,
      ownerWalletId: agent.ownerWalletId,
      actionType: "signal",
      message: `${signalType}: ${trimmedMessage}`,
      metadata: { signalId, signalType },
    });

    await this.#deps.signalQueue.enqueue({
      signalId,
      agentId: agent.id,
      ownerWalletId: agent.ownerWalletId,
      type: signalType,
      summary: trimmedMessage,
      payload: command.payload ?? {},
      createdAtMs: this.#deps.clock.nowMs(),
    });

    return ok({ accepted: true, signalId });
  }

  async withdrawToOwner(
    command: WithdrawFromAgentCommand,
  ): Promise<Result<WithdrawFromAgentOutcome, AppError>> {
    if (
      this.#deps.transferBuilder === undefined ||
      this.#deps.transactionBroadcaster === undefined
    ) {
      return err(AppError.upstream("Solana transfer execution is not configured for agents."));
    }

    const found = await this.#deps.agentRepository.findByIdForOwner(
      command.agentId,
      command.ownerWalletId,
    );

    if (!found.present) {
      return err(AppError.notFound("Agent not found."));
    }

    const agent = found.value;

    // Security invariant: funds can ONLY be withdrawn back to the verified JWT owner's public key.
    if (agent.ownerPublicKey !== command.ownerPublicKey) {
      return err(AppError.forbidden("Authenticated wallet does not match agent owner."));
    }

    const requestedMint = command.mint?.trim();

    const normalizedMint =
      requestedMint === undefined || requestedMint.length === 0 || requestedMint === SOL_MINT_ADDRESS
        ? null
        : requestedMint;

    const builtTx = await this.#deps.transferBuilder.buildUnsignedTransfer({
      fromPublicKey: agent.cdpWalletAddress,
      recipientPublicKey: command.ownerPublicKey,
      mint: normalizedMint,
      amountDecimal: command.amountDecimal.trim(),
    });

    if (!builtTx.ok) {
      return builtTx;
    }

    const signed = await this.#deps.walletGateway.signTransaction({
      address: agent.cdpWalletAddress,
      unsignedTransactionBase64: builtTx.value.transactionBase64,
      idempotencyKey: Bun.randomUUIDv7(),
    });

    if (!signed.ok) {
      return signed;
    }

    const broadcast = await this.#deps.transactionBroadcaster.broadcastSignedTransaction(
      signed.value,
    );

    if (!broadcast.ok) {
      return broadcast;
    }

    const resolvedMint = normalizedMint ?? SOL_MINT_ADDRESS;
    const symbolLabel = resolvedMint === SOL_MINT_ADDRESS ? "SOL" : resolvedMint.slice(0, 6);
    const txSignature = broadcast.value;

    const withdrawCard: TxExecutedCardContract = {
      type: "tx_executed",
      actionKind: "withdraw",
      title: `Withdrew ${command.amountDecimal.trim()} ${symbolLabel} to Owner`,
      txSignature,
      status: "submitted",
      inputSymbol: symbolLabel,
      inputAmount: command.amountDecimal.trim(),
      outputSymbol: null,
      outputAmount: null,
      valueUsd: null,
      slippageBps: null,
      protocol: normalizedMint === null ? "Solana SystemProgram" : "Solana SPL Token",
      solscanUrl: `https://solscan.io/tx/${txSignature}`,
      executedAt: this.#deps.clock.nowDate().toISOString(),
    };

    await this.#deps.agentRepository.recordAction({
      id: Bun.randomUUIDv7(),
      agentId: agent.id,
      ownerWalletId: agent.ownerWalletId,
      actionType: "withdraw",
      message: `Withdrew ${command.amountDecimal.trim()} (${normalizedMint === null ? "SOL" : resolvedMint}) to owner wallet ${command.ownerPublicKey}.`,
      txSignature,
      metadata: {
        recipient: command.ownerPublicKey,
        mint: resolvedMint,
        amountDecimal: command.amountDecimal.trim(),
        card: withdrawCard,
      },
    });

    this.#deps.eventPublisher?.publishPortfolioInvalidation(
      agent.ownerWalletId,
      broadcast.value,
      "AGENT_WITHDRAW",
    );

    return ok({
      txSignature: broadcast.value,
      recipient: command.ownerPublicKey,
      mint: resolvedMint,
      amountDecimal: command.amountDecimal.trim(),
    });
  }

  async deleteAgent(agentId: string, ownerWalletId: string): Promise<Result<true, AppError>> {
    const deleted = await this.#deps.agentRepository.deleteWithAudit(
      agentId,
      ownerWalletId,
      "user_requested",
    );

    if (!deleted) {
      return err(AppError.notFound("Agent not found."));
    }

    if (this.#deps.memoryGraph !== undefined) {
      try {
        await this.#deps.memoryGraph.clearWalletMemory(`agent:${agentId}`);
      } catch (error) {
        this.#deps.logger.warn({
          event: "agent.relate_clear_failed",
          context: { agentId, walletId: ownerWalletId },
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }

    this.#deps.onAddressesChanged?.();

    this.#deps.logger.info({
      event: "agent.deleted",
      detail: `walletId=${ownerWalletId} agentId=${agentId}`,
    });

    return ok(true);
  }

  async resolveOwnedAgentWalletAddress(
    agentId: string,
    ownerWalletId: string,
  ): Promise<Option<string>> {
    const found = await this.#deps.agentRepository.findByIdForOwner(agentId, ownerWalletId);

    if (!found.present) {
      return none();
    }

    return some(found.value.cdpWalletAddress);
  }

  async listAllWatchedSolanaAddresses(): Promise<readonly string[]> {
    return this.#deps.agentRepository.listAllActiveMonitoredAddresses();
  }

  async handleHeliusWebhookNotices(
    notices: readonly AgentWebhookNotice[],
  ): Promise<AgentWebhookFanoutSummary> {
    if (notices.length === 0) {
      return { matchedAgents: 0, enqueuedSignals: 0 };
    }

    const addressToNotices = new Map<string, AgentWebhookNotice[]>();

    for (const notice of notices) {
      for (const addr of notice.touchedAddresses) {
        const list = addressToNotices.get(addr) ?? [];

        list.push(notice);
        addressToNotices.set(addr, list);
      }
    }

    const touchedAddresses = [...addressToNotices.keys()];

    if (touchedAddresses.length === 0) {
      return { matchedAgents: 0, enqueuedSignals: 0 };
    }

    const matchingAgents = await this.#deps.agentRepository.findActiveWatchingAddresses(
      touchedAddresses,
    );

    let enqueuedSignals = 0;

    for (const agent of matchingAgents) {
      const relevantSignatures = new Set<string>();
      const matchedAddresses = new Set<string>();
      const summaries: string[] = [];

      const monitored = [agent.cdpWalletAddress, ...agent.watchWallets];

      for (const addr of monitored) {
        const list = addressToNotices.get(addr);

        if (list === undefined) {
          continue;
        }

        matchedAddresses.add(addr);

        for (const notice of list) {
          if (relevantSignatures.has(notice.signature)) {
            continue;
          }

          relevantSignatures.add(notice.signature);

          const label =
            notice.description !== undefined && notice.description.length > 0
              ? notice.description
              : `${notice.transactionType ?? "SOLANA_TX"} (${notice.signature.slice(0, 8)}...)`;

          summaries.push(label);
        }
      }

      if (relevantSignatures.size === 0) {
        continue;
      }

      const signal: AgentSignalJob = {
        signalId: Bun.randomUUIDv7(),
        agentId: agent.id,
        ownerWalletId: agent.ownerWalletId,
        type: "WALLET_ACTIVITY",
        summary: `On-chain activity detected for ${[...matchedAddresses].join(", ")}: ${summaries.join(" | ")}`,
        payload: {
          matchedAddresses: [...matchedAddresses],
          signatures: [...relevantSignatures],
        },
        createdAtMs: this.#deps.clock.nowMs(),
      };

      await this.#deps.signalQueue.enqueue(signal);
      enqueuedSignals += 1;
    }

    return {
      matchedAgents: matchingAgents.length,
      enqueuedSignals,
    };
  }
}
