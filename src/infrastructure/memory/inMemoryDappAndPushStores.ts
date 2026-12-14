import type { DappVisitRepository } from "@/domain/dapps/ports.ts";
import type {
  PushNotificationJob,
  PushNotificationQueue,
  PushTokenRepository,
  RegisteredPushTokenRecord,
  UpsertPushTokenInput,
} from "@/domain/push/ports.ts";

export class InMemoryDappVisitRepository implements DappVisitRepository {
  readonly #counts = new Map<string, number>();

  async recordVisit(dappSlug: string): Promise<void> {
    this.#counts.set(dappSlug, (this.#counts.get(dappSlug) ?? 0) + 1);
  }

  async listVisitCounts(): Promise<ReadonlyMap<string, number>> {
    return new Map(this.#counts);
  }
}

export class InMemoryPushTokenRepository implements PushTokenRepository {
  readonly #records = new Map<string, RegisteredPushTokenRecord>();

  async upsertToken(input: UpsertPushTokenInput): Promise<RegisteredPushTokenRecord> {
    const compositeKey = `${input.walletId}:${input.tokenHash}`;
    const existing = this.#records.get(compositeKey);

    const record: RegisteredPushTokenRecord = {
      id: existing?.id ?? input.id,
      walletId: input.walletId,
      pushToken: input.pushToken,
      tokenHash: input.tokenHash,
      platform: input.platform,
      createdAt: existing?.createdAt ?? input.now,
      updatedAt: input.now,
    };

    this.#records.set(compositeKey, record);

    return record;
  }

  async deleteToken(walletId: string, tokenHash: string): Promise<boolean> {
    return this.#records.delete(`${walletId}:${tokenHash}`);
  }

  async deleteByTokenHash(tokenHash: string): Promise<void> {
    for (const [key, value] of this.#records.entries()) {
      if (value.tokenHash === tokenHash) {
        this.#records.delete(key);
      }
    }
  }

  async listTokensForWallet(walletId: string): Promise<readonly RegisteredPushTokenRecord[]> {
    const items: RegisteredPushTokenRecord[] = [];

    for (const record of this.#records.values()) {
      if (record.walletId === walletId) {
        items.push(record);
      }
    }

    return items;
  }
}

export class InMemoryPushNotificationQueue implements PushNotificationQueue {
  readonly jobs: PushNotificationJob[] = [];

  async enqueue(job: PushNotificationJob): Promise<void> {
    this.jobs.push(job);
  }
}
