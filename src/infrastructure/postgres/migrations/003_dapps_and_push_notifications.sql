-- =============================================================================
-- Migration 003: dApp Visit Analytics & Expo Push Device Tokens
-- Follows Postgres 17 best practices: UUIDv7 PKs, indexed foreign keys,
-- deterministic token_hash uniqueness per wallet, and CHECK constraints.
-- =============================================================================

create table if not exists push_tokens (
  id uuid primary key,
  wallet_id uuid not null references wallets(id) on delete cascade,
  push_token text not null,
  token_hash text not null,
  platform text not null default 'expo',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint push_tokens_platform_chk check (platform in ('expo', 'ios', 'android')),
  constraint push_tokens_wallet_token_unique unique (wallet_id, token_hash)
);

create index if not exists push_tokens_wallet_id_idx
  on push_tokens (wallet_id);

create index if not exists push_tokens_token_hash_idx
  on push_tokens (token_hash);

create table if not exists dapp_visit_counts (
  dapp_slug text primary key,
  visit_count bigint not null default 0,
  last_visited_at timestamptz not null default now(),
  constraint dapp_visit_counts_non_negative_chk check (visit_count >= 0)
);

create index if not exists dapp_visit_counts_rank_idx
  on dapp_visit_counts (visit_count desc);
