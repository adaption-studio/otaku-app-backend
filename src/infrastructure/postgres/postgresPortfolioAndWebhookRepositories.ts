import type { SQL } from "bun";
import { z } from "zod";

import type {
  BalanceHistoryPointRecord,
  BalanceSnapshotRepository,
  HeliusWebhookShardRecord,
  WebhookAddressRegistryRepository,
} from "@/domain/portfolio/ports.ts";
import { none, some, type Option } from "@/shared/result.ts";

const snapshotRowSchema = z.object({
  usd_value: z.coerce.number(),
  recorded_at: z.union([z.string(), z.date()]),
});

const pubkeyRowSchema = z.object({
  public_key: z.string(),
});

const walletIdRowSchema = z.object({
  id: z.string(),
});

const shardRowSchema = z.object({
  shard_index: z.coerce.number().int(),
  webhook_id: z.string(),
  address_count: z.coerce.number().int(),
});

export class PostgresBalanceSnapshotRepository implements BalanceSnapshotRepository {
  readonly #sql: SQL;

  constructor(sql: SQL) {
    this.#sql = sql;
  }

  async recordSnapshot(input: {
    readonly id: string;
    readonly walletId: string;
    readonly usdValue: number;
    readonly recordedAt: Date;
  }): Promise<void> {
    const sql = this.#sql;

    await sql`
      insert into portfolio_balance_snapshots (id, wallet_id, usd_value, recorded_at)
      values (${input.id}, ${input.walletId}, ${input.usdValue}, ${input.recordedAt.toISOString()})
    `;
  }

  async listSnapshotsSince(
    walletId: string,
    since: Date,
  ): Promise<readonly BalanceHistoryPointRecord[]> {
    const sql = this.#sql;

    const rows = await sql`
      select usd_value, recorded_at
      from portfolio_balance_snapshots
      where wallet_id = ${walletId}
        and recorded_at >= ${since.toISOString()}
      order by recorded_at asc
      limit 500
    `;

    const parsed = z.array(snapshotRowSchema).parse(rows);
    const points: BalanceHistoryPointRecord[] = [];

    for (const row of parsed) {
      const ts = row.recorded_at instanceof Date
        ? row.recorded_at.getTime()
        : new Date(row.recorded_at).getTime();

      points.push({
        timestamp: ts,
        usdValue: Number(row.usd_value.toFixed(2)),
      });
    }

    return points;
  }
}

export class PostgresWebhookAddressRegistryRepository implements WebhookAddressRegistryRepository {
  readonly #sql: SQL;

  constructor(sql: SQL) {
    this.#sql = sql;
  }

  async listAllWalletPublicKeys(): Promise<readonly string[]> {
    const sql = this.#sql;

    const rows = await sql`
      select public_key
      from wallets
      order by created_at asc
    `;

    const parsed = z.array(pubkeyRowSchema).parse(rows);
    const keys: string[] = [];

    for (const row of parsed) {
      keys.push(row.public_key);
    }

    return keys;
  }

  async findWalletIdByPublicKey(publicKey: string): Promise<Option<string>> {
    const sql = this.#sql;

    const rows = await sql`
      select id
      from wallets
      where public_key = ${publicKey}
      limit 1
    `;

    const parsed = z.array(walletIdRowSchema).parse(rows);
    const first = parsed[0];

    return first === undefined ? none() : some(first.id);
  }

  async listWebhookShards(): Promise<readonly HeliusWebhookShardRecord[]> {
    const sql = this.#sql;

    const rows = await sql`
      select shard_index, webhook_id, address_count
      from helius_webhook_shards
      order by shard_index asc
    `;

    const parsed = z.array(shardRowSchema).parse(rows);
    const shards: HeliusWebhookShardRecord[] = [];

    for (const row of parsed) {
      shards.push({
        shardIndex: row.shard_index,
        webhookId: row.webhook_id,
        addressCount: row.address_count,
      });
    }

    return shards;
  }

  async upsertWebhookShard(shard: HeliusWebhookShardRecord): Promise<void> {
    const sql = this.#sql;

    await sql`
      insert into helius_webhook_shards (shard_index, webhook_id, address_count, updated_at)
      values (${shard.shardIndex}, ${shard.webhookId}, ${shard.addressCount}, now())
      on conflict (shard_index) do update set
        webhook_id = excluded.webhook_id,
        address_count = excluded.address_count,
        updated_at = now()
    `;
  }

  async deleteWebhookShard(shardIndex: number): Promise<void> {
    const sql = this.#sql;

    await sql`
      delete from helius_webhook_shards
      where shard_index = ${shardIndex}
    `;
  }
}
