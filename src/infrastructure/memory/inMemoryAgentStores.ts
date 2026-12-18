import type {
  AgentActionRecord,
  AgentPositionRecord,
  AgentPriceAlertRecord,
  AgentPriceAlertStatus,
  AgentRepository,
  AgentSignalJob,
  AgentSignalQueue,
  AgentWalletGateway,
  AutonomousAgent,
  CreateAgentPriceAlertInput,
  CreateAgentRecordInput,
  ProvisionedAgentWallet,
  RecordAgentActionInput,
  StreamAgentSignalEnvelope,
  UpdateAgentStatusInput,
  UpsertAgentPositionInput,
} from "@/domain/agents/ports.ts";
import { encodeBase58 } from "@/security/base58.ts";
import type { AppError } from "@/shared/errors.ts";
import type { JsonObject } from "@/shared/json.ts";
import { none, ok, some, type Option, type Result } from "@/shared/result.ts";

export class InMemoryAgentRepository implements AgentRepository {
  readonly #agents = new Map<string, AutonomousAgent>();
  readonly #actions = new Map<string, AgentActionRecord[]>();
  readonly #priceAlerts = new Map<string, AgentPriceAlertRecord>();
  readonly #positions = new Map<string, AgentPositionRecord>();
  readonly deletedAuditLog: Array<{
    readonly agentId: string;
    readonly ownerWalletId: string;
    readonly reason: string;
  }> = [];

  async create(input: CreateAgentRecordInput): Promise<AutonomousAgent> {
    const nowIso = new Date().toISOString();

    const record: AutonomousAgent = {
      id: input.id,
      ownerWalletId: input.ownerWalletId,
      ownerPublicKey: input.ownerPublicKey,
      name: input.name,
      systemInstruction: input.systemInstruction,
      cdpWalletId: input.cdpWalletId,
      cdpWalletAddress: input.cdpWalletAddress,
      status: input.status,
      deploymentUiLabel: input.deploymentUiLabel,
      watchWallets: [...input.watchWallets],
      watchTwitter: [...input.watchTwitter],
      taskConfig: input.taskConfig,
      aiModel: input.aiModel,
      createdAt: nowIso,
      updatedAt: nowIso,
      lastActiveAt: undefined,
    };

    this.#agents.set(record.id, record);
    this.#actions.set(record.id, []);

    return record;
  }

  async findById(agentId: string): Promise<Option<AutonomousAgent>> {
    const found = this.#agents.get(agentId);

    return found !== undefined ? some(found) : none();
  }

  async findByIdForOwner(
    agentId: string,
    ownerWalletId: string,
  ): Promise<Option<AutonomousAgent>> {
    const found = this.#agents.get(agentId);

    if (found === undefined || found.ownerWalletId !== ownerWalletId) {
      return none();
    }

    return some(found);
  }

  async listByOwner(ownerWalletId: string): Promise<readonly AutonomousAgent[]> {
    const owned: AutonomousAgent[] = [];

    for (const agent of this.#agents.values()) {
      if (agent.ownerWalletId === ownerWalletId) {
        owned.push(agent);
      }
    }

    owned.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    return owned;
  }

  async findActiveWatchingAddresses(
    addresses: readonly string[],
  ): Promise<readonly AutonomousAgent[]> {
    if (addresses.length === 0) {
      return [];
    }

    const addressSet = new Set(addresses);
    const matching: AutonomousAgent[] = [];

    for (const agent of this.#agents.values()) {
      if (agent.status !== "active") {
        continue;
      }

      const matchesSelf = addressSet.has(agent.cdpWalletAddress);
      const matchesWatch = agent.watchWallets.some((w) => addressSet.has(w));

      if (matchesSelf || matchesWatch) {
        matching.push(agent);
      }
    }

    return matching;
  }

  async listAllActiveMonitoredAddresses(): Promise<readonly string[]> {
    const addresses = new Set<string>();

    for (const agent of this.#agents.values()) {
      if (agent.status !== "active") {
        continue;
      }

      addresses.add(agent.cdpWalletAddress);

      for (const watch of agent.watchWallets) {
        addresses.add(watch);
      }
    }

    return [...addresses];
  }

  async listActiveAgents(): Promise<readonly AutonomousAgent[]> {
    const active: AutonomousAgent[] = [];

    for (const agent of this.#agents.values()) {
      if (agent.status === "active") {
        active.push(agent);
      }
    }

    active.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    return active;
  }

  async listActiveWithWatchTwitter(): Promise<readonly AutonomousAgent[]> {
    const matching: AutonomousAgent[] = [];

    for (const agent of this.#agents.values()) {
      if (agent.status === "active" && agent.watchTwitter.length > 0) {
        matching.push(agent);
      }
    }

    return matching;
  }

  async updateStatus(input: UpdateAgentStatusInput): Promise<Option<AutonomousAgent>> {
    const found = this.#agents.get(input.agentId);

    if (found === undefined || found.ownerWalletId !== input.ownerWalletId) {
      return none();
    }

    const updated: AutonomousAgent = {
      ...found,
      status: input.status,
      deploymentUiLabel: input.deploymentUiLabel,
      updatedAt: new Date().toISOString(),
    };

    this.#agents.set(updated.id, updated);

    return some(updated);
  }

  async touchLastActive(agentId: string, timestampIso: string): Promise<void> {
    const found = this.#agents.get(agentId);

    if (found === undefined) {
      return;
    }

    this.#agents.set(agentId, {
      ...found,
      lastActiveAt: timestampIso,
      updatedAt: timestampIso,
    });
  }

  async recordAction(input: RecordAgentActionInput): Promise<AgentActionRecord> {
    const action: AgentActionRecord = {
      id: input.id,
      agentId: input.agentId,
      ownerWalletId: input.ownerWalletId,
      actionType: input.actionType,
      message: input.message,
      txSignature: input.txSignature,
      metadata: input.metadata,
      createdAt: new Date().toISOString(),
    };

    const existing = this.#actions.get(input.agentId) ?? [];

    existing.unshift(action);
    this.#actions.set(input.agentId, existing);

    return action;
  }

  async listActionsForOwner(
    agentId: string,
    ownerWalletId: string,
    limit: number,
  ): Promise<readonly AgentActionRecord[]> {
    const found = this.#agents.get(agentId);

    if (found === undefined || found.ownerWalletId !== ownerWalletId) {
      return [];
    }

    return (this.#actions.get(agentId) ?? []).slice(0, limit);
  }

  async deleteWithAudit(
    agentId: string,
    ownerWalletId: string,
    reason: string,
  ): Promise<boolean> {
    const found = this.#agents.get(agentId);

    if (found === undefined || found.ownerWalletId !== ownerWalletId) {
      return false;
    }

    this.#agents.delete(agentId);
    this.#actions.delete(agentId);
    this.deletedAuditLog.push({ agentId, ownerWalletId, reason });

    return true;
  }

  async updateWatchlists(input: {
    readonly agentId: string;
    readonly ownerWalletId: string;
    readonly watchWallets: readonly string[];
    readonly watchTwitter: readonly string[];
  }): Promise<Option<AutonomousAgent>> {
    const found = this.#agents.get(input.agentId);

    if (found === undefined || found.ownerWalletId !== input.ownerWalletId) {
      return none();
    }

    const updated: AutonomousAgent = {
      ...found,
      watchWallets: [...input.watchWallets],
      watchTwitter: [...input.watchTwitter],
      updatedAt: new Date().toISOString(),
    };

    this.#agents.set(updated.id, updated);

    return some(updated);
  }

  async updateTaskConfig(input: {
    readonly agentId: string;
    readonly ownerWalletId: string;
    readonly taskConfig: JsonObject;
  }): Promise<Option<AutonomousAgent>> {
    const found = this.#agents.get(input.agentId);

    if (found === undefined || found.ownerWalletId !== input.ownerWalletId) {
      return none();
    }

    const updated: AutonomousAgent = {
      ...found,
      taskConfig: input.taskConfig,
      updatedAt: new Date().toISOString(),
    };

    this.#agents.set(updated.id, updated);

    return some(updated);
  }

  async createPriceAlert(input: CreateAgentPriceAlertInput): Promise<AgentPriceAlertRecord> {
    const record: AgentPriceAlertRecord = {
      id: input.id,
      agentId: input.agentId,
      ownerWalletId: input.ownerWalletId,
      mintAddress: input.mintAddress,
      symbol: input.symbol,
      direction: input.direction,
      targetPriceUsd: input.targetPriceUsd,
      note: input.note,
      status: "active",
      triggeredPriceUsd: undefined,
      createdAt: new Date().toISOString(),
      triggeredAt: undefined,
    };

    this.#priceAlerts.set(record.id, record);

    return record;
  }

  async listPriceAlertsForAgent(
    agentId: string,
    status?: AgentPriceAlertStatus,
  ): Promise<readonly AgentPriceAlertRecord[]> {
    const matching: AgentPriceAlertRecord[] = [];

    for (const alert of this.#priceAlerts.values()) {
      if (alert.agentId !== agentId) {
        continue;
      }

      if (status !== undefined && alert.status !== status) {
        continue;
      }

      matching.push(alert);
    }

    return matching;
  }

  async listAllActivePriceAlerts(): Promise<readonly AgentPriceAlertRecord[]> {
    const active: AgentPriceAlertRecord[] = [];

    for (const alert of this.#priceAlerts.values()) {
      if (alert.status !== "active") {
        continue;
      }

      const ownerAgent = this.#agents.get(alert.agentId);

      if (ownerAgent !== undefined && ownerAgent.status === "active") {
        active.push(alert);
      }
    }

    return active;
  }

  async markPriceAlertTriggered(input: {
    readonly alertId: string;
    readonly triggeredPriceUsd: number;
    readonly triggeredAtIso: string;
  }): Promise<boolean> {
    const existing = this.#priceAlerts.get(input.alertId);

    if (existing === undefined || existing.status !== "active") {
      return false;
    }

    this.#priceAlerts.set(existing.id, {
      ...existing,
      status: "triggered",
      triggeredPriceUsd: input.triggeredPriceUsd,
      triggeredAt: input.triggeredAtIso,
    });

    return true;
  }

  async cancelPriceAlert(alertId: string, agentId: string): Promise<boolean> {
    const existing = this.#priceAlerts.get(alertId);

    if (existing === undefined || existing.agentId !== agentId || existing.status !== "active") {
      return false;
    }

    this.#priceAlerts.set(existing.id, {
      ...existing,
      status: "cancelled",
    });

    return true;
  }

  async getPosition(agentId: string, mintAddress: string): Promise<Option<AgentPositionRecord>> {
    const found = this.#positions.get(`${agentId}:${mintAddress}`);

    return found !== undefined ? some(found) : none();
  }

  async upsertPosition(input: UpsertAgentPositionInput): Promise<AgentPositionRecord> {
    const record: AgentPositionRecord = {
      ...input,
      updatedAt: new Date().toISOString(),
    };

    this.#positions.set(`${input.agentId}:${input.mintAddress}`, record);

    return record;
  }
}

export class FakeAgentWalletGateway implements AgentWalletGateway {
  readonly provisioned: ProvisionedAgentWallet[] = [];
  readonly signedRequests: Array<{ readonly address: string; readonly idempotencyKey: string }> = [];
  readonly signedMessages: Array<{
    readonly address: string;
    readonly message: string;
    readonly idempotencyKey: string;
  }> = [];
  #counter = 1;

  async provisionWallet(input: {
    readonly agentId: string;
    readonly ownerPublicKey: string;
    readonly agentName: string;
  }): Promise<Result<ProvisionedAgentWallet, AppError>> {
    const seedBytes = new Uint8Array(32);

    seedBytes.fill(this.#counter % 250 || 1);
    seedBytes[31] = (this.#counter * 7) % 255;
    this.#counter += 1;

    const walletAddress = encodeBase58(seedBytes);

    const wallet: ProvisionedAgentWallet = {
      cdpWalletId: `cdp:${input.agentId}`,
      walletAddress,
    };

    this.provisioned.push(wallet);

    return ok(wallet);
  }

  async signTransaction(input: {
    readonly address: string;
    readonly unsignedTransactionBase64: string;
    readonly idempotencyKey: string;
  }): Promise<Result<string, AppError>> {
    this.signedRequests.push({
      address: input.address,
      idempotencyKey: input.idempotencyKey,
    });

    return ok(input.unsignedTransactionBase64);
  }

  async signMessage(input: {
    readonly address: string;
    readonly message: string;
    readonly idempotencyKey: string;
  }): Promise<Result<string, AppError>> {
    this.signedMessages.push({
      address: input.address,
      message: input.message,
      idempotencyKey: input.idempotencyKey,
    });

    const sigBytes = new Uint8Array(64).fill(17);

    return ok(encodeBase58(sigBytes));
  }
}

export class InMemoryAgentSignalQueue implements AgentSignalQueue {
  readonly enqueued: AgentSignalJob[] = [];
  readonly ackedMessageIds: string[] = [];
  readonly pendingEnvelopes = new Map<string, StreamAgentSignalEnvelope>();
  readonly deadLettered: Array<{ readonly job: AgentSignalJob; readonly reason: string }> = [];
  #cursor = 0;

  async enqueue(job: AgentSignalJob): Promise<void> {
    this.enqueued.push({
      ...job,
      attempt: job.attempt ?? 1,
      maxAttempts: job.maxAttempts ?? 3,
    });
  }

  async ensureConsumerGroup(): Promise<void> {}

  async readNextBatch(
    _consumerName: string,
    count: number,
    _blockMs: number,
  ): Promise<readonly StreamAgentSignalEnvelope[]> {
    const batch: StreamAgentSignalEnvelope[] = [];

    while (this.#cursor < this.enqueued.length && batch.length < count) {
      const job = this.enqueued[this.#cursor];

      if (job !== undefined) {
        const envelope: StreamAgentSignalEnvelope = {
          messageId: `mem-${this.#cursor}`,
          job,
        };

        this.pendingEnvelopes.set(envelope.messageId, envelope);
        batch.push(envelope);
      }

      this.#cursor += 1;
    }

    return batch;
  }

  async claimStalePending(
    _consumerName: string,
    _minIdleMs: number,
    count: number,
  ): Promise<readonly StreamAgentSignalEnvelope[]> {
    const claimed: StreamAgentSignalEnvelope[] = [];

    for (const envelope of this.pendingEnvelopes.values()) {
      claimed.push(envelope);

      if (claimed.length >= count) {
        break;
      }
    }

    return claimed;
  }

  async acknowledge(messageId: string): Promise<void> {
    this.pendingEnvelopes.delete(messageId);
    this.ackedMessageIds.push(messageId);
  }

  async requeueForRetry(job: AgentSignalJob, errorReason: string): Promise<void> {
    await this.enqueue({
      ...job,
      attempt: (job.attempt ?? 1) + 1,
      lastError: errorReason,
    });
  }

  async moveToDeadLetter(job: AgentSignalJob, errorReason: string): Promise<void> {
    this.deadLettered.push({ job, reason: errorReason });
  }
}
