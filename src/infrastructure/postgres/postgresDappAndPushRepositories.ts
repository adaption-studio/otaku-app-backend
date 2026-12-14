import type { SQL } from "bun";
import { z } from "zod";

import type { DappVisitRepository } from "@/domain/dapps/ports.ts";
import type {
  PushTokenRepository,
  RegisteredPushTokenRecord,
  UpsertPushTokenInput,
} from "@/domain/push/ports.ts";

const visitRowSchema = z.object({
  dapp_slug: z.string(),
  visit_count: z.union([z.number(), z.string()]),
});

const pushTokenRowSchema = z.object({
  id: z.string(),
  wallet_id: z.string(),
  push_token: z.string(),
  token_hash: z.string(),
  platform: z.enum(["expo", "ios", "android"]),
  created_at: z.union([z.date(), z.string()]),
  updated_at: z.union([z.date(), z.string()]),
});

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function mapPushTokenRow(row: z.infer<typeof pushTokenRowSchema>): RegisteredPushTokenRecord {
  return {
    id: row.id,
    walletId: row.wallet_id,
    pushToken: row.push_token,
    tokenHash: row.token_hash,
    platform: row.platform,
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

export class PostgresDappVisitRepository implements DappVisitRepository {
  readonly #sql: SQL;

  constructor(sql: SQL) {
    this.#sql = sql;
  }

  async recordVisit(dappSlug: string): Promise<void> {
    const sql = this.#sql;

    await sql`
      insert into dapp_visit_counts (dapp_slug, visit_count, last_visited_at)
      values (${dappSlug}, 1, now())
      on conflict (dapp_slug) do update set
        visit_count = dapp_visit_counts.visit_count + 1,
        last_visited_at = now()
    `;
  }

  async listVisitCounts(): Promise<ReadonlyMap<string, number>> {
    const sql = this.#sql;

    const rows = await sql`
      select dapp_slug, visit_count
      from dapp_visit_counts
      order by visit_count desc
    `;

    const parsed = z.array(visitRowSchema).parse(rows);
    const counts = new Map<string, number>();

    for (const row of parsed) {
      const numeric = Number(row.visit_count);

      if (Number.isFinite(numeric) && numeric >= 0) {
        counts.set(row.dapp_slug, numeric);
      }
    }

    return counts;
  }
}

export class PostgresPushTokenRepository implements PushTokenRepository {
  readonly #sql: SQL;

  constructor(sql: SQL) {
    this.#sql = sql;
  }

  async upsertToken(input: UpsertPushTokenInput): Promise<RegisteredPushTokenRecord> {
    const sql = this.#sql;

    const rows = await sql`
      insert into push_tokens (
        id,
        wallet_id,
        push_token,
        token_hash,
        platform,
        created_at,
        updated_at
      )
      values (
        ${input.id},
        ${input.walletId},
        ${input.pushToken},
        ${input.tokenHash},
        ${input.platform},
        ${input.now},
        ${input.now}
      )
      on conflict (wallet_id, token_hash) do update set
        push_token = excluded.push_token,
        platform = excluded.platform,
        updated_at = excluded.updated_at
      returning id, wallet_id, push_token, token_hash, platform, created_at, updated_at
    `;

    const parsed = z.array(pushTokenRowSchema).min(1).parse(rows);
    const first = parsed[0];

    if (first === undefined) {
      throw new Error("PostgreSQL upsert into push_tokens returned no rows.");
    }

    return mapPushTokenRow(first);
  }

  async deleteToken(walletId: string, tokenHash: string): Promise<boolean> {
    const sql = this.#sql;

    const rows = await sql`
      delete from push_tokens
      where wallet_id = ${walletId}
        and token_hash = ${tokenHash}
      returning id
    `;

    const parsed = z.array(z.object({ id: z.string() })).parse(rows);

    return parsed.length > 0;
  }

  async deleteByTokenHash(tokenHash: string): Promise<void> {
    const sql = this.#sql;

    await sql`
      delete from push_tokens
      where token_hash = ${tokenHash}
    `;
  }

  async listTokensForWallet(walletId: string): Promise<readonly RegisteredPushTokenRecord[]> {
    const sql = this.#sql;

    const rows = await sql`
      select id, wallet_id, push_token, token_hash, platform, created_at, updated_at
      from push_tokens
      where wallet_id = ${walletId}
      order by updated_at desc
    `;

    const parsed = z.array(pushTokenRowSchema).parse(rows);
    const results: RegisteredPushTokenRecord[] = [];

    for (const row of parsed) {
      results.push(mapPushTokenRow(row));
    }

    return results;
  }
}
