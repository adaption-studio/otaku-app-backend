-- =============================================================================
-- Migration 002: Phase 3 — Portfolio 7-Day Balance Snapshots & Helius Webhooks
-- Follows Postgres 17 best practices: UUIDv7 PKs, indexed foreign keys,
-- numeric(20, 6) for exact USD snapshots, and shard tracking for 100k-wallet
-- Helius Enhanced Webhooks.
-- =============================================================================

create table if not exists portfolio_balance_snapshots (
  id uuid primary key,
  wallet_id uuid not null references wallets(id) on delete cascade,
  usd_value numeric(20, 6) not null,
  recorded_at timestamptz not null default now(),
  constraint portfolio_snapshots_non_negative_chk check (usd_value >= 0)
);

create index if not exists portfolio_snapshots_wallet_time_idx
  on portfolio_balance_snapshots (wallet_id, recorded_at desc);

create index if not exists portfolio_snapshots_recorded_at_idx
  on portfolio_balance_snapshots (recorded_at);

create table if not exists helius_webhook_shards (
  shard_index integer primary key,
  webhook_id text not null unique,
  address_count integer not null default 0,
  updated_at timestamptz not null default now(),
  constraint helius_webhook_shards_non_negative_chk check (
    shard_index >= 0 and address_count >= 0
  )
);
