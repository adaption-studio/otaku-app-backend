import { z } from "zod";

import {
  type BalanceHistoryPointRecord,
  type BalanceSnapshotRepository,
  type EnrichedTokenTransferView,
  type EnrichedTransactionView,
  type NftCollectionMarketStats,
  type NftCollectionMetadataGateway,
  type PortfolioCollectibleView,
  type PortfolioTokenView,
  type RawCollectibleHolding,
  type RawFungibleHolding,
  type SharedTokenMarketPrice,
  type SolanaDomainResolver,
  type TokenPriceGateway,
  type TransactionHistoryGateway,
  type TransactionHistoryPage,
  type UnifiedPortfolioView,
  type WalletHoldingsGateway,
  type WalletHoldingsSnapshot,
  type WebhookAddressRegistryRepository,
  WRAPPED_SOL_MINT,
} from "@/domain/portfolio/ports.ts";
import type { UserProfileRepository } from "@/domain/profile/ports.ts";
import type { PushNotificationQueue } from "@/domain/push/ports.ts";
import {
  type DisplayCurrencyCode,
  type DisplayCurrencySpec,
  formatCurrencyAmount,
  parseDisplayCurrencyCode,
  resolveDisplayCurrencySpec,
  roundCurrencyAmount,
} from "@/domain/shared/currencies.ts";
import type { Clock, KeyValueCache } from "@/domain/shared/ports.ts";
import type { WalletEventPublisher } from "@/domain/swap/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { AppError } from "@/shared/errors.ts";
import { err, fromNullable, none, ok, some, type Option, type Result } from "@/shared/result.ts";

const HOLDINGS_CACHE_TTL_SECONDS = 3_600;

const NO_CACHE_COOLDOWN_SECONDS = 15;

const SHARED_PRICE_CACHE_TTL_SECONDS = 90;

const FX_FRESH_TTL_SECONDS = 600;

const FX_STALE_TTL_SECONDS = 3_600;

const NFT_COLLECTION_MAP_TTL_SECONDS = 86_400;

const NFT_COLLECTION_STATS_TTL_SECONDS = 3_600;

const SNAPSHOT_WRITE_GATE_SECONDS = 1_800;

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1_000;

const TX_HEAD_CACHE_TTL_SECONDS = 60;

const TX_CURSOR_CACHE_TTL_SECONDS = 600;

const DOMAIN_POSITIVE_TTL_SECONDS = 86_400;

const DOMAIN_NEGATIVE_TTL_SECONDS = 300;

const WEBHOOK_DEDUPE_TTL_SECONDS = 86_400;

const SOL_DOMAIN_PATTERN = /^[a-z0-9-]{1,64}(?:\.[a-z0-9-]{1,64})?\.sol$/iu;

const SAFE_CURSOR_PATTERN = /^[\w.=:-]{8,256}$/u;

const SAFE_COLLECTION_ID_PATTERN = /^[a-z0-9-]{2,100}$/u;

const DEFAULT_PORTFOLIO_TOKENS: readonly RawFungibleHolding[] = [
  {
    mintAddress: WRAPPED_SOL_MINT,
    name: "Solana",
    symbol: "SOL",
    iconUrl:
      "https://raw.githubusercontent.com/solana-labs/token-list/main/assets/mainnet/So11111111111111111111111111111111111111112/logo.png",
    decimals: 9,
    balance: 0,
    fallbackUnitPriceUsd: 0,
  },
  {
    mintAddress: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    name: "USD Coin",
    symbol: "USDC",
    iconUrl:
      "https://raw.githubusercontent.com/solana-labs/token-list/main/assets/mainnet/EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v/logo.png",
    decimals: 6,
    balance: 0,
    fallbackUnitPriceUsd: 1,
  },
  {
    mintAddress: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
    name: "Tether USD",
    symbol: "USDT",
    iconUrl: "https://coin-images.coingecko.com/coins/images/325/large/Tether.png",
    decimals: 6,
    balance: 0,
    fallbackUnitPriceUsd: 1,
  },
];

const DEFAULT_PORTFOLIO_MINTS = new Set<string>(
  DEFAULT_PORTFOLIO_TOKENS.map((token) => token.mintAddress),
);

const cachedHoldingsSchema = z.object({
  publicKey: z.string(),
  fetchedAtMs: z.number(),
  tokens: z.array(
    z.object({
      mintAddress: z.string(),
      name: z.string(),
      symbol: z.string(),
      iconUrl: z.string(),
      decimals: z.number(),
      balance: z.number(),
      fallbackUnitPriceUsd: z.number(),
    }),
  ),
  collectibles: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      description: z.string(),
      imageUrl: z.string(),
      symbol: z.string(),
      collectionName: z.string().nullable(),
      collectionAddress: z.string().nullable(),
    }),
  ),
});

const cachedSharedPriceSchema = z.object({
  mintAddress: z.string(),
  priceUsd: z.number(),
  priceChange24hPct: z.number(),
  marketCapUsd: z.number(),
});

const cachedNftStatsSchema = z.object({
  coingeckoId: z.string(),
  name: z.string(),
  symbol: z.string(),
  description: z.string(),
  smallImageUrl: z.string(),
  bannerImageUrl: z.string(),
  floorPriceUsd: z.number(),
  floorPriceNative: z.number(),
  volume24hUsd: z.number(),
  marketCapUsd: z.number(),
  floorChange24hPct: z.number(),
  homepageUrl: z.string().nullable(),
  twitterUrl: z.string().nullable(),
  discordUrl: z.string().nullable(),
});

const cachedTransferSchema = z.object({
  mint: z.string(),
  amount: z.number(),
  symbol: z.string(),
  direction: z.enum(["in", "out"]),
  icon: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
});

const cachedTxPageSchema = z.object({
  nextCursor: z.string().nullable(),
  items: z.array(
    z.object({
      signature: z.string(),
      timestamp: z.number(),
      type: z.string(),
      fee: z.number(),
      tokenTransfers: z.array(cachedTransferSchema),
      description: z.string().optional(),
      source: z.string().optional(),
      from: cachedTransferSchema.optional(),
      to: cachedTransferSchema.optional(),
      allFrom: z.array(cachedTransferSchema).optional(),
      allTo: z.array(cachedTransferSchema).optional(),
      transfers: z.array(cachedTransferSchema).optional(),
    }),
  ),
});

export interface InboundWebhookTransactionNotice {
  readonly signature: string;
  readonly touchedAddresses: readonly string[];
}

export interface PortfolioServiceDependencies {
  readonly holdingsGateway: WalletHoldingsGateway;
  readonly priceGateway: TokenPriceGateway;
  readonly nftCollectionGateway: NftCollectionMetadataGateway;
  readonly historyGateway: TransactionHistoryGateway;
  readonly domainResolver: SolanaDomainResolver;
  readonly snapshotRepository: BalanceSnapshotRepository;
  readonly webhookRegistry: WebhookAddressRegistryRepository;
  readonly cache: KeyValueCache;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly profileRepository?: UserProfileRepository | undefined;
  readonly eventPublisher?: WalletEventPublisher | undefined;
  readonly pushQueue?: PushNotificationQueue | undefined;
}

export interface ResolvedDisplayCurrencyRate {
  readonly spec: DisplayCurrencySpec;
  readonly fxRate: number;
}

function describeError(error: Error | string | number | boolean | null | undefined): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function normalizeCollectionSlugKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "");
}

function formatTokenBalanceString(balance: number, symbol: string): string {
  if (balance <= 0) {
    return `0 ${symbol}`;
  }

  const formatted = balance >= 1
    ? balance.toLocaleString("en-US", { maximumFractionDigits: 4 })
    : balance.toPrecision(4);

  return `${formatted} ${symbol}`;
}

function serializeHoldings(snapshot: WalletHoldingsSnapshot): string {
  const collectibles = [];

  for (const item of snapshot.collectibles) {
    collectibles.push({
      id: item.id,
      name: item.name,
      description: item.description,
      imageUrl: item.imageUrl,
      symbol: item.symbol,
      collectionName: item.collectionName.present ? item.collectionName.value : null,
      collectionAddress: item.collectionAddress.present ? item.collectionAddress.value : null,
    });
  }

  return JSON.stringify({
    publicKey: snapshot.publicKey,
    fetchedAtMs: snapshot.fetchedAtMs,
    tokens: snapshot.tokens,
    collectibles,
  });
}

function deserializeHoldings(parsed: z.infer<typeof cachedHoldingsSchema>): WalletHoldingsSnapshot {
  const collectibles: RawCollectibleHolding[] = [];

  for (const item of parsed.collectibles) {
    collectibles.push({
      id: item.id,
      name: item.name,
      description: item.description,
      imageUrl: item.imageUrl,
      symbol: item.symbol,
      collectionName: fromNullable(item.collectionName),
      collectionAddress: fromNullable(item.collectionAddress),
    });
  }

  return {
    publicKey: parsed.publicKey,
    fetchedAtMs: parsed.fetchedAtMs,
    tokens: parsed.tokens,
    collectibles,
  };
}

export class PortfolioApplicationService {
  readonly #holdingsGateway: WalletHoldingsGateway;
  readonly #priceGateway: TokenPriceGateway;
  readonly #nftCollectionGateway: NftCollectionMetadataGateway;
  readonly #historyGateway: TransactionHistoryGateway;
  readonly #domainResolver: SolanaDomainResolver;
  readonly #snapshotRepository: BalanceSnapshotRepository;
  readonly #webhookRegistry: WebhookAddressRegistryRepository;
  readonly #cache: KeyValueCache;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #profileRepository: UserProfileRepository | undefined;
  readonly #eventPublisher: WalletEventPublisher | undefined;
  readonly #pushQueue: PushNotificationQueue | undefined;
  #inFlightPriceBatch:
    | Promise<Result<ReadonlyMap<string, SharedTokenMarketPrice>, AppError>>
    | undefined = undefined;
  #inFlightFxRates: Promise<Result<ReadonlyMap<DisplayCurrencyCode, number>, AppError>> | undefined =
    undefined;

  constructor(deps: PortfolioServiceDependencies) {
    this.#holdingsGateway = deps.holdingsGateway;
    this.#priceGateway = deps.priceGateway;
    this.#nftCollectionGateway = deps.nftCollectionGateway;
    this.#historyGateway = deps.historyGateway;
    this.#domainResolver = deps.domainResolver;
    this.#snapshotRepository = deps.snapshotRepository;
    this.#webhookRegistry = deps.webhookRegistry;
    this.#cache = deps.cache;
    this.#clock = deps.clock;
    this.#logger = deps.logger;
    this.#profileRepository = deps.profileRepository;
    this.#eventPublisher = deps.eventPublisher;
    this.#pushQueue = deps.pushQueue;
  }

  async resolveDisplayCurrencyRate(
    walletId: string,
    requestedCurrency?: string,
  ): Promise<Result<ResolvedDisplayCurrencyRate, AppError>> {
    const currencyCodeResult = await this.#resolveCurrencyCode(walletId, requestedCurrency);

    if (!currencyCodeResult.ok) {
      return currencyCodeResult;
    }

    const spec = resolveDisplayCurrencySpec(currencyCodeResult.value);

    if (spec.code === "USD") {
      return ok({ spec, fxRate: 1 });
    }

    const rateMap = await this.#resolveGlobalUsdFxRates();
    const rate = rateMap.get(spec.code);

    if (rate === undefined || !Number.isFinite(rate) || rate <= 0) {
      this.#logger.warn({
        event: "fx.rate_missing_fallback_usd",
        detail: `requested=${spec.code} walletId=${walletId}`,
      });

      return ok({ spec: resolveDisplayCurrencySpec("USD"), fxRate: 1 });
    }

    return ok({ spec, fxRate: rate });
  }

  async getUnifiedPortfolio(input: {
    readonly walletId: string;
    readonly publicKey: string;
    readonly bypassCache: boolean;
    readonly currency?: string | undefined;
  }): Promise<Result<UnifiedPortfolioView, AppError>> {
    const currencyResult = await this.resolveDisplayCurrencyRate(input.walletId, input.currency);

    if (!currencyResult.ok) {
      return currencyResult;
    }

    const { spec, fxRate } = currencyResult.value;
    const holdingsResult = await this.#resolveHoldings(input.publicKey, input.bypassCache);

    if (!holdingsResult.ok) {
      return holdingsResult;
    }

    const holdings = holdingsResult.value;
    const mergedTokens: RawFungibleHolding[] = [];
    const presentMints = new Set<string>();

    for (const token of holdings.tokens) {
      mergedTokens.push(token);
      presentMints.add(token.mintAddress);
    }

    for (const defaultToken of DEFAULT_PORTFOLIO_TOKENS) {
      if (!presentMints.has(defaultToken.mintAddress)) {
        mergedTokens.push(defaultToken);
        presentMints.add(defaultToken.mintAddress);
      }
    }

    const mintList = Array.from(presentMints);
    const sharedPrices = await this.#resolveSharedCoinGeckoPrices(mintList);
    const tokenViews = this.#buildPortfolioTokens(mergedTokens, sharedPrices, spec, fxRate);
    const collectibleViews = await this.#enrichCollectiblesWithCoinGecko(holdings.collectibles);

    let totalBalanceDisplay = 0;
    let totalPreviousDisplay = 0;
    let totalBalanceUsd = 0;

    for (const item of tokenViews) {
      totalBalanceDisplay += item.numericValue;
      totalBalanceUsd += fxRate > 0 ? item.numericValue / fxRate : item.numericValue;
      const divisor = 1 + item.change / 100;
      const priorValue = divisor > 0.0001 ? item.numericValue / divisor : item.numericValue;

      totalPreviousDisplay += priorValue;
    }

    const changeValueDisplay = totalBalanceDisplay - totalPreviousDisplay;

    const changePct = totalPreviousDisplay > 0
      ? (changeValueDisplay / totalPreviousDisplay) * 100
      : 0;

    await this.#maybeRecordBalanceSnapshot(input.walletId, totalBalanceUsd);

    return ok({
      items: tokenViews,
      collectibles: collectibleViews,
      totalBalance: roundCurrencyAmount(totalBalanceDisplay, spec),
      totalChange: {
        value: roundCurrencyAmount(changeValueDisplay, spec),
        percentage: Number(changePct.toFixed(2)),
      },
      currency: spec.code,
      currencySymbol: spec.symbol,
      fxRate,
    });
  }

  async getBalanceHistory(input: {
    readonly walletId: string;
    readonly publicKey: string;
    readonly currency?: string | undefined;
  }): Promise<
    Result<
      {
        readonly points: readonly BalanceHistoryPointRecord[];
        readonly solPrice: number;
        readonly currency: DisplayCurrencyCode;
        readonly currencySymbol: string;
        readonly fxRate: number;
      },
      AppError
    >
  > {
    const currencyResult = await this.resolveDisplayCurrencyRate(input.walletId, input.currency);

    if (!currencyResult.ok) {
      return currencyResult;
    }

    const { spec, fxRate } = currencyResult.value;
    const since = new Date(this.#clock.nowMs() - SEVEN_DAYS_MS);
    const existingPoints = await this.#snapshotRepository.listSnapshotsSince(input.walletId, since);
    const solPriceMap = await this.#resolveSharedCoinGeckoPrices([WRAPPED_SOL_MINT]);
    const solPriceUsd = solPriceMap.get(WRAPPED_SOL_MINT)?.priceUsd ?? 0;
    const solPrice = roundCurrencyAmount(solPriceUsd * fxRate, spec);

    if (existingPoints.length > 0) {
      return ok({
        points: existingPoints,
        solPrice,
        currency: spec.code,
        currencySymbol: spec.symbol,
        fxRate,
      });
    }

    const currentPortfolio = await this.getUnifiedPortfolio({
      walletId: input.walletId,
      publicKey: input.publicKey,
      bypassCache: false,
      currency: "USD",
    });

    if (!currentPortfolio.ok) {
      this.#logger.warn({
        event: "portfolio.balance_history_seed_failed",
        detail: `walletId=${input.walletId} reason=${currentPortfolio.error.message}`,
      });
    }

    const seededPoint: BalanceHistoryPointRecord = {
      timestamp: this.#clock.nowMs(),
      usdValue: currentPortfolio.ok ? currentPortfolio.value.totalBalance : 0,
    };

    return ok({
      points: [seededPoint],
      solPrice,
      currency: spec.code,
      currencySymbol: spec.symbol,
      fxRate,
    });
  }

  async getNftCollectionStats(
    rawCollectionId: string,
  ): Promise<Result<NftCollectionMarketStats, AppError>> {
    const cleanId = rawCollectionId.trim().toLowerCase();

    if (!SAFE_COLLECTION_ID_PATTERN.test(cleanId)) {
      return err(AppError.validation("Invalid NFT collection identifier."));
    }

    return await this.#fetchCachedNftStatsById(cleanId);
  }

  async getTransactionHistory(query: {
    readonly publicKey: string;
    readonly limit: number;
    readonly beforeCursor?: string | undefined;
  }): Promise<Result<TransactionHistoryPage, AppError>> {
    const boundedLimit = Math.max(1, Math.min(50, Math.trunc(query.limit)));
    const trimmedCursor = query.beforeCursor?.trim();

    if (
      trimmedCursor !== undefined &&
      trimmedCursor.length > 0 &&
      !SAFE_CURSOR_PATTERN.test(trimmedCursor)
    ) {
      return err(AppError.validation("Invalid transaction pagination cursor."));
    }

    const cursorOption: Option<string> =
      trimmedCursor !== undefined && trimmedCursor.length > 0 ? some(trimmedCursor) : none();

    const cacheKey = cursorOption.present
      ? `tx:history:cursor:${query.publicKey}:${boundedLimit}:${cursorOption.value}`
      : `tx:history:head:${query.publicKey}:${boundedLimit}`;

    const cached = await this.#cache.readString(cacheKey);

    if (cached.present) {
      try {
        const parsed = cachedTxPageSchema.safeParse(JSON.parse(cached.value));

        if (parsed.success) {
          return ok({
            items: this.#mapCachedTxItems(parsed.data.items),
            nextCursor: fromNullable(parsed.data.nextCursor),
          });
        }

        this.#logger.warn({
          event: "portfolio.tx_cache_schema_evicted",
          detail: cacheKey,
        });
        await this.#cache.remove(cacheKey);
      } catch (error) {
        this.#logger.warn({
          event: "portfolio.tx_cache_corrupt_evicted",
          detail: `${cacheKey}: ${describeError(error instanceof Error ? error : String(error))}`,
        });
        await this.#cache.remove(cacheKey);
      }
    }

    const fetched = await this.#historyGateway.fetchWalletTransactions({
      publicKey: query.publicKey,
      limit: boundedLimit,
      beforeCursor: cursorOption,
    });

    if (!fetched.ok) {
      return fetched;
    }

    await this.#cache.writeString({
      key: cacheKey,
      value: JSON.stringify({
        items: fetched.value.items,
        nextCursor: fetched.value.nextCursor.present ? fetched.value.nextCursor.value : null,
      }),
      ttlSeconds: cursorOption.present ? TX_CURSOR_CACHE_TTL_SECONDS : TX_HEAD_CACHE_TTL_SECONDS,
    });

    if (!cursorOption.present) {
      await this.#cache.writeString({
        key: `tx:history:head_key:${query.publicKey}`,
        value: cacheKey,
        ttlSeconds: TX_HEAD_CACHE_TTL_SECONDS,
      });
    }

    return fetched;
  }

  async resolveSolanaDomain(rawDomain: string): Promise<Result<string, AppError>> {
    const normalized = rawDomain.trim().toLowerCase();

    if (!SOL_DOMAIN_PATTERN.test(normalized)) {
      return err(AppError.validation("Provide a valid .sol domain name (e.g. vitalik.sol)."));
    }

    const cacheKey = `sns:domain:${normalized}`;
    const cached = await this.#cache.readString(cacheKey);

    if (cached.present) {
      if (cached.value === "__NOT_FOUND__") {
        return err(AppError.domainNotFound(`Domain '${normalized}' is not registered.`));
      }

      return ok(cached.value);
    }

    const resolved = await this.#domainResolver.resolveSolDomain(normalized);

    if (!resolved.ok) {
      return resolved;
    }

    if (!resolved.value.present) {
      await this.#cache.writeString({
        key: cacheKey,
        value: "__NOT_FOUND__",
        ttlSeconds: DOMAIN_NEGATIVE_TTL_SECONDS,
      });

      return err(AppError.domainNotFound(`Domain '${normalized}' is not registered.`));
    }

    await this.#cache.writeString({
      key: cacheKey,
      value: resolved.value.value,
      ttlSeconds: DOMAIN_POSITIVE_TTL_SECONDS,
    });

    return ok(resolved.value.value);
  }

  async invalidateWalletCaches(publicKey: string): Promise<void> {
    await this.#cache.remove(`portfolio:holdings:${publicKey}`);
    const headKey = await this.#cache.readString(`tx:history:head_key:${publicKey}`);

    if (headKey.present) {
      await this.#cache.remove(headKey.value);
      await this.#cache.remove(`tx:history:head_key:${publicKey}`);
    }
  }

  async handleInboundSolanaWebhook(
    notices: readonly InboundWebhookTransactionNotice[],
  ): Promise<{ readonly processedTransactions: number; readonly invalidatedWallets: number }> {
    let processedTransactions = 0;
    let invalidatedWallets = 0;

    for (const notice of notices) {
      const sig = notice.signature.trim();

      if (sig.length === 0) {
        continue;
      }

      const dedupeKey = `webhook:solana:sig:${sig}`;
      const alreadySeen = await this.#cache.readString(dedupeKey);

      if (alreadySeen.present) {
        continue;
      }

      await this.#cache.writeString({
        key: dedupeKey,
        value: "1",
        ttlSeconds: WEBHOOK_DEDUPE_TTL_SECONDS,
      });

      processedTransactions += 1;

      const uniqueAddresses = new Set<string>(notice.touchedAddresses);

      for (const address of uniqueAddresses) {
        const walletIdOption = await this.#webhookRegistry.findWalletIdByPublicKey(address);

        if (!walletIdOption.present) {
          continue;
        }

        await this.invalidateWalletCaches(address);
        this.#eventPublisher?.publishPortfolioInvalidation(
          walletIdOption.value,
          sig,
          "webhook.solana.transaction",
        );

        if (this.#pushQueue !== undefined) {
          await this.#pushQueue.enqueue({
            walletId: walletIdOption.value,
            title: "Wallet Activity Detected",
            body: "A confirmed Solana transaction updated your wallet balance.",
            eventType: "wallet.transaction.confirmed",
            signature: sig,
          });
        }

        invalidatedWallets += 1;
      }
    }

    return { processedTransactions, invalidatedWallets };
  }

  async #resolveHoldings(
    publicKey: string,
    bypassCache: boolean,
  ): Promise<Result<WalletHoldingsSnapshot, AppError>> {
    const cacheKey = `portfolio:holdings:${publicKey}`;
    const cooldownKey = `portfolio:nocache_cd:${publicKey}`;

    let allowBypass = false;

    if (bypassCache) {
      const onCooldown = await this.#cache.readString(cooldownKey);

      if (!onCooldown.present) {
        allowBypass = true;
        await this.#cache.writeString({
          key: cooldownKey,
          value: "1",
          ttlSeconds: NO_CACHE_COOLDOWN_SECONDS,
        });
      }
    }

    if (!allowBypass) {
      const cached = await this.#cache.readString(cacheKey);

      if (cached.present) {
        try {
          const parsed = cachedHoldingsSchema.safeParse(JSON.parse(cached.value));

          if (parsed.success) {
            return ok(deserializeHoldings(parsed.data));
          }

          this.#logger.warn({
            event: "portfolio.holdings_cache_schema_evicted",
            detail: cacheKey,
          });
          await this.#cache.remove(cacheKey);
        } catch (error) {
          this.#logger.warn({
            event: "portfolio.holdings_cache_corrupt_evicted",
            detail: `${cacheKey}: ${describeError(error instanceof Error ? error : String(error))}`,
          });
          await this.#cache.remove(cacheKey);
        }
      }
    }

    const fetched = await this.#holdingsGateway.fetchWalletHoldings(publicKey);

    if (!fetched.ok) {
      return fetched;
    }

    await this.#cache.writeString({
      key: cacheKey,
      value: serializeHoldings(fetched.value),
      ttlSeconds: HOLDINGS_CACHE_TTL_SECONDS,
    });

    return fetched;
  }

  async #resolveSharedCoinGeckoPrices(
    mintAddresses: readonly string[],
  ): Promise<ReadonlyMap<string, SharedTokenMarketPrice>> {
    const resolved = new Map<string, SharedTokenMarketPrice>();
    const missingMints: string[] = [];

    for (const mint of mintAddresses) {
      const cached = await this.#cache.readString(`price:cg:${mint}`);

      if (cached.present) {
        try {
          const parsed = cachedSharedPriceSchema.safeParse(JSON.parse(cached.value));

          if (parsed.success) {
            resolved.set(mint, parsed.data);

            continue;
          }

          this.#logger.warn({
            event: "portfolio.price_cache_schema_evicted",
            detail: `price:cg:${mint}`,
          });
          await this.#cache.remove(`price:cg:${mint}`);
        } catch (error) {
          this.#logger.warn({
            event: "portfolio.price_cache_corrupt_evicted",
            detail: `price:cg:${mint}: ${describeError(error instanceof Error ? error : String(error))}`,
          });
          await this.#cache.remove(`price:cg:${mint}`);
        }
      }

      missingMints.push(mint);
    }

    if (missingMints.length === 0) {
      return resolved;
    }

    if (this.#inFlightPriceBatch === undefined) {
      this.#inFlightPriceBatch = this.#priceGateway.fetchTokenPrices(missingMints).finally(() => {
        this.#inFlightPriceBatch = undefined;
      });
    }

    const fetchedResult = await this.#inFlightPriceBatch;

    if (!fetchedResult.ok) {
      this.#logger.warn({
        event: "portfolio.shared_prices_upstream_degraded",
        detail: `mints=${missingMints.length} reason=${fetchedResult.error.message}`,
      });

      return resolved;
    }

    for (const [mint, priceData] of fetchedResult.value.entries()) {
      resolved.set(mint, priceData);
      await this.#cache.writeString({
        key: `price:cg:${mint}`,
        value: JSON.stringify(priceData),
        ttlSeconds: SHARED_PRICE_CACHE_TTL_SECONDS,
      });
    }

    return resolved;
  }

  #buildPortfolioTokens(
    tokens: readonly RawFungibleHolding[],
    sharedPrices: ReadonlyMap<string, SharedTokenMarketPrice>,
    spec: DisplayCurrencySpec,
    fxRate: number,
  ): readonly PortfolioTokenView[] {
    const views: PortfolioTokenView[] = [];

    for (const holding of tokens) {
      if (holding.balance <= 0 && !DEFAULT_PORTFOLIO_MINTS.has(holding.mintAddress)) {
        continue;
      }

      const shared = sharedPrices.get(holding.mintAddress);

      const unitPriceUsd = shared !== undefined && shared.priceUsd > 0
        ? shared.priceUsd
        : holding.fallbackUnitPriceUsd;

      const unitPriceDisplay = unitPriceUsd * fxRate;
      const numericValueDisplay = holding.balance * unitPriceDisplay;
      const marketCapDisplay = (shared?.marketCapUsd ?? 0) * fxRate;

      views.push({
        name: holding.name,
        symbol: holding.symbol,
        icon: holding.iconUrl,
        amount: formatTokenBalanceString(holding.balance, holding.symbol),
        value: formatCurrencyAmount(numericValueDisplay, spec),
        change: Number((shared?.priceChange24hPct ?? 0).toFixed(2)),
        numericValue: roundCurrencyAmount(numericValueDisplay, spec),
        marketCap: Math.round(marketCapDisplay),
        mintAddress: holding.mintAddress,
        balance: holding.balance,
        price: unitPriceDisplay,
      });
    }

    views.sort((left, right) => right.numericValue - left.numericValue);

    return views;
  }

  async #enrichCollectiblesWithCoinGecko(
    collectibles: readonly RawCollectibleHolding[],
  ): Promise<readonly PortfolioCollectibleView[]> {
    if (collectibles.length === 0) {
      return [];
    }

    const slugMap = await this.#resolveSolanaNftCollectionMap();
    const enriched: PortfolioCollectibleView[] = [];

    for (const item of collectibles) {
      const candidateKey = item.collectionName.present
        ? normalizeCollectionSlugKey(item.collectionName.value)
        : normalizeCollectionSlugKey(item.symbol);

      const matchedId = candidateKey.length > 0 ? slugMap.get(candidateKey) : undefined;

      if (matchedId === undefined) {
        enriched.push({
          id: item.id,
          name: item.name,
          description: item.description,
          image: item.imageUrl,
          symbol: item.symbol,
          collectionName: item.collectionName.present ? item.collectionName.value : undefined,
        });

        continue;
      }

      const statsResult = await this.#fetchCachedNftStatsById(matchedId);

      enriched.push({
        id: item.id,
        name: item.name,
        description:
          item.description.length > 0
            ? item.description
            : (statsResult.ok ? statsResult.value.description : ""),
        image: item.imageUrl,
        symbol: item.symbol,
        collectionName: item.collectionName.present ? item.collectionName.value : undefined,
        collectionCoingeckoId: matchedId,
        floorPriceUsd: statsResult.ok ? statsResult.value.floorPriceUsd : undefined,
        volume24hUsd: statsResult.ok ? statsResult.value.volume24hUsd : undefined,
      });
    }

    return enriched;
  }

  async #resolveSolanaNftCollectionMap(): Promise<ReadonlyMap<string, string>> {
    const cacheKey = "nft:cg:solana_map";
    const cached = await this.#cache.readString(cacheKey);

    if (cached.present) {
      try {
        const parsed = z.record(z.string(), z.string()).safeParse(JSON.parse(cached.value));

        if (parsed.success) {
          return new Map(Object.entries(parsed.data));
        }

        this.#logger.warn({
          event: "portfolio.nft_map_cache_schema_evicted",
          detail: cacheKey,
        });
        await this.#cache.remove(cacheKey);
      } catch (error) {
        this.#logger.warn({
          event: "portfolio.nft_map_cache_corrupt_evicted",
          detail: `${cacheKey}: ${describeError(error instanceof Error ? error : String(error))}`,
        });
        await this.#cache.remove(cacheKey);
      }
    }

    const fetched = await this.#nftCollectionGateway.fetchSolanaCollectionIdMap();

    if (!fetched.ok) {
      this.#logger.warn({
        event: "portfolio.nft_collection_map_unavailable",
        detail: fetched.error.message,
      });

      return new Map();
    }

    await this.#cache.writeString({
      key: cacheKey,
      value: JSON.stringify(Object.fromEntries(fetched.value)),
      ttlSeconds: NFT_COLLECTION_MAP_TTL_SECONDS,
    });

    return fetched.value;
  }

  async #fetchCachedNftStatsById(
    coingeckoId: string,
  ): Promise<Result<NftCollectionMarketStats, AppError>> {
    const cacheKey = `nft:cg:stats:${coingeckoId}`;
    const cached = await this.#cache.readString(cacheKey);

    if (cached.present) {
        try {
          const parsed = cachedNftStatsSchema.safeParse(JSON.parse(cached.value));

          if (parsed.success) {
            return ok({
              coingeckoId: parsed.data.coingeckoId,
              name: parsed.data.name,
              symbol: parsed.data.symbol,
              description: parsed.data.description,
              smallImageUrl: parsed.data.smallImageUrl,
              bannerImageUrl: parsed.data.bannerImageUrl,
              floorPriceUsd: parsed.data.floorPriceUsd,
              floorPriceNative: parsed.data.floorPriceNative,
              volume24hUsd: parsed.data.volume24hUsd,
              marketCapUsd: parsed.data.marketCapUsd,
              floorChange24hPct: parsed.data.floorChange24hPct,
              homepageUrl: fromNullable(parsed.data.homepageUrl),
              twitterUrl: fromNullable(parsed.data.twitterUrl),
              discordUrl: fromNullable(parsed.data.discordUrl),
            });
          }

          this.#logger.warn({
            event: "portfolio.nft_stats_cache_schema_evicted",
            detail: cacheKey,
          });
          await this.#cache.remove(cacheKey);
        } catch (error) {
          this.#logger.warn({
            event: "portfolio.nft_stats_cache_corrupt_evicted",
            detail: `${cacheKey}: ${describeError(error instanceof Error ? error : String(error))}`,
          });
          await this.#cache.remove(cacheKey);
        }
    }

    const fetched = await this.#nftCollectionGateway.fetchCollectionStatsById(coingeckoId);

    if (!fetched.ok) {
      return fetched;
    }

    const stats = fetched.value;

    await this.#cache.writeString({
      key: cacheKey,
      value: JSON.stringify({
        coingeckoId: stats.coingeckoId,
        name: stats.name,
        symbol: stats.symbol,
        description: stats.description,
        smallImageUrl: stats.smallImageUrl,
        bannerImageUrl: stats.bannerImageUrl,
        floorPriceUsd: stats.floorPriceUsd,
        floorPriceNative: stats.floorPriceNative,
        volume24hUsd: stats.volume24hUsd,
        marketCapUsd: stats.marketCapUsd,
        floorChange24hPct: stats.floorChange24hPct,
        homepageUrl: stats.homepageUrl.present ? stats.homepageUrl.value : null,
        twitterUrl: stats.twitterUrl.present ? stats.twitterUrl.value : null,
        discordUrl: stats.discordUrl.present ? stats.discordUrl.value : null,
      }),
      ttlSeconds: NFT_COLLECTION_STATS_TTL_SECONDS,
    });

    return fetched;
  }

  async #maybeRecordBalanceSnapshot(walletId: string, usdValue: number): Promise<void> {
    const gateKey = `portfolio:snap_gate:${walletId}`;
    const gated = await this.#cache.readString(gateKey);

    if (gated.present) {
      return;
    }

    await this.#cache.writeString({
      key: gateKey,
      value: "1",
      ttlSeconds: SNAPSHOT_WRITE_GATE_SECONDS,
    });

    await this.#snapshotRepository.recordSnapshot({
      id: Bun.randomUUIDv7(),
      walletId,
      usdValue: Math.max(0, Number(usdValue.toFixed(6))),
      recordedAt: this.#clock.nowDate(),
    });
  }

  async #resolveCurrencyCode(
    walletId: string,
    requestedCurrency?: string,
  ): Promise<Result<DisplayCurrencyCode, AppError>> {
    if (requestedCurrency !== undefined && requestedCurrency.trim().length > 0) {
      const parsed = parseDisplayCurrencyCode(requestedCurrency);

      if (!parsed.present) {
        return err(
          AppError.validation(`Unsupported display currency '${requestedCurrency.trim().toUpperCase()}'.`),
        );
      }

      return ok(parsed.value);
    }

    if (this.#profileRepository !== undefined) {
      const profile = await this.#profileRepository.findProfileByWalletId(walletId);

      if (profile.present) {
        const saved = parseDisplayCurrencyCode(profile.value.currency);

        if (saved.present) {
          return ok(saved.value);
        }
      }
    }

    return ok("USD");
  }

  async getUsdFiatRates(): Promise<Record<string, number>> {
    const rateMap = await this.#resolveGlobalUsdFxRates();
    const entries = new Map<string, number>([["usd", 1]]);

    for (const [code, multiplier] of rateMap.entries()) {
      if (Number.isFinite(multiplier) && multiplier > 0) {
        entries.set(code.toLowerCase(), multiplier);
      }
    }

    return Object.fromEntries(entries);
  }

  async #resolveGlobalUsdFxRates(): Promise<ReadonlyMap<DisplayCurrencyCode, number>> {
    const freshKey = "fx:cg:usd_rates";
    const staleKey = "fx:cg:usd_rates:stale";
    const cachedFresh = await this.#readCachedFxRates(freshKey);

    if (cachedFresh.present) {
      return cachedFresh.value;
    }

    if (this.#inFlightFxRates === undefined) {
      this.#inFlightFxRates = this.#priceGateway.fetchUsdConversionRates().finally(() => {
        this.#inFlightFxRates = undefined;
      });
    }

    const fetched = await this.#inFlightFxRates;

    if (fetched.ok) {
      const serialized = JSON.stringify(Object.fromEntries(fetched.value));

      await this.#cache.writeString({
        key: freshKey,
        value: serialized,
        ttlSeconds: FX_FRESH_TTL_SECONDS,
      });
      await this.#cache.writeString({
        key: staleKey,
        value: serialized,
        ttlSeconds: FX_STALE_TTL_SECONDS,
      });

      return fetched.value;
    }

    this.#logger.warn({
      event: "fx.coingecko_upstream_failed",
      detail: fetched.error.message,
    });

    const cachedStale = await this.#readCachedFxRates(staleKey);

    if (cachedStale.present) {
      this.#logger.warn({
        event: "fx.coingecko_serving_stale_cache",
        detail: "Serving cached FX conversion rates during CoinGecko outage.",
      });

      return cachedStale.value;
    }

    return new Map<DisplayCurrencyCode, number>([["USD", 1]]);
  }

  async #readCachedFxRates(
    cacheKey: string,
  ): Promise<Option<ReadonlyMap<DisplayCurrencyCode, number>>> {
    const raw = await this.#cache.readString(cacheKey);

    if (!raw.present) {
      return none();
    }

    try {
      const parsed = z.record(z.string(), z.number().positive()).safeParse(JSON.parse(raw.value));

      if (!parsed.success) {
        this.#logger.warn({
          event: "fx.cache_schema_evicted",
          detail: cacheKey,
        });
        await this.#cache.remove(cacheKey);

        return none();
      }

      const rates = new Map<DisplayCurrencyCode, number>();

      for (const [code, rate] of Object.entries(parsed.data)) {
        const parsedCode = parseDisplayCurrencyCode(code);

        if (parsedCode.present) {
          rates.set(parsedCode.value, rate);
        }
      }

      return some(rates);
    } catch (error) {
      this.#logger.warn({
        event: "fx.cache_corrupt_evicted",
        detail: `${cacheKey}: ${describeError(error instanceof Error ? error : String(error))}`,
      });
      await this.#cache.remove(cacheKey);

      return none();
    }
  }

  #mapCachedTxItems(
    items: z.infer<typeof cachedTxPageSchema>["items"],
  ): readonly EnrichedTransactionView[] {
    const mapped: EnrichedTransactionView[] = [];

    for (const item of items) {
      const transfers: EnrichedTokenTransferView[] = [];

      for (const tr of item.tokenTransfers) {
        transfers.push({
          mint: tr.mint,
          amount: tr.amount,
          symbol: tr.symbol,
          direction: tr.direction,
          icon: tr.icon,
          from: tr.from,
          to: tr.to,
        });
      }

      mapped.push({
        signature: item.signature,
        timestamp: item.timestamp,
        type: item.type,
        fee: item.fee,
        tokenTransfers: transfers,
        description: item.description,
        source: item.source,
        from: item.from,
        to: item.to,
        allFrom: item.allFrom,
        allTo: item.allTo,
        transfers: item.transfers,
      });
    }

    return mapped;
  }
}
