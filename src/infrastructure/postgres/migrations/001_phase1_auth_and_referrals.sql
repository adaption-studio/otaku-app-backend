-- =============================================================================
-- Migration 001: Phase 1 — Non-Custodial SIWS Wallet Auth, Sessions & Referrals
-- Follows Postgres 17 best practices: lowercase identifiers, timestamptz,
-- text with explicit check bounds, UUIDv7 PKs, and indexed foreign keys.
-- =============================================================================

create table if not exists wallets (
  id uuid primary key,
  public_key text not null unique,
  referral_code text not null unique,
  phoenix_onboarded boolean not null default false,
  created_at timestamptz not null default now(),
  constraint wallets_public_key_len_chk check (char_length(public_key) between 32 and 44),
  constraint wallets_referral_code_len_chk check (char_length(referral_code) between 6 and 20)
);

create index if not exists wallets_referral_code_upper_idx
  on wallets (upper(referral_code));

create table if not exists wallet_profiles (
  wallet_id uuid primary key references wallets(id) on delete cascade,
  username text not null,
  display_name text,
  avatar_url text,
  language text not null default 'en',
  currency text not null default 'USD',
  transaction_alerts boolean not null default true,
  market_alerts boolean not null default true,
  security_alerts boolean not null default true,
  updated_at timestamptz not null default now(),
  constraint wallet_profiles_username_len_chk check (char_length(username) between 3 and 32)
);

create unique index if not exists wallet_profiles_username_lower_uidx
  on wallet_profiles (lower(username));

create table if not exists auth_sessions (
  id uuid primary key,
  wallet_id uuid not null references wallets(id) on delete cascade,
  family_id uuid not null,
  refresh_token_hash text not null unique,
  replaced_by_session_id uuid references auth_sessions(id) on delete set null,
  revoked_at timestamptz,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint auth_sessions_hash_len_chk check (char_length(refresh_token_hash) = 64)
);

create index if not exists auth_sessions_wallet_id_idx
  on auth_sessions (wallet_id);

create index if not exists auth_sessions_family_id_idx
  on auth_sessions (family_id);

create index if not exists auth_sessions_replaced_by_idx
  on auth_sessions (replaced_by_session_id)
  where replaced_by_session_id is not null;

create index if not exists auth_sessions_active_expires_idx
  on auth_sessions (expires_at)
  where revoked_at is null;

create table if not exists referral_attributions (
  referred_wallet_id uuid primary key references wallets(id) on delete cascade,
  referrer_wallet_id uuid not null references wallets(id) on delete cascade,
  referral_code text not null,
  created_at timestamptz not null default now(),
  constraint referral_attributions_no_self_chk check (referred_wallet_id <> referrer_wallet_id)
);

create index if not exists referral_attributions_referrer_idx
  on referral_attributions (referrer_wallet_id, created_at desc);

create table if not exists gamification_stats (
  wallet_id uuid primary key references wallets(id) on delete cascade,
  total_points bigint not null default 0,
  total_transactions bigint not null default 0,
  tier text not null default 'newcomer',
  updated_at timestamptz not null default now(),
  constraint gamification_stats_non_negative_chk check (total_points >= 0 and total_transactions >= 0)
);

create table if not exists gamification_events (
  id uuid primary key,
  wallet_id uuid not null references wallets(id) on delete cascade,
  event_key text not null unique,
  kind text not null,
  points bigint not null,
  created_at timestamptz not null default now()
);

create index if not exists gamification_events_wallet_id_idx
  on gamification_events (wallet_id, created_at desc);
