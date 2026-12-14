import type { AppError } from "@/shared/errors.ts";
import type { Result } from "@/shared/result.ts";

export type MarketDiscoverTab =
  | "trending"
  | "gainers"
  | "volume"
  | "stocks"
  | "market_cap"
  | "new";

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

export interface MarketDiscoveryGateway {
  fetchTokensForTab(
    tab: MarketDiscoverTab,
    limit: number,
  ): Promise<Result<readonly MarketTokenItem[], AppError>>;
}
