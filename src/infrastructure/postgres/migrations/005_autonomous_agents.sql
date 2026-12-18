-- =============================================================================
-- Migration 005: Autonomous Agents & Activity Logs
-- Follows Postgres 17 best practices: UUIDv7 PKs, indexed foreign keys,
-- strict status/action CHECK constraints, GIN index for watch_wallets, and
-- transactional tombstone audit trail.
-- =============================================================================

create table if not exists autonomous_agents (
  id uuid primary key,
  owner_wallet_id uuid not null references wallets(id) on delete cascade,
  owner_public_key text not null,
  name text not null,
  system_instruction text not null,
  cdp_wallet_id text not null,
  cdp_wallet_address text not null unique,
  status text not null default 'active',
  deployment_ui_label text not null default 'Running',
  watch_wallets text[] not null default '{}',
  watch_twitter text[] not null default '{}',
  task_config jsonb not null default '{}'::jsonb,
  ai_model text not null default 'flash',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_active_at timestamptz,
  constraint autonomous_agents_status_chk
    check (status in ('deploying', 'active', 'stopped', 'failed'))
);

create index if not exists autonomous_agents_owner_created_idx
  on autonomous_agents (owner_wallet_id, created_at desc);

create index if not exists autonomous_agents_status_idx
  on autonomous_agents (status);

create index if not exists autonomous_agents_watch_wallets_gin_idx
  on autonomous_agents using gin (watch_wallets);

create table if not exists agent_actions (
  id uuid primary key,
  agent_id uuid not null references autonomous_agents(id) on delete cascade,
  owner_wallet_id uuid not null references wallets(id) on delete cascade,
  action_type text not null,
  message text not null,
  tx_signature text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint agent_actions_type_chk
    check (action_type in ('thought', 'buy', 'sell', 'swap', 'transfer', 'signal', 'alert', 'error', 'lifecycle', 'withdraw'))
);

create index if not exists agent_actions_agent_created_idx
  on agent_actions (agent_id, created_at desc);

create table if not exists deleted_agents_audit (
  id uuid primary key,
  original_agent_id uuid not null,
  owner_wallet_id uuid not null,
  agent_name text not null,
  cdp_wallet_address text not null,
  reason text not null,
  deleted_at timestamptz not null default now()
);

create index if not exists deleted_agents_audit_owner_idx
  on deleted_agents_audit (owner_wallet_id, deleted_at desc);
