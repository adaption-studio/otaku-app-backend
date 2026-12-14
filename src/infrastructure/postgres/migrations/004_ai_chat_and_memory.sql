-- =============================================================================
-- Migration 004: AI Chat Sessions, Messages & Persistent User Memory
-- Follows Postgres 17 best practices: UUIDv7 PKs, indexed foreign keys,
-- strict role CHECK constraints, JSONB UI message parts, and cascade deletes.
-- =============================================================================

create table if not exists ai_chat_sessions (
  id uuid primary key,
  wallet_id uuid not null references wallets(id) on delete cascade,
  title text not null default 'New Chat',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists ai_chat_sessions_wallet_updated_idx
  on ai_chat_sessions (wallet_id, updated_at desc);

create table if not exists ai_chat_messages (
  id uuid primary key,
  chat_id uuid not null references ai_chat_sessions(id) on delete cascade,
  wallet_id uuid not null references wallets(id) on delete cascade,
  local_id text not null,
  role text not null,
  content_text text not null default '',
  content_parts jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  constraint ai_chat_messages_role_chk check (role in ('user', 'assistant', 'system')),
  constraint ai_chat_messages_chat_local_unique unique (chat_id, local_id)
);

create index if not exists ai_chat_messages_chat_created_idx
  on ai_chat_messages (chat_id, created_at asc);

create table if not exists ai_user_memory (
  wallet_id uuid not null references wallets(id) on delete cascade,
  memory_key text not null,
  memory_value jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (wallet_id, memory_key)
);

create index if not exists ai_user_memory_wallet_idx
  on ai_user_memory (wallet_id);
