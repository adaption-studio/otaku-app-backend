import type { WalletLifecycleHook } from "@/application/auth/authUseCases.ts";
import type {
  HeliusWebhookGateway,
  WebhookAddressRegistryRepository,
} from "@/domain/portfolio/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";

const MAX_ADDRESSES_PER_HELIUS_WEBHOOK = 100_000;

const DEFAULT_SYNC_DEBOUNCE_MS = 2_500;

export interface HeliusWebhookSyncDependencies {
  readonly enabled: boolean;
  readonly targetWebhookUrl: string;
  readonly webhookSecret: string;
  readonly registry: WebhookAddressRegistryRepository;
  readonly getExtraAddresses?: (() => Promise<readonly string[]>) | undefined;
  readonly gateway: HeliusWebhookGateway;
  readonly logger: Logger;
  readonly debounceMs?: number | undefined;
}

export class HeliusWebhookSyncService implements WalletLifecycleHook {
  readonly #enabled: boolean;
  readonly #targetWebhookUrl: string;
  readonly #authHeaderValue: string;
  readonly #registry: WebhookAddressRegistryRepository;
  readonly #getExtraAddresses: (() => Promise<readonly string[]>) | undefined;
  readonly #gateway: HeliusWebhookGateway;
  readonly #logger: Logger;
  readonly #debounceMs: number;
  #debounceTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  #activeSyncPromise: Promise<void> | undefined = undefined;
  #resyncRequested = false;

  constructor(deps: HeliusWebhookSyncDependencies) {
    this.#enabled = deps.enabled;
    this.#targetWebhookUrl = deps.targetWebhookUrl;
    this.#authHeaderValue = `Bearer ${deps.webhookSecret}`;
    this.#registry = deps.registry;
    this.#getExtraAddresses = deps.getExtraAddresses;
    this.#gateway = deps.gateway;
    this.#logger = deps.logger;
    this.#debounceMs = deps.debounceMs ?? DEFAULT_SYNC_DEBOUNCE_MS;
  }

  onWalletRegistered(_publicKey: string): void {
    this.scheduleSync();
  }

  onWalletDeleted(_publicKey: string): void {
    this.scheduleSync();
  }

  scheduleSync(): void {
    if (!this.#enabled) {
      return;
    }

    if (this.#debounceTimer !== undefined) {
      return;
    }

    this.#debounceTimer = setTimeout(() => {
      this.#debounceTimer = undefined;
      void this.syncNow();
    }, this.#debounceMs);
  }

  stop(): void {
    if (this.#debounceTimer !== undefined) {
      clearTimeout(this.#debounceTimer);
      this.#debounceTimer = undefined;
    }
  }

  async syncNow(): Promise<void> {
    if (!this.#enabled) {
      return;
    }

    if (this.#activeSyncPromise !== undefined) {
      this.#resyncRequested = true;
      await this.#activeSyncPromise;

      return;
    }

    this.#activeSyncPromise = this.#executeSyncLoop().finally(() => {
      this.#activeSyncPromise = undefined;
    });

    await this.#activeSyncPromise;
  }

  async #executeSyncLoop(): Promise<void> {
    do {
      this.#resyncRequested = false;
      await this.#runSingleSyncPass();
    } while (this.#resyncRequested);
  }

  async #runSingleSyncPass(): Promise<void> {
    try {
      const walletAddresses = await this.#registry.listAllWalletPublicKeys();

      const extraAddresses =
        this.#getExtraAddresses !== undefined ? await this.#getExtraAddresses() : [];

      const allAddresses = [...new Set([...walletAddresses, ...extraAddresses])];
      const existingShards = await this.#registry.listWebhookShards();
      const shardByIndex = new Map(existingShards.map((shard) => [shard.shardIndex, shard]));

      const requiredShardCount = Math.ceil(allAddresses.length / MAX_ADDRESSES_PER_HELIUS_WEBHOOK);

      for (let shardIndex = 0; shardIndex < requiredShardCount; shardIndex += 1) {
        const startOffset = shardIndex * MAX_ADDRESSES_PER_HELIUS_WEBHOOK;
        const slice = allAddresses.slice(startOffset, startOffset + MAX_ADDRESSES_PER_HELIUS_WEBHOOK);
        const existing = shardByIndex.get(shardIndex);

        if (existing === undefined) {
          const created = await this.#gateway.createEnhancedWebhook({
            webhookUrl: this.#targetWebhookUrl,
            authHeader: this.#authHeaderValue,
            accountAddresses: slice,
          });

          if (!created.ok) {
            this.#logger.error({
              event: "helius.webhook_create_failed",
              detail: created.error.message,
            });

            continue;
          }

          await this.#registry.upsertWebhookShard({
            shardIndex,
            webhookId: created.value.webhookId,
            addressCount: slice.length,
          });

          continue;
        }

        const updated = await this.#gateway.updateEnhancedWebhook({
          webhookId: existing.webhookId,
          webhookUrl: this.#targetWebhookUrl,
          authHeader: this.#authHeaderValue,
          accountAddresses: slice,
        });

        if (!updated.ok) {
          this.#logger.error({
            event: "helius.webhook_update_failed",
            detail: `shard=${shardIndex} reason=${updated.error.message}`,
          });

          continue;
        }

        await this.#registry.upsertWebhookShard({
          shardIndex,
          webhookId: existing.webhookId,
          addressCount: slice.length,
        });
      }

      for (const shard of existingShards) {
        if (shard.shardIndex >= requiredShardCount) {
          const deleted = await this.#gateway.deleteWebhook(shard.webhookId);

          if (deleted.ok) {
            await this.#registry.deleteWebhookShard(shard.shardIndex);
          }
        }
      }
    } catch (error) {
      this.#logger.error({
        event: "helius.webhook_sync_fault",
        detail: error instanceof Error ? error.message : "unknown_sync_fault",
      });
    }
  }
}
