-- =============================================================================
-- Migration 006: Autonomous Agent Price Alerts & Position Cost-Basis Tracking
-- =============================================================================

create table if not exists agent_price_alerts (
  id uuid primary key,
  agent_id uuid not null references autonomous_agents(id) on delete cascade,
  owner_wallet_id uuid not null references wallets(id) on delete cascade,
  mint_address text not null,
  symbol text not null,
  direction text not null,
  target_price_usd double precision not null,
  note text not null default '',
  status text not null default 'active',
  triggered_price_usd double precision,
  created_at timestamptz not null default now(),
  triggered_at timestamptz,
  constraint agent_price_alerts_direction_chk
    check (direction in ('above', 'below')),
  constraint agent_price_alerts_status_chk
    check (status in ('active', 'triggered', 'cancelled')),
  constraint agent_price_alerts_target_positive_chk
    check (target_price_usd > 0)
);

create index if not exists agent_price_alerts_active_mint_idx
  on agent_price_alerts (status, mint_address);

create index if not exists agent_price_alerts_agent_status_idx
  on agent_price_alerts (agent_id, status, created_at desc);

create table if not exists agent_positions (
  agent_id uuid not null references autonomous_agents(id) on delete cascade,
  mint_address text not null,
  symbol text not null default '',
  quantity_ui double precision not null default 0,
  avg_entry_price_usd double precision not null default 0,
  total_cost_usd double precision not null default 0,
  realized_pnl_usd double precision not null default 0,
  updated_at timestamptz not null default now(),
  primary key (agent_id, mint_address),
  constraint agent_positions_qty_nonneg_chk check (quantity_ui >= 0),
  constraint agent_positions_avg_nonneg_chk check (avg_entry_price_usd >= 0),
  constraint agent_positions_cost_nonneg_chk check (total_cost_usd >= 0)
);
