import type { DisplayCurrencyCode } from "@/domain/shared/currencies.ts";
import type { AppError } from "@/shared/errors.ts";
import type { Option, Result } from "@/shared/result.ts";

export const WRAPPED_SOL_MINT = "So11111111111111111111111111111111111111112";

export interface RawFungibleHolding {
  readonly mintAddress: string;
  readonly name: string;
  readonly symbol: string;
  readonly iconUrl: string;
  readonly decimals: number;
  readonly balance: number;
  readonly fallbackUnitPriceUsd: number;
}

export interface RawCollectibleHolding {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly imageUrl: string;
  readonly symbol: string;
  readonly collectionName: Option<string>;
  readonly collectionAddress: Option<string>;
}

export interface WalletHoldingsSnapshot {
  readonly publicKey: string;
  readonly tokens: readonly RawFungibleHolding[];
  readonly collectibles: readonly RawCollectibleHolding[];
  readonly fetchedAtMs: number;
}

export interface SharedTokenMarketPrice {
  readonly mintAddress: string;
  readonly priceUsd: number;
  readonly priceChange24hPct: number;
  readonly marketCapUsd: number;
}

export interface NftCollectionMarketStats {
  readonly coingeckoId: string;
  readonly name: string;
  readonly symbol: string;
  readonly description: string;
  readonly smallImageUrl: string;
  readonly bannerImageUrl: string;
  readonly floorPriceUsd: number;
  readonly floorPriceNative: number;
  readonly volume24hUsd: number;
  readonly marketCapUsd: number;
  readonly floorChange24hPct: number;
  readonly homepageUrl: Option<string>;
  readonly twitterUrl: Option<string>;
  readonly discordUrl: Option<string>;
}

export interface PortfolioTokenView {
  readonly name: string;
  readonly symbol: string;
  readonly icon: string;
  readonly amount: string;
  readonly value: string;
  readonly change: number;
  readonly numericValue: number;
  readonly marketCap: number;
  readonly mintAddress: string;
  readonly balance: number;
  readonly price: number;
}

export interface PortfolioCollectibleView {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly image: string;
  readonly symbol: string;
  readonly collectionName?: string | undefined;
  readonly collectionCoingeckoId?: string | undefined;
  readonly floorPriceUsd?: number | undefined;
  readonly volume24hUsd?: number | undefined;
}

export interface UnifiedPortfolioView {
  readonly currency: DisplayCurrencyCode;
  readonly currencySymbol: string;
  readonly fxRate: number;
  readonly items: readonly PortfolioTokenView[];
  readonly collectibles: readonly PortfolioCollectibleView[];
  readonly totalBalance: number;
  readonly totalChange: {
    readonly value: number;
    readonly percentage: number;
  };
}

export interface BalanceHistoryPointRecord {
  readonly timestamp: number;
  readonly usdValue: number;
}

export interface EnrichedTokenTransferView {
  readonly mint: string;
  readonly amount: number;
  readonly symbol: string;
  readonly direction: "in" | "out";
  readonly icon?: string | undefined;
  readonly from?: string | undefined;
  readonly to?: string | undefined;
}

export interface EnrichedTransactionView {
  readonly signature: string;
  readonly timestamp: number;
  readonly type: string;
  readonly fee: number;
  readonly tokenTransfers: readonly EnrichedTokenTransferView[];
  readonly description?: string | undefined;
  readonly source?: string | undefined;
  readonly from?: EnrichedTokenTransferView | undefined;
  readonly to?: EnrichedTokenTransferView | undefined;
  readonly allFrom?: readonly EnrichedTokenTransferView[] | undefined;
  readonly allTo?: readonly EnrichedTokenTransferView[] | undefined;
  readonly transfers?: readonly EnrichedTokenTransferView[] | undefined;
}

export interface TransactionHistoryPage {
  readonly items: readonly EnrichedTransactionView[];
  readonly nextCursor: Option<string>;
}

export interface ParsedTransactionDetailView {
  readonly signature: string;
  readonly status: "confirmed" | "failed";
  readonly timestamp: number | null;
  readonly type: string;
  readonly description: string;
  readonly protocol: string | null;
  readonly feeSol: number | null;
  readonly tokenTransfers: readonly EnrichedTokenTransferView[];
}

export interface WalletHoldingsGateway {
  fetchWalletHoldings(publicKey: string): Promise<Result<WalletHoldingsSnapshot, AppError>>;
}

export interface TokenPriceGateway {
  fetchTokenPrices(
    mintAddresses: readonly string[],
  ): Promise<Result<ReadonlyMap<string, SharedTokenMarketPrice>, AppError>>;
  fetchUsdConversionRates(): Promise<Result<ReadonlyMap<DisplayCurrencyCode, number>, AppError>>;
}

export interface NftCollectionMetadataGateway {
  fetchSolanaCollectionIdMap(): Promise<Result<ReadonlyMap<string, string>, AppError>>;
  fetchCollectionStatsById(coingeckoId: string): Promise<Result<NftCollectionMarketStats, AppError>>;
}

export interface TransactionHistoryGateway {
  fetchWalletTransactions(query: {
    readonly publicKey: string;
    readonly limit: number;
    readonly beforeCursor: Option<string>;
  }): Promise<Result<TransactionHistoryPage, AppError>>;
  fetchTransactionBySignature?(
    signature: string,
  ): Promise<Result<ParsedTransactionDetailView, AppError>>;
}

export interface SolanaDomainResolver {
  resolveSolDomain(normalizedDomain: string): Promise<Result<Option<string>, AppError>>;
}

export interface BalanceSnapshotRepository {
  recordSnapshot(input: {
    readonly id: string;
    readonly walletId: string;
    readonly usdValue: number;
    readonly recordedAt: Date;
  }): Promise<void>;
  listSnapshotsSince(walletId: string, since: Date): Promise<readonly BalanceHistoryPointRecord[]>;
}

export interface HeliusWebhookShardRecord {
  readonly shardIndex: number;
  readonly webhookId: string;
  readonly addressCount: number;
}

export interface WebhookAddressRegistryRepository {
  listAllWalletPublicKeys(): Promise<readonly string[]>;
  findWalletIdByPublicKey(publicKey: string): Promise<Option<string>>;
  listWebhookShards(): Promise<readonly HeliusWebhookShardRecord[]>;
  upsertWebhookShard(shard: HeliusWebhookShardRecord): Promise<void>;
  deleteWebhookShard(shardIndex: number): Promise<void>;
}

export interface RemoteHeliusWebhookSummary {
  readonly webhookId: string;
  readonly webhookUrl: string;
  readonly accountAddresses: readonly string[];
}

export interface HeliusWebhookGateway {
  createEnhancedWebhook(input: {
    readonly webhookUrl: string;
    readonly authHeader: string;
    readonly accountAddresses: readonly string[];
  }): Promise<Result<RemoteHeliusWebhookSummary, AppError>>;
  updateEnhancedWebhook(input: {
    readonly webhookId: string;
    readonly webhookUrl: string;
    readonly authHeader: string;
    readonly accountAddresses: readonly string[];
  }): Promise<Result<RemoteHeliusWebhookSummary, AppError>>;
  getWebhook(webhookId: string): Promise<Result<RemoteHeliusWebhookSummary, AppError>>;
  listAllWebhooks(): Promise<Result<readonly RemoteHeliusWebhookSummary[], AppError>>;
  toggleWebhook(webhookId: string, active: boolean): Promise<Result<true, AppError>>;
  deleteWebhook(webhookId: string): Promise<Result<true, AppError>>;
}
