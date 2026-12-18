import { z } from "zod";

import type { SharedTokenMarketPrice, TokenPriceGateway } from "@/domain/portfolio/ports.ts";
import type { DisplayCurrencyCode } from "@/domain/shared/currencies.ts";
import type { Clock, KeyValueCache } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const PRICE_ENTRY_PREFIX = "price:pool:mint:";

const PRICE_RING_KEY = "price:pool:ring";

const FRESH_PRICE_TTL_MS = 60_000;

const STALE_CACHE_TTL_SECONDS = 300;

const RING_CACHE_TTL_SECONDS = 3_600;

const MAX_RING_MINTS = 500;

const UPSTREAM_BATCH_SIZE = 80;

const cachedPriceEntrySchema = z.object({
  price: z.object({
    mintAddress: z.string(),
    priceUsd: z.number(),
    priceChange24hPct: z.number(),
    marketCapUsd: z.number(),
  }),
  updatedAtMs: z.number(),
});

const ringListSchema = z.array(z.string()).max(MAX_RING_MINTS);

export interface SharedSolanaPricePoolDependencies {
  readonly upstream: TokenPriceGateway;
  readonly cache: KeyValueCache;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly freshTtlMs?: number | undefined;
}

export class SharedSolanaPricePool implements TokenPriceGateway {
  readonly #upstream: TokenPriceGateway;
  readonly #cache: KeyValueCache;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #freshTtlMs: number;
  readonly #inFlightByMint = new Map<string, Promise<void>>();

  constructor(deps: SharedSolanaPricePoolDependencies) {
    this.#upstream = deps.upstream;
    this.#cache = deps.cache;
    this.#clock = deps.clock;
    this.#logger = deps.logger;
    this.#freshTtlMs = Math.max(5_000, deps.freshTtlMs ?? FRESH_PRICE_TTL_MS);
  }

  async touchMints(mintAddresses: readonly string[]): Promise<void> {
    const incoming: string[] = [];
    const seen = new Set<string>();

    for (const rawMint of mintAddresses) {
      const clean = rawMint.trim();

      if (clean.length > 0 && !seen.has(clean)) {
        seen.add(clean);
        incoming.push(clean);
      }
    }

    if (incoming.length === 0) {
      return;
    }

    const currentRing = await this.#readRing();
    const merged: string[] = [];
    const mergedSet = new Set<string>();

    for (const mint of incoming) {
      mergedSet.add(mint);
      merged.push(mint);
    }

    for (const existing of currentRing) {
      if (!mergedSet.has(existing)) {
        mergedSet.add(existing);
        merged.push(existing);
      }

      if (merged.length >= MAX_RING_MINTS) {
        break;
      }
    }

    await this.#cache.writeString({
      key: PRICE_RING_KEY,
      value: JSON.stringify(merged),
      ttlSeconds: RING_CACHE_TTL_SECONDS,
    });
  }

  async refreshHotRing(extraMints: readonly string[] = []): Promise<number> {
    await this.touchMints(extraMints);
    const ring = await this.#readRing();

    if (ring.length === 0) {
      return 0;
    }

    const refreshed = await this.#fetchAndStoreBatches(ring);

    return refreshed.size;
  }

  async fetchTokenPrices(
    mintAddresses: readonly string[],
  ): Promise<Result<ReadonlyMap<string, SharedTokenMarketPrice>, AppError>> {
    const uniqueMints: string[] = [];
    const seen = new Set<string>();

    for (const rawMint of mintAddresses) {
      const clean = rawMint.trim();

      if (clean.length > 0 && !seen.has(clean)) {
        seen.add(clean);
        uniqueMints.push(clean);
      }
    }

    if (uniqueMints.length === 0) {
      return ok(new Map());
    }

    void this.touchMints(uniqueMints).catch(() => {});

    const nowMs = this.#clock.nowMs();
    const resultMap = new Map<string, SharedTokenMarketPrice>();
    const staleFallbackMap = new Map<string, SharedTokenMarketPrice>();
    const missingOrStale: string[] = [];
    const pendingWaits: Promise<void>[] = [];

    for (const mint of uniqueMints) {
      const cached = await this.#readCachedPrice(mint);

      if (cached !== undefined && nowMs - cached.updatedAtMs <= this.#freshTtlMs) {
        resultMap.set(mint, cached.price);
        continue;
      }

      if (cached !== undefined) {
        staleFallbackMap.set(mint, cached.price);
      }

      const inFlight = this.#inFlightByMint.get(mint);

      if (inFlight !== undefined) {
        pendingWaits.push(inFlight);
      } else {
        missingOrStale.push(mint);
      }
    }

    if (missingOrStale.length > 0) {
      const batchPromise = this.#fetchAndStoreBatches(missingOrStale)
        .then((fetched) => {
          for (const [mint, price] of fetched.entries()) {
            resultMap.set(mint, price);
          }
        })
        .finally(() => {
          for (const mint of missingOrStale) {
            if (this.#inFlightByMint.get(mint) === batchPromise) {
              this.#inFlightByMint.delete(mint);
            }
          }
        });

      for (const mint of missingOrStale) {
        this.#inFlightByMint.set(mint, batchPromise);
      }

      pendingWaits.push(batchPromise);
    }

    await Promise.all(pendingWaits);

    for (const mint of uniqueMints) {
      if (resultMap.has(mint)) {
        continue;
      }

      const populated = await this.#readCachedPrice(mint);

      if (populated !== undefined) {
        resultMap.set(mint, populated.price);
        continue;
      }

      const stale = staleFallbackMap.get(mint);

      if (stale !== undefined) {
        resultMap.set(mint, stale);
      }
    }

    if (resultMap.size === 0 && missingOrStale.length > 0) {
      return err(AppError.upstream("Shared Solana price pool could not resolve live token prices."));
    }

    return ok(resultMap);
  }

  async fetchUsdConversionRates(): Promise<Result<ReadonlyMap<DisplayCurrencyCode, number>, AppError>> {
    return this.#upstream.fetchUsdConversionRates();
  }

  async #fetchAndStoreBatches(
    mints: readonly string[],
  ): Promise<ReadonlyMap<string, SharedTokenMarketPrice>> {
    const collected = new Map<string, SharedTokenMarketPrice>();
    const updatedAtMs = this.#clock.nowMs();

    for (let offset = 0; offset < mints.length; offset += UPSTREAM_BATCH_SIZE) {
      const chunk = mints.slice(offset, offset + UPSTREAM_BATCH_SIZE);
      const upstreamRes = await this.#upstream.fetchTokenPrices(chunk);

      if (!upstreamRes.ok) {
        this.#logger.warn({
          event: "price_pool.upstream_batch_degraded",
          context: { chunkSize: chunk.length, code: upstreamRes.error.code },
          detail: upstreamRes.error.message,
        });
        continue;
      }

      for (const [mint, price] of upstreamRes.value.entries()) {
        collected.set(mint, price);
        await this.#cache.writeString({
          key: `${PRICE_ENTRY_PREFIX}${mint}`,
          value: JSON.stringify({ price, updatedAtMs }),
          ttlSeconds: STALE_CACHE_TTL_SECONDS,
        });
      }
    }

    return collected;
  }

  async #readCachedPrice(
    mint: string,
  ): Promise<{ readonly price: SharedTokenMarketPrice; readonly updatedAtMs: number } | undefined> {
    const raw = await this.#cache.readString(`${PRICE_ENTRY_PREFIX}${mint}`);

    if (!raw.present) {
      return undefined;
    }

    try {
      const parsed = cachedPriceEntrySchema.safeParse(JSON.parse(raw.value));

      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  async #readRing(): Promise<readonly string[]> {
    const raw = await this.#cache.readString(PRICE_RING_KEY);

    if (!raw.present) {
      return [];
    }

    try {
      const parsed = ringListSchema.safeParse(JSON.parse(raw.value));

      return parsed.success ? parsed.data : [];
    } catch {
      return [];
    }
  }
}
