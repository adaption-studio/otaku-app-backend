import type { AppError } from "@/shared/errors.ts";
import type { JsonObject } from "@/shared/json.ts";
import type { Option } from "@/shared/result.ts";
import type { Result } from "@/shared/result.ts";

export type AgentDeploymentStatus = "deploying" | "active" | "stopped" | "failed";

export type AgentActionType =
  | "thought"
  | "buy"
  | "sell"
  | "swap"
  | "transfer"
  | "signal"
  | "alert"
  | "error"
  | "lifecycle"
  | "withdraw";

export type AgentSignalType =
  | "AGENT_BOOT"
  | "WALLET_ACTIVITY"
  | "TWITTER_POST"
  | "STRATEGY_HEARTBEAT"
  | "PRICE_TRIGGER"
  | "TRADE_POSTMORTEM"
  | "USER_MESSAGE"
  | "MANUAL_PROMPT"
  | "CORRECTION"
  | "STOP"
  | "RESUME";

export type AgentPriceAlertDirection = "above" | "below";

export type AgentPriceAlertStatus = "active" | "triggered" | "cancelled";

export interface AgentPriceAlertRecord {
  readonly id: string;
  readonly agentId: string;
  readonly ownerWalletId: string;
  readonly mintAddress: string;
  readonly symbol: string;
  readonly direction: AgentPriceAlertDirection;
  readonly targetPriceUsd: number;
  readonly note: string;
  readonly status: AgentPriceAlertStatus;
  readonly triggeredPriceUsd: number | undefined;
  readonly createdAt: string;
  readonly triggeredAt: string | undefined;
}

export interface CreateAgentPriceAlertInput {
  readonly id: string;
  readonly agentId: string;
  readonly ownerWalletId: string;
  readonly mintAddress: string;
  readonly symbol: string;
  readonly direction: AgentPriceAlertDirection;
  readonly targetPriceUsd: number;
  readonly note: string;
}

export interface AgentPositionRecord {
  readonly agentId: string;
  readonly mintAddress: string;
  readonly symbol: string;
  readonly quantityUi: number;
  readonly avgEntryPriceUsd: number;
  readonly totalCostUsd: number;
  readonly realizedPnlUsd: number;
  readonly updatedAt: string;
}

export interface UpsertAgentPositionInput {
  readonly agentId: string;
  readonly mintAddress: string;
  readonly symbol: string;
  readonly quantityUi: number;
  readonly avgEntryPriceUsd: number;
  readonly totalCostUsd: number;
  readonly realizedPnlUsd: number;
}

export interface AutonomousAgent {
  readonly id: string;
  readonly ownerWalletId: string;
  readonly ownerPublicKey: string;
  readonly name: string;
  readonly systemInstruction: string;
  readonly cdpWalletId: string;
  readonly cdpWalletAddress: string;
  readonly status: AgentDeploymentStatus;
  readonly deploymentUiLabel: string;
  readonly watchWallets: readonly string[];
  readonly watchTwitter: readonly string[];
  readonly taskConfig: JsonObject;
  readonly aiModel: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastActiveAt: string | undefined;
}

export interface AgentActionRecord {
  readonly id: string;
  readonly agentId: string;
  readonly ownerWalletId: string;
  readonly actionType: AgentActionType;
  readonly message: string;
  readonly txSignature: string | undefined;
  readonly metadata: JsonObject;
  readonly createdAt: string;
}

export interface AgentSignalJob {
  readonly signalId: string;
  readonly agentId: string;
  readonly ownerWalletId: string;
  readonly type: AgentSignalType;
  readonly summary: string;
  readonly payload: JsonObject;
  readonly createdAtMs: number;
  readonly attempt?: number | undefined;
  readonly maxAttempts?: number | undefined;
  readonly lastError?: string | undefined;
}

export interface StreamAgentSignalEnvelope {
  readonly messageId: string;
  readonly job: AgentSignalJob;
}

export interface ProvisionedAgentWallet {
  readonly cdpWalletId: string;
  readonly walletAddress: string;
}

export interface CreateAgentRecordInput {
  readonly id: string;
  readonly ownerWalletId: string;
  readonly ownerPublicKey: string;
  readonly name: string;
  readonly systemInstruction: string;
  readonly cdpWalletId: string;
  readonly cdpWalletAddress: string;
  readonly status: AgentDeploymentStatus;
  readonly deploymentUiLabel: string;
  readonly watchWallets: readonly string[];
  readonly watchTwitter: readonly string[];
  readonly taskConfig: JsonObject;
  readonly aiModel: string;
}

export interface RecordAgentActionInput {
  readonly id: string;
  readonly agentId: string;
  readonly ownerWalletId: string;
  readonly actionType: AgentActionType;
  readonly message: string;
  readonly txSignature?: string | undefined;
  readonly metadata: JsonObject;
}

export interface UpdateAgentStatusInput {
  readonly agentId: string;
  readonly ownerWalletId: string;
  readonly status: AgentDeploymentStatus;
  readonly deploymentUiLabel: string;
}

export interface AgentRepository {
  create(input: CreateAgentRecordInput): Promise<AutonomousAgent>;
  findById(agentId: string): Promise<Option<AutonomousAgent>>;
  findByIdForOwner(agentId: string, ownerWalletId: string): Promise<Option<AutonomousAgent>>;
  listByOwner(ownerWalletId: string): Promise<readonly AutonomousAgent[]>;
  findActiveWatchingAddresses(addresses: readonly string[]): Promise<readonly AutonomousAgent[]>;
  listAllActiveMonitoredAddresses(): Promise<readonly string[]>;
  listActiveAgents(): Promise<readonly AutonomousAgent[]>;
  listActiveWithWatchTwitter(): Promise<readonly AutonomousAgent[]>;
  updateStatus(input: UpdateAgentStatusInput): Promise<Option<AutonomousAgent>>;
  updateWatchlists(input: {
    readonly agentId: string;
    readonly ownerWalletId: string;
    readonly watchWallets: readonly string[];
    readonly watchTwitter: readonly string[];
  }): Promise<Option<AutonomousAgent>>;
  updateTaskConfig(input: {
    readonly agentId: string;
    readonly ownerWalletId: string;
    readonly taskConfig: JsonObject;
  }): Promise<Option<AutonomousAgent>>;
  touchLastActive(agentId: string, timestampIso: string): Promise<void>;
  recordAction(input: RecordAgentActionInput): Promise<AgentActionRecord>;
  listActionsForOwner(
    agentId: string,
    ownerWalletId: string,
    limit: number,
  ): Promise<readonly AgentActionRecord[]>;
  deleteWithAudit(agentId: string, ownerWalletId: string, reason: string): Promise<boolean>;
  createPriceAlert(input: CreateAgentPriceAlertInput): Promise<AgentPriceAlertRecord>;
  listPriceAlertsForAgent(
    agentId: string,
    status?: AgentPriceAlertStatus,
  ): Promise<readonly AgentPriceAlertRecord[]>;
  listAllActivePriceAlerts(): Promise<readonly AgentPriceAlertRecord[]>;
  markPriceAlertTriggered(input: {
    readonly alertId: string;
    readonly triggeredPriceUsd: number;
    readonly triggeredAtIso: string;
  }): Promise<boolean>;
  cancelPriceAlert(alertId: string, agentId: string): Promise<boolean>;
  getPosition(agentId: string, mintAddress: string): Promise<Option<AgentPositionRecord>>;
  upsertPosition(input: UpsertAgentPositionInput): Promise<AgentPositionRecord>;
}

export interface AgentWalletGateway {
  provisionWallet(input: {
    readonly agentId: string;
    readonly ownerPublicKey: string;
    readonly agentName: string;
  }): Promise<Result<ProvisionedAgentWallet, AppError>>;
  signTransaction(input: {
    readonly address: string;
    readonly unsignedTransactionBase64: string;
    readonly idempotencyKey: string;
  }): Promise<Result<string, AppError>>;
  signMessage(input: {
    readonly address: string;
    readonly message: string;
    readonly idempotencyKey: string;
  }): Promise<Result<string, AppError>>;
}

export interface AgentSignalQueue {
  enqueue(job: AgentSignalJob): Promise<void>;
  ensureConsumerGroup(): Promise<void>;
  readNextBatch(
    consumerName: string,
    count: number,
    blockMs: number,
  ): Promise<readonly StreamAgentSignalEnvelope[]>;
  claimStalePending(
    consumerName: string,
    minIdleMs: number,
    count: number,
  ): Promise<readonly StreamAgentSignalEnvelope[]>;
  acknowledge(messageId: string): Promise<void>;
  requeueForRetry(job: AgentSignalJob, errorReason: string): Promise<void>;
  moveToDeadLetter(job: AgentSignalJob, errorReason: string): Promise<void>;
}
