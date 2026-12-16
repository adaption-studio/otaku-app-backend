import type { AppError } from "@/shared/errors.ts";
import type { Result } from "@/shared/result.ts";

export type MarketDiscoverTab =
  | "trending"
  | "gainers"
  | "volume"
  | "stocks"
  | "market_cap"
  | "new";

export type TokenDetailsTimeframe = "1H" | "6H" | "12H" | "24H" | "7D" | "30D" | "ALL";

export interface MarketTokenItem {
  readonly mint: string;
  readonly name: string;
  readonly symbol: string;
  readonly icon: string;
  readonly price: number;
  readonly volume: number;
  readonly priceChange: number;
  readonly marketCap: number;
}

export interface TokenCandlePoint {
  readonly timestamp: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume?: number | undefined;
}

export interface TokenSocialLinksRecord {
  readonly website?: string | undefined;
  readonly telegram?: string | undefined;
  readonly discord?: string | undefined;
  readonly x?: string | undefined;
}

export interface TokenDetailsView {
  readonly mint: string;
  readonly name: string;
  readonly symbol: string;
  readonly icon: string;
  readonly priceUsd: number;
  readonly changePercent: number;
  readonly changeAmountUsd: number;
  readonly marketCapUsd: number;
  readonly liquidityUsd: number;
  readonly volumeUsd: number;
  readonly volume24hUsd: number;
  readonly holders: number | null;
  readonly top10HoldersPct: number | null;
  readonly riskLevel: "Low" | "Medium" | "High";
  readonly isVerified: boolean;
  readonly mintAuthorityRevoked: boolean;
  readonly freezeAuthorityRevoked: boolean;
  readonly description: string;
  readonly quickAiReview: string;
  readonly socials: TokenSocialLinksRecord;
  readonly timeframe: TokenDetailsTimeframe;
  readonly candles: readonly TokenCandlePoint[];
  readonly prices: readonly number[];
}

export interface MarketDiscoveryGateway {
  fetchTokensForTab(
    tab: MarketDiscoverTab,
    limit: number,
  ): Promise<Result<readonly MarketTokenItem[], AppError>>;
  searchTokens(
    query: string,
    limit: number,
  ): Promise<Result<readonly MarketTokenItem[], AppError>>;
}

export interface TokenDetailsGateway {
  fetchTokenDetailView(
    mint: string,
    timeframe: TokenDetailsTimeframe,
  ): Promise<Result<TokenDetailsView, AppError>>;
}
