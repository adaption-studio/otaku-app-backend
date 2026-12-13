import type { SQL } from "bun";
import { z } from "zod";

import type {
  GamificationRankRecord,
  GamificationStatsRecord,
  LeaderboardEntryRecord,
  ProfileUpdatePatch,
  UserProfileRecord,
  UserProfileRepository,
} from "@/domain/profile/ports.ts";
import { AppError } from "@/shared/errors.ts";
import { err, fromNullable, none, ok, some, type Option, type Result } from "@/shared/result.ts";

const profileRowSchema = z.object({
  wallet_id: z.string(),
  public_key: z.string(),
  username: z.string(),
  display_name: z.string().nullable(),
  avatar_url: z.string().nullable(),
  language: z.string(),
  currency: z.string(),
  transaction_alerts: z.boolean(),
  market_alerts: z.boolean(),
  security_alerts: z.boolean(),
  updated_at: z.union([z.string(), z.date()]),
});

const statsRowSchema = z.object({
  total_points: z.coerce.number().int(),
  total_transactions: z.coerce.number().int(),
  tier: z.string(),
  rank: z.coerce.number().int(),
  updated_at: z.union([z.string(), z.date()]),
});

const breakdownRowSchema = z.object({
  kind: z.string(),
  event_count: z.coerce.number().int(),
});

const rankRowSchema = z.object({
  rank: z.coerce.number().int(),
  total_users: z.coerce.number().int(),
});

const leaderboardRowSchema = z.object({
  rank: z.coerce.number().int(),
  username: z.string(),
  avatar_url: z.string().nullable(),
  total_points: z.coerce.number().int(),
  tier: z.string(),
});

function toIsoTimestamp(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

function mapProfileRow(row: z.infer<typeof profileRowSchema>): UserProfileRecord {
  return {
    walletId: row.wallet_id,
    publicKey: row.public_key,
    username: row.username,
    displayName: fromNullable(row.display_name),
    avatarUrl: fromNullable(row.avatar_url),
    language: row.language,
    currency: row.currency,
    transactionAlerts: row.transaction_alerts,
    marketAlerts: row.market_alerts,
    securityAlerts: row.security_alerts,
    updatedAtIso: toIsoTimestamp(row.updated_at),
  };
}

export class PostgresUserProfileRepository implements UserProfileRepository {
  readonly #sql: SQL;

  constructor(sql: SQL) {
    this.#sql = sql;
  }

  async findProfileByWalletId(walletId: string): Promise<Option<UserProfileRecord>> {
    const sql = this.#sql;

    const rows = await sql`
      select
        p.wallet_id,
        w.public_key,
        p.username,
        p.display_name,
        p.avatar_url,
        p.language,
        p.currency,
        p.transaction_alerts,
        p.market_alerts,
        p.security_alerts,
        p.updated_at
      from wallet_profiles p
      inner join wallets w on w.id = p.wallet_id
      where p.wallet_id = ${walletId}
      limit 1
    `;

    const parsed = z.array(profileRowSchema).parse(rows);
    const first = parsed[0];

    return first === undefined ? none() : some(mapProfileRow(first));
  }

  async isUsernameAvailable(username: string, excludeWalletId?: string): Promise<boolean> {
    const sql = this.#sql;

    if (excludeWalletId === undefined) {
      const rows = await sql`
        select wallet_id
        from wallet_profiles
        where lower(username) = lower(${username})
        limit 1
      `;

      return z.array(z.object({ wallet_id: z.string() })).parse(rows).length === 0;
    }

    const rows = await sql`
      select wallet_id
      from wallet_profiles
      where lower(username) = lower(${username})
        and wallet_id <> ${excludeWalletId}
      limit 1
    `;

    return z.array(z.object({ wallet_id: z.string() })).parse(rows).length === 0;
  }

  async updateProfile(patch: ProfileUpdatePatch): Promise<Result<UserProfileRecord, AppError>> {
    const existing = await this.findProfileByWalletId(patch.walletId);

    if (!existing.present) {
      return err(AppError.notFound("Wallet profile not found."));
    }

    const current = existing.value;
    const nextUsername = patch.username ?? current.username;

    const nextDisplayName = patch.displayName !== undefined
      ? (patch.displayName.present ? patch.displayName.value : null)
      : (current.displayName.present ? current.displayName.value : null);

    const nextLanguage = patch.language ?? current.language;
    const nextCurrency = patch.currency ?? current.currency;
    const nextTxAlerts = patch.transactionAlerts ?? current.transactionAlerts;
    const nextMarketAlerts = patch.marketAlerts ?? current.marketAlerts;
    const nextSecurityAlerts = patch.securityAlerts ?? current.securityAlerts;

    try {
      const sql = this.#sql;

      await sql`
        update wallet_profiles
        set
          username = ${nextUsername},
          display_name = ${nextDisplayName},
          language = ${nextLanguage},
          currency = ${nextCurrency},
          transaction_alerts = ${nextTxAlerts},
          market_alerts = ${nextMarketAlerts},
          security_alerts = ${nextSecurityAlerts},
          updated_at = now()
        where wallet_id = ${patch.walletId}
      `;
    } catch (error) {
      const message = error instanceof Error ? error.message : "";

      if (message.includes("wallet_profiles_username_lower_uidx")) {
        return err(AppError.conflict("Username is already taken."));
      }

      throw error;
    }

    const updated = await this.findProfileByWalletId(patch.walletId);

    if (!updated.present) {
      return err(AppError.notFound("Wallet profile not found."));
    }

    return ok(updated.value);
  }

  async updateAvatarUrl(
    walletId: string,
    avatarUrl: string,
  ): Promise<Result<UserProfileRecord, AppError>> {
    const sql = this.#sql;

    await sql`
      update wallet_profiles
      set avatar_url = ${avatarUrl}, updated_at = now()
      where wallet_id = ${walletId}
    `;

    const updated = await this.findProfileByWalletId(walletId);

    if (!updated.present) {
      return err(AppError.notFound("Wallet profile not found."));
    }

    return ok(updated.value);
  }

  async getGamificationStats(walletId: string): Promise<Option<GamificationStatsRecord>> {
    const sql = this.#sql;

    const rows = await sql`
      with ranked as (
        select
          wallet_id,
          total_points,
          total_transactions,
          tier,
          updated_at,
          dense_rank() over (order by total_points desc, wallet_id asc) as rank
        from gamification_stats
      )
      select total_points, total_transactions, tier, rank, updated_at
      from ranked
      where wallet_id = ${walletId}
      limit 1
    `;

    const parsed = z.array(statsRowSchema).parse(rows);
    const first = parsed[0];

    if (first === undefined) {
      return none();
    }

    const breakdownRows = await sql`
      select kind, count(*)::int as event_count
      from gamification_events
      where wallet_id = ${walletId}
      group by kind
    `;

    const breakdown: Record<string, number> = {};

    for (const row of z.array(breakdownRowSchema).parse(breakdownRows)) {
      breakdown[row.kind] = row.event_count;
    }

    const updatedDate = first.updated_at instanceof Date
      ? first.updated_at
      : new Date(first.updated_at);

    return some({
      totalPoints: first.total_points,
      totalTransactions: first.total_transactions,
      rank: first.rank,
      tier: first.tier,
      transactionBreakdown: breakdown,
      lastUpdatedMs: updatedDate.getTime(),
    });
  }

  async getGamificationRank(walletId: string): Promise<Option<GamificationRankRecord>> {
    const sql = this.#sql;

    const rows = await sql`
      with ranked as (
        select
          wallet_id,
          dense_rank() over (order by total_points desc, wallet_id asc) as rank,
          count(*) over () as total_users
        from gamification_stats
      )
      select rank, total_users
      from ranked
      where wallet_id = ${walletId}
      limit 1
    `;

    const parsed = z.array(rankRowSchema).parse(rows);
    const first = parsed[0];

    if (first === undefined) {
      return none();
    }

    return some({ rank: first.rank, totalUsers: first.total_users });
  }

  async getLeaderboard(limit: number): Promise<readonly LeaderboardEntryRecord[]> {
    const sql = this.#sql;

    const rows = await sql`
      select
        dense_rank() over (order by g.total_points desc, g.wallet_id asc) as rank,
        p.username,
        p.avatar_url,
        g.total_points,
        g.tier
      from gamification_stats g
      inner join wallet_profiles p on p.wallet_id = g.wallet_id
      order by g.total_points desc, g.wallet_id asc
      limit ${limit}
    `;

    const parsed = z.array(leaderboardRowSchema).parse(rows);
    const entries: LeaderboardEntryRecord[] = [];

    for (const row of parsed) {
      entries.push({
        rank: row.rank,
        username: row.username,
        avatarUrl: fromNullable(row.avatar_url),
        totalPoints: row.total_points,
        tier: row.tier,
      });
    }

    return entries;
  }
}
