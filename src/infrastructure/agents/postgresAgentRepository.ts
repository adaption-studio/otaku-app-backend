import type { SQL } from "bun";
import { z } from "zod";

import type {
  AgentActionRecord,
  AgentPositionRecord,
  AgentPriceAlertRecord,
  AgentPriceAlertStatus,
  AgentRepository,
  AutonomousAgent,
  CreateAgentPriceAlertInput,
  CreateAgentRecordInput,
  RecordAgentActionInput,
  UpdateAgentStatusInput,
  UpsertAgentPositionInput,
} from "@/domain/agents/ports.ts";
import { jsonObjectSchema, type JsonObject } from "@/shared/json.ts";
import { none, some, type Option } from "@/shared/result.ts";

const agentStatusSchema = z.enum(["deploying", "active", "stopped", "failed"]);

const actionTypeSchema = z.enum([
  "thought",
  "buy",
  "sell",
  "swap",
  "transfer",
  "signal",
  "alert",
  "error",
  "lifecycle",
  "withdraw",
]);

const agentRowSchema = z.object({
  id: z.string(),
  owner_wallet_id: z.string(),
  owner_public_key: z.string(),
  name: z.string(),
  system_instruction: z.string(),
  cdp_wallet_id: z.string(),
  cdp_wallet_address: z.string(),
  status: agentStatusSchema,
  deployment_ui_label: z.string(),
  watch_wallets: z.union([z.array(z.string()), z.string()]).default([]),
  watch_twitter: z.union([z.array(z.string()), z.string()]).default([]),
  task_config: z.union([jsonObjectSchema, z.string()]).default({}),
  ai_model: z.string(),
  created_at: z.union([z.date(), z.string()]),
  updated_at: z.union([z.date(), z.string()]),
  last_active_at: z.union([z.date(), z.string()]).nullable().optional(),
});

const actionRowSchema = z.object({
  id: z.string(),
  agent_id: z.string(),
  owner_wallet_id: z.string(),
  action_type: actionTypeSchema,
  message: z.string(),
  tx_signature: z.string().nullable().optional(),
  metadata: z.union([jsonObjectSchema, z.string()]).default({}),
  created_at: z.union([z.date(), z.string()]),
});

const priceAlertRowSchema = z.object({
  id: z.string(),
  agent_id: z.string(),
  owner_wallet_id: z.string(),
  mint_address: z.string(),
  symbol: z.string(),
  direction: z.enum(["above", "below"]),
  target_price_usd: z.number(),
  note: z.string(),
  status: z.enum(["active", "triggered", "cancelled"]),
  triggered_price_usd: z.number().nullable().optional(),
  created_at: z.union([z.date(), z.string()]),
  triggered_at: z.union([z.date(), z.string()]).nullable().optional(),
});

const positionRowSchema = z.object({
  agent_id: z.string(),
  mint_address: z.string(),
  symbol: z.string(),
  quantity_ui: z.number(),
  avg_entry_price_usd: z.number(),
  total_cost_usd: z.number(),
  realized_pnl_usd: z.number(),
  updated_at: z.union([z.date(), z.string()]),
});

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function parsePgTextArray(raw: readonly string[] | string): readonly string[] {
  if (Array.isArray(raw)) {
    return raw;
  }

  const stringCheck = z.string().safeParse(raw);

  if (!stringCheck.success) {
    return [];
  }

  const trimmed = stringCheck.data.trim();

  if (trimmed === "{}" || trimmed.length === 0) {
    return [];
  }

  if (trimmed.startsWith("[")) {
    try {
      const parsed = z.array(z.string()).safeParse(JSON.parse(trimmed));

      return parsed.success ? parsed.data : [];
    } catch {
      return [];
    }
  }

  const inner = trimmed.startsWith("{") && trimmed.endsWith("}")
    ? trimmed.slice(1, -1)
    : trimmed;

  if (inner.length === 0) {
    return [];
  }

  const items: string[] = [];

  for (const part of inner.split(",")) {
    const cleaned = part.trim().replace(/^"/u, "").replace(/"$/u, "");

    if (cleaned.length > 0) {
      items.push(cleaned);
    }
  }

  return items;
}

function parsePgJsonObject(raw: JsonObject | string): JsonObject {
  const stringCheck = z.string().safeParse(raw);

  if (!stringCheck.success) {
    const objectCheck = jsonObjectSchema.safeParse(raw);

    return objectCheck.success ? objectCheck.data : {};
  }

  try {
    const parsed = jsonObjectSchema.safeParse(JSON.parse(stringCheck.data));

    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

function mapAgentRow(row: z.infer<typeof agentRowSchema>): AutonomousAgent {
  return {
    id: row.id,
    ownerWalletId: row.owner_wallet_id,
    ownerPublicKey: row.owner_public_key,
    name: row.name,
    systemInstruction: row.system_instruction,
    cdpWalletId: row.cdp_wallet_id,
    cdpWalletAddress: row.cdp_wallet_address,
    status: row.status,
    deploymentUiLabel: row.deployment_ui_label,
    watchWallets: parsePgTextArray(row.watch_wallets),
    watchTwitter: parsePgTextArray(row.watch_twitter),
    taskConfig: parsePgJsonObject(row.task_config),
    aiModel: row.ai_model,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
    lastActiveAt:
      row.last_active_at !== undefined && row.last_active_at !== null
        ? toIsoString(row.last_active_at)
        : undefined,
  };
}

function mapActionRow(row: z.infer<typeof actionRowSchema>): AgentActionRecord {
  return {
    id: row.id,
    agentId: row.agent_id,
    ownerWalletId: row.owner_wallet_id,
    actionType: row.action_type,
    message: row.message,
    txSignature: row.tx_signature ?? undefined,
    metadata: parsePgJsonObject(row.metadata),
    createdAt: toIsoString(row.created_at),
  };
}

export class PostgresAgentRepository implements AgentRepository {
  readonly #sql: SQL;

  constructor(sql: SQL) {
    this.#sql = sql;
  }

  async create(input: CreateAgentRecordInput): Promise<AutonomousAgent> {
    const sql = this.#sql;

    const rows = await sql`
      insert into autonomous_agents (
        id,
        owner_wallet_id,
        owner_public_key,
        name,
        system_instruction,
        cdp_wallet_id,
        cdp_wallet_address,
        status,
        deployment_ui_label,
        watch_wallets,
        watch_twitter,
        task_config,
        ai_model
      )
      values (
        ${input.id},
        ${input.ownerWalletId},
        ${input.ownerPublicKey},
        ${input.name},
        ${input.systemInstruction},
        ${input.cdpWalletId},
        ${input.cdpWalletAddress},
        ${input.status},
        ${input.deploymentUiLabel},
        ${[...input.watchWallets]},
        ${[...input.watchTwitter]},
        ${JSON.stringify(input.taskConfig)}::jsonb,
        ${input.aiModel}
      )
      returning
        id,
        owner_wallet_id,
        owner_public_key,
        name,
        system_instruction,
        cdp_wallet_id,
        cdp_wallet_address,
        status,
        deployment_ui_label,
        watch_wallets,
        watch_twitter,
        task_config,
        ai_model,
        created_at,
        updated_at,
        last_active_at
    `;

    const parsed = z.array(agentRowSchema).min(1).parse(rows);
    const first = parsed[0];

    if (first === undefined) {
      throw new Error("Failed to insert autonomous_agents row.");
    }

    return mapAgentRow(first);
  }

  async findById(agentId: string): Promise<Option<AutonomousAgent>> {
    const sql = this.#sql;

    const rows = await sql`
      select
        id,
        owner_wallet_id,
        owner_public_key,
        name,
        system_instruction,
        cdp_wallet_id,
        cdp_wallet_address,
        status,
        deployment_ui_label,
        watch_wallets,
        watch_twitter,
        task_config,
        ai_model,
        created_at,
        updated_at,
        last_active_at
      from autonomous_agents
      where id = ${agentId}
      limit 1
    `;

    const parsed = z.array(agentRowSchema).parse(rows);
    const first = parsed[0];

    return first !== undefined ? some(mapAgentRow(first)) : none();
  }

  async findByIdForOwner(
    agentId: string,
    ownerWalletId: string,
  ): Promise<Option<AutonomousAgent>> {
    const sql = this.#sql;

    const rows = await sql`
      select
        id,
        owner_wallet_id,
        owner_public_key,
        name,
        system_instruction,
        cdp_wallet_id,
        cdp_wallet_address,
        status,
        deployment_ui_label,
        watch_wallets,
        watch_twitter,
        task_config,
        ai_model,
        created_at,
        updated_at,
        last_active_at
      from autonomous_agents
      where id = ${agentId}
        and owner_wallet_id = ${ownerWalletId}
      limit 1
    `;

    const parsed = z.array(agentRowSchema).parse(rows);
    const first = parsed[0];

    return first !== undefined ? some(mapAgentRow(first)) : none();
  }

  async listByOwner(ownerWalletId: string): Promise<readonly AutonomousAgent[]> {
    const sql = this.#sql;

    const rows = await sql`
      select
        id,
        owner_wallet_id,
        owner_public_key,
        name,
        system_instruction,
        cdp_wallet_id,
        cdp_wallet_address,
        status,
        deployment_ui_label,
        watch_wallets,
        watch_twitter,
        task_config,
        ai_model,
        created_at,
        updated_at,
        last_active_at
      from autonomous_agents
      where owner_wallet_id = ${ownerWalletId}
      order by created_at desc
    `;

    const parsed = z.array(agentRowSchema).parse(rows);
    const agents: AutonomousAgent[] = [];

    for (const row of parsed) {
      agents.push(mapAgentRow(row));
    }

    return agents;
  }

  async findActiveWatchingAddresses(
    addresses: readonly string[],
  ): Promise<readonly AutonomousAgent[]> {
    if (addresses.length === 0) {
      return [];
    }

    const sql = this.#sql;
    const addressList = [...addresses];

    const rows = await sql`
      select
        id,
        owner_wallet_id,
        owner_public_key,
        name,
        system_instruction,
        cdp_wallet_id,
        cdp_wallet_address,
        status,
        deployment_ui_label,
        watch_wallets,
        watch_twitter,
        task_config,
        ai_model,
        created_at,
        updated_at,
        last_active_at
      from autonomous_agents
      where status = 'active'
        and (
          cdp_wallet_address = any(${addressList})
          or watch_wallets && ${addressList}::text[]
        )
    `;

    const parsed = z.array(agentRowSchema).parse(rows);
    const agents: AutonomousAgent[] = [];

    for (const row of parsed) {
      agents.push(mapAgentRow(row));
    }

    return agents;
  }

  async listAllActiveMonitoredAddresses(): Promise<readonly string[]> {
    const sql = this.#sql;

    const rows = await sql`
      select distinct addr
      from (
        select cdp_wallet_address as addr
        from autonomous_agents
        where status = 'active'
        union
        select unnest(watch_wallets) as addr
        from autonomous_agents
        where status = 'active'
      ) monitored
    `;

    const parsed = z.array(z.object({ addr: z.string() })).parse(rows);
    const addresses: string[] = [];

    for (const row of parsed) {
      if (row.addr.length > 0) {
        addresses.push(row.addr);
      }
    }

    return addresses;
  }

  async listActiveAgents(): Promise<readonly AutonomousAgent[]> {
    const sql = this.#sql;

    const rows = await sql`
      select
        id,
        owner_wallet_id,
        owner_public_key,
        name,
        system_instruction,
        cdp_wallet_id,
        cdp_wallet_address,
        status,
        deployment_ui_label,
        watch_wallets,
        watch_twitter,
        task_config,
        ai_model,
        created_at,
        updated_at,
        last_active_at
      from autonomous_agents
      where status = 'active'
      order by created_at desc
    `;

    const parsed = z.array(agentRowSchema).parse(rows);
    const agents: AutonomousAgent[] = [];

    for (const row of parsed) {
      agents.push(mapAgentRow(row));
    }

    return agents;
  }

  async listActiveWithWatchTwitter(): Promise<readonly AutonomousAgent[]> {
    const sql = this.#sql;

    const rows = await sql`
      select
        id,
        owner_wallet_id,
        owner_public_key,
        name,
        system_instruction,
        cdp_wallet_id,
        cdp_wallet_address,
        status,
        deployment_ui_label,
        watch_wallets,
        watch_twitter,
        task_config,
        ai_model,
        created_at,
        updated_at,
        last_active_at
      from autonomous_agents
      where status = 'active'
        and cardinality(watch_twitter) > 0
    `;

    const parsed = z.array(agentRowSchema).parse(rows);
    const agents: AutonomousAgent[] = [];

    for (const row of parsed) {
      agents.push(mapAgentRow(row));
    }

    return agents;
  }

  async updateStatus(input: UpdateAgentStatusInput): Promise<Option<AutonomousAgent>> {
    const sql = this.#sql;

    const rows = await sql`
      update autonomous_agents
      set status = ${input.status},
          deployment_ui_label = ${input.deploymentUiLabel},
          updated_at = now()
      where id = ${input.agentId}
        and owner_wallet_id = ${input.ownerWalletId}
      returning
        id,
        owner_wallet_id,
        owner_public_key,
        name,
        system_instruction,
        cdp_wallet_id,
        cdp_wallet_address,
        status,
        deployment_ui_label,
        watch_wallets,
        watch_twitter,
        task_config,
        ai_model,
        created_at,
        updated_at,
        last_active_at
    `;

    const parsed = z.array(agentRowSchema).parse(rows);
    const first = parsed[0];

    return first !== undefined ? some(mapAgentRow(first)) : none();
  }

  async touchLastActive(agentId: string, timestampIso: string): Promise<void> {
    const sql = this.#sql;

    await sql`
      update autonomous_agents
      set last_active_at = ${new Date(timestampIso)},
          updated_at = now()
      where id = ${agentId}
    `;
  }

  async recordAction(input: RecordAgentActionInput): Promise<AgentActionRecord> {
    const sql = this.#sql;

    const rows = await sql`
      insert into agent_actions (
        id,
        agent_id,
        owner_wallet_id,
        action_type,
        message,
        tx_signature,
        metadata
      )
      values (
        ${input.id},
        ${input.agentId},
        ${input.ownerWalletId},
        ${input.actionType},
        ${input.message},
        ${input.txSignature ?? null},
        ${JSON.stringify(input.metadata)}::jsonb
      )
      returning
        id,
        agent_id,
        owner_wallet_id,
        action_type,
        message,
        tx_signature,
        metadata,
        created_at
    `;

    const parsed = z.array(actionRowSchema).min(1).parse(rows);
    const first = parsed[0];

    if (first === undefined) {
      throw new Error("Failed to insert agent_actions row.");
    }

    return mapActionRow(first);
  }

  async listActionsForOwner(
    agentId: string,
    ownerWalletId: string,
    limit: number,
  ): Promise<readonly AgentActionRecord[]> {
    const sql = this.#sql;

    const rows = await sql`
      select
        id,
        agent_id,
        owner_wallet_id,
        action_type,
        message,
        tx_signature,
        metadata,
        created_at
      from agent_actions
      where agent_id = ${agentId}
        and owner_wallet_id = ${ownerWalletId}
      order by created_at desc
      limit ${limit}
    `;

    const parsed = z.array(actionRowSchema).parse(rows);
    const actions: AgentActionRecord[] = [];

    for (const row of parsed) {
      actions.push(mapActionRow(row));
    }

    return actions;
  }

  async deleteWithAudit(
    agentId: string,
    ownerWalletId: string,
    reason: string,
  ): Promise<boolean> {
    return await this.#sql.begin(async (tx) => {
      const deletedRows = await tx`
        delete from autonomous_agents
        where id = ${agentId}
          and owner_wallet_id = ${ownerWalletId}
        returning id, name, cdp_wallet_address
      `;

      const parsed = z
        .array(
          z.object({
            id: z.string(),
            name: z.string(),
            cdp_wallet_address: z.string(),
          }),
        )
        .parse(deletedRows);

      const deleted = parsed[0];

      if (deleted === undefined) {
        return false;
      }

      await tx`
        insert into deleted_agents_audit (
          id,
          original_agent_id,
          owner_wallet_id,
          agent_name,
          cdp_wallet_address,
          reason
        )
        values (
          ${Bun.randomUUIDv7()},
          ${deleted.id},
          ${ownerWalletId},
          ${deleted.name},
          ${deleted.cdp_wallet_address},
          ${reason}
        )
      `;

      return true;
    });
  }

  async updateWatchlists(input: {
    readonly agentId: string;
    readonly ownerWalletId: string;
    readonly watchWallets: readonly string[];
    readonly watchTwitter: readonly string[];
  }): Promise<Option<AutonomousAgent>> {
    const sql = this.#sql;

    const rows = await sql`
      update autonomous_agents
      set watch_wallets = ${[...input.watchWallets]},
          watch_twitter = ${[...input.watchTwitter]},
          updated_at = now()
      where id = ${input.agentId}
        and owner_wallet_id = ${input.ownerWalletId}
      returning
        id,
        owner_wallet_id,
        owner_public_key,
        name,
        system_instruction,
        cdp_wallet_id,
        cdp_wallet_address,
        status,
        deployment_ui_label,
        watch_wallets,
        watch_twitter,
        task_config,
        ai_model,
        created_at,
        updated_at,
        last_active_at
    `;

    const parsed = z.array(agentRowSchema).parse(rows);
    const first = parsed[0];

    return first !== undefined ? some(mapAgentRow(first)) : none();
  }

  async updateTaskConfig(input: {
    readonly agentId: string;
    readonly ownerWalletId: string;
    readonly taskConfig: JsonObject;
  }): Promise<Option<AutonomousAgent>> {
    const sql = this.#sql;

    const rows = await sql`
      update autonomous_agents
      set task_config = ${JSON.stringify(input.taskConfig)}::jsonb,
          updated_at = now()
      where id = ${input.agentId}
        and owner_wallet_id = ${input.ownerWalletId}
      returning
        id,
        owner_wallet_id,
        owner_public_key,
        name,
        system_instruction,
        cdp_wallet_id,
        cdp_wallet_address,
        status,
        deployment_ui_label,
        watch_wallets,
        watch_twitter,
        task_config,
        ai_model,
        created_at,
        updated_at,
        last_active_at
    `;

    const parsed = z.array(agentRowSchema).parse(rows);
    const first = parsed[0];

    return first !== undefined ? some(mapAgentRow(first)) : none();
  }

  async createPriceAlert(input: CreateAgentPriceAlertInput): Promise<AgentPriceAlertRecord> {
    const sql = this.#sql;

    const rows = await sql`
      insert into agent_price_alerts (
        id,
        agent_id,
        owner_wallet_id,
        mint_address,
        symbol,
        direction,
        target_price_usd,
        note
      )
      values (
        ${input.id},
        ${input.agentId},
        ${input.ownerWalletId},
        ${input.mintAddress},
        ${input.symbol},
        ${input.direction},
        ${input.targetPriceUsd},
        ${input.note}
      )
      returning
        id,
        agent_id,
        owner_wallet_id,
        mint_address,
        symbol,
        direction,
        target_price_usd,
        note,
        status,
        triggered_price_usd,
        created_at,
        triggered_at
    `;

    const parsed = z.array(priceAlertRowSchema).min(1).parse(rows);
    const first = parsed[0];

    if (first === undefined) {
      throw new Error("Failed to insert agent_price_alerts row.");
    }

    return mapPriceAlertRow(first);
  }

  async listPriceAlertsForAgent(
    agentId: string,
    status?: AgentPriceAlertStatus,
  ): Promise<readonly AgentPriceAlertRecord[]> {
    const sql = this.#sql;

    const rows =
      status !== undefined
        ? await sql`
            select
              id,
              agent_id,
              owner_wallet_id,
              mint_address,
              symbol,
              direction,
              target_price_usd,
              note,
              status,
              triggered_price_usd,
              created_at,
              triggered_at
            from agent_price_alerts
            where agent_id = ${agentId}
              and status = ${status}
            order by created_at desc
          `
        : await sql`
            select
              id,
              agent_id,
              owner_wallet_id,
              mint_address,
              symbol,
              direction,
              target_price_usd,
              note,
              status,
              triggered_price_usd,
              created_at,
              triggered_at
            from agent_price_alerts
            where agent_id = ${agentId}
            order by created_at desc
          `;

    const parsed = z.array(priceAlertRowSchema).parse(rows);
    const records: AgentPriceAlertRecord[] = [];

    for (const row of parsed) {
      records.push(mapPriceAlertRow(row));
    }

    return records;
  }

  async listAllActivePriceAlerts(): Promise<readonly AgentPriceAlertRecord[]> {
    const sql = this.#sql;

    const rows = await sql`
      select
        pa.id,
        pa.agent_id,
        pa.owner_wallet_id,
        pa.mint_address,
        pa.symbol,
        pa.direction,
        pa.target_price_usd,
        pa.note,
        pa.status,
        pa.triggered_price_usd,
        pa.created_at,
        pa.triggered_at
      from agent_price_alerts pa
      inner join autonomous_agents aa
        on aa.id = pa.agent_id
      where pa.status = 'active'
        and aa.status = 'active'
      order by pa.created_at asc
    `;

    const parsed = z.array(priceAlertRowSchema).parse(rows);
    const records: AgentPriceAlertRecord[] = [];

    for (const row of parsed) {
      records.push(mapPriceAlertRow(row));
    }

    return records;
  }

  async markPriceAlertTriggered(input: {
    readonly alertId: string;
    readonly triggeredPriceUsd: number;
    readonly triggeredAtIso: string;
  }): Promise<boolean> {
    const sql = this.#sql;

    const rows = await sql`
      update agent_price_alerts
      set status = 'triggered',
          triggered_price_usd = ${input.triggeredPriceUsd},
          triggered_at = ${input.triggeredAtIso}::timestamptz
      where id = ${input.alertId}
        and status = 'active'
      returning id
    `;

    return rows.length > 0;
  }

  async cancelPriceAlert(alertId: string, agentId: string): Promise<boolean> {
    const sql = this.#sql;

    const rows = await sql`
      update agent_price_alerts
      set status = 'cancelled'
      where id = ${alertId}
        and agent_id = ${agentId}
        and status = 'active'
      returning id
    `;

    return rows.length > 0;
  }

  async getPosition(agentId: string, mintAddress: string): Promise<Option<AgentPositionRecord>> {
    const sql = this.#sql;

    const rows = await sql`
      select
        agent_id,
        mint_address,
        symbol,
        quantity_ui,
        avg_entry_price_usd,
        total_cost_usd,
        realized_pnl_usd,
        updated_at
      from agent_positions
      where agent_id = ${agentId}
        and mint_address = ${mintAddress}
    `;

    const parsed = z.array(positionRowSchema).parse(rows);
    const first = parsed[0];

    return first !== undefined ? some(mapPositionRow(first)) : none();
  }

  async upsertPosition(input: UpsertAgentPositionInput): Promise<AgentPositionRecord> {
    const sql = this.#sql;

    const rows = await sql`
      insert into agent_positions (
        agent_id,
        mint_address,
        symbol,
        quantity_ui,
        avg_entry_price_usd,
        total_cost_usd,
        realized_pnl_usd,
        updated_at
      )
      values (
        ${input.agentId},
        ${input.mintAddress},
        ${input.symbol},
        ${input.quantityUi},
        ${input.avgEntryPriceUsd},
        ${input.totalCostUsd},
        ${input.realizedPnlUsd},
        now()
      )
      on conflict (agent_id, mint_address)
      do update set
        symbol = excluded.symbol,
        quantity_ui = excluded.quantity_ui,
        avg_entry_price_usd = excluded.avg_entry_price_usd,
        total_cost_usd = excluded.total_cost_usd,
        realized_pnl_usd = excluded.realized_pnl_usd,
        updated_at = now()
      returning
        agent_id,
        mint_address,
        symbol,
        quantity_ui,
        avg_entry_price_usd,
        total_cost_usd,
        realized_pnl_usd,
        updated_at
    `;

    const parsed = z.array(positionRowSchema).min(1).parse(rows);
    const first = parsed[0];

    if (first === undefined) {
      throw new Error("Failed to upsert agent_positions row.");
    }

    return mapPositionRow(first);
  }
}

function mapPriceAlertRow(row: z.infer<typeof priceAlertRowSchema>): AgentPriceAlertRecord {
  return {
    id: row.id,
    agentId: row.agent_id,
    ownerWalletId: row.owner_wallet_id,
    mintAddress: row.mint_address,
    symbol: row.symbol,
    direction: row.direction,
    targetPriceUsd: row.target_price_usd,
    note: row.note,
    status: row.status,
    triggeredPriceUsd:
      row.triggered_price_usd !== undefined && row.triggered_price_usd !== null
        ? row.triggered_price_usd
        : undefined,
    createdAt: toIsoString(row.created_at),
    triggeredAt:
      row.triggered_at !== undefined && row.triggered_at !== null
        ? toIsoString(row.triggered_at)
        : undefined,
  };
}

function mapPositionRow(row: z.infer<typeof positionRowSchema>): AgentPositionRecord {
  return {
    agentId: row.agent_id,
    mintAddress: row.mint_address,
    symbol: row.symbol,
    quantityUi: row.quantity_ui,
    avgEntryPriceUsd: row.avg_entry_price_usd,
    totalCostUsd: row.total_cost_usd,
    realizedPnlUsd: row.realized_pnl_usd,
    updatedAt: toIsoString(row.updated_at),
  };
}
