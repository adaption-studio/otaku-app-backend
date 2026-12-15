import { z } from "zod";

import type { CoingeckoConfig, JupiterConfig } from "@/config/environment.ts";
import type {
  MarketDiscoverTab,
  MarketDiscoveryGateway,
  MarketTokenItem,
} from "@/domain/market/ports.ts";
import {
  type NftCollectionMarketStats,
  type NftCollectionMetadataGateway,
  type SharedTokenMarketPrice,
  type TokenPriceGateway,
  WRAPPED_SOL_MINT,
} from "@/domain/portfolio/ports.ts";
import {
  type DisplayCurrencyCode,
  FIAT_COINGECKO_VS_CURRENCIES,
  SUPPORTED_DISPLAY_CURRENCIES,
} from "@/domain/shared/currencies.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { AppError } from "@/shared/errors.ts";
import { err, fromNullable, ok, type Result } from "@/shared/result.ts";

const UPSTREAM_TIMEOUT_MS = 10_000;

const SOLANA_MINT_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/u;

const SIMPLE_TOKEN_PRICE_CHUNK_SIZE = 500;

const simplePriceEntrySchema = z.object({
  usd: z.number().optional(),
  usd_24h_change: z.number().nullable().optional(),
  usd_market_cap: z.number().nullable().optional(),
});

const simplePriceMapSchema = z.record(z.string(), simplePriceEntrySchema);

const fxPriceResponseSchema = z.object({
  "usd-coin": z.record(z.string(), z.number()).optional(),
  solana: z.record(z.string(), z.number()).optional(),
});

const onchainPriceResponseSchema = z.object({
  data: z.object({
    attributes: z.object({
      token_prices: z.record(z.string(), z.string().nullable()),
      market_cap_usd: z.record(z.string(), z.string().nullable()).optional(),
      h24_price_change_percentage: z.record(z.string(), z.string().nullable()).optional(),
    }),
  }),
});

const nftListItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  symbol: z.string().nullable().optional(),
  asset_platform_id: z.string().nullable().optional(),
});

const nftDetailSchema = z.object({
  id: z.string(),
  name: z.string(),
  symbol: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  image: z
    .object({
      small: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  banner_image: z.string().nullable().optional(),
  floor_price: z
    .object({
      usd: z.number().nullable().optional(),
      native_currency: z.number().nullable().optional(),
    })
    .nullable()
    .optional(),
  volume_24h: z
    .object({
      usd: z.number().nullable().optional(),
    })
    .nullable()
    .optional(),
  market_cap: z
    .object({
      usd: z.number().nullable().optional(),
    })
    .nullable()
    .optional(),
  floor_price_in_usd_24h_percentage_change: z.number().nullable().optional(),
  links: z
    .object({
      homepage: z.string().nullable().optional(),
      twitter: z.string().nullable().optional(),
      discord: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
});

const jupiterTokenV2Schema = z.object({
  id: z.string(),
  name: z.string().nullable().optional(),
  symbol: z.string().nullable().optional(),
  icon: z.string().nullable().optional(),
  isVerified: z.boolean().nullable().optional(),
  organicScore: z.number().nullable().optional(),
  usdPrice: z.number().nullable().optional(),
  mcap: z.number().nullable().optional(),
  fdv: z.number().nullable().optional(),
  audit: z
    .object({
      isSus: z.boolean().nullable().optional(),
    })
    .nullable()
    .optional(),
  stats24h: z
    .object({
      priceChange: z.number().nullable().optional(),
      buyVolume: z.number().nullable().optional(),
      sellVolume: z.number().nullable().optional(),
    })
    .nullable()
    .optional(),
});

const onchainPoolsEnvelopeSchema = z.object({
  data: z.array(
    z.object({
      attributes: z.object({
        name: z.string().optional(),
        base_token_price_usd: z.string().nullable().optional(),
        market_cap_usd: z.string().nullable().optional(),
        fdv_usd: z.string().nullable().optional(),
        price_change_percentage: z
          .object({
            h24: z.string().nullable().optional(),
          })
          .optional(),
        volume_usd: z
          .object({
            h24: z.string().nullable().optional(),
          })
          .optional(),
      }),
      relationships: z
        .object({
          base_token: z
            .object({
              data: z.object({ id: z.string() }).optional(),
            })
            .optional(),
        })
        .optional(),
    }),
  ),
  included: z
    .array(
      z.object({
        id: z.string(),
        attributes: z.object({
          address: z.string(),
          name: z.string().nullable().optional(),
          symbol: z.string().nullable().optional(),
          image_url: z.string().nullable().optional(),
        }),
      }),
    )
    .optional(),
});

const onchainSingleTokenSchema = z.object({
  data: z.object({
    attributes: z.object({
      address: z.string(),
      name: z.string().nullable().optional(),
      symbol: z.string().nullable().optional(),
      image_url: z.string().nullable().optional(),
      price_usd: z.string().nullable().optional(),
      market_cap_usd: z.string().nullable().optional(),
      fdv_usd: z.string().nullable().optional(),
      volume_usd: z
        .object({
          h24: z.string().nullable().optional(),
        })
        .optional(),
    }),
  }),
});

function normalizeSlugKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "");
}

function toFiniteNumber(raw: string | number | null | undefined): number {
  if (raw === null || raw === undefined) {
    return 0;
  }

  const parsed = Number(raw);

  return Number.isFinite(parsed) ? parsed : 0;
}

function mapJupiterTokenToMarketItem(token: z.infer<typeof jupiterTokenV2Schema>): MarketTokenItem {
  const buyVol = token.stats24h?.buyVolume ?? 0;
  const sellVol = token.stats24h?.sellVolume ?? 0;

  return {
    mint: token.id,
    name: token.name ?? token.symbol ?? "Unknown",
    symbol: token.symbol ?? "TOKEN",
    icon: token.icon ?? "",
    price: token.usdPrice ?? 0,
    volume: buyVol + sellVol,
    priceChange: token.stats24h?.priceChange ?? 0,
    marketCap: token.mcap ?? token.fdv ?? 0,
  };
}

const CORE_MINT_TO_COINGECKO_ID = new Map<string, string>([
  [WRAPPED_SOL_MINT, "solana"],
  ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "usd-coin"],
  ["Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", "tether"],
]);

export class CoinGeckoAndJupiterMarketClient
  implements TokenPriceGateway, NftCollectionMetadataGateway, MarketDiscoveryGateway
{
  readonly #coingecko: CoingeckoConfig;
  readonly #jupiter: JupiterConfig;
  readonly #logger: Logger;

  constructor(coingecko: CoingeckoConfig, jupiter: JupiterConfig, logger: Logger) {
    this.#coingecko = coingecko;
    this.#jupiter = jupiter;
    this.#logger = logger;
  }

  #buildCoinGeckoHeaders(): Headers {
    const headers = new Headers({ Accept: "application/json" });

    if (this.#coingecko.apiKey.length > 0) {
      headers.set(
        this.#coingecko.isPro ? "x-cg-pro-api-key" : "x-cg-demo-api-key",
        this.#coingecko.apiKey,
      );
    }

    return headers;
  }

  #buildJupiterHeaders(): Headers {
    const headers = new Headers({ Accept: "application/json" });

    if (this.#jupiter.apiKey.length > 0) {
      headers.set("x-api-key", this.#jupiter.apiKey);
    }

    return headers;
  }

  #resolveCoinGeckoUrl(relativePath: string): URL {
    const cleanRelative = relativePath.replace(/^\/+/u, "");

    return new URL(`${this.#coingecko.baseUrl}/${cleanRelative}`);
  }

  async fetchUsdConversionRates(): Promise<
    Result<ReadonlyMap<DisplayCurrencyCode, number>, AppError>
  > {
    const url = this.#resolveCoinGeckoUrl("simple/price");

    url.searchParams.set("ids", "usd-coin,solana");
    url.searchParams.set("vs_currencies", FIAT_COINGECKO_VS_CURRENCIES);

    try {
      const response = await fetch(url.toString(), {
        method: "GET",
        headers: this.#buildCoinGeckoHeaders(),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      if (!response.ok) {
        this.#logger.error({
          event: "coingecko.fx_http_error",
          statusCode: response.status,
          detail: "Failed to fetch CoinGecko multi-currency FX conversion rates.",
        });

        return err(AppError.upstream("CoinGecko currency FX service is temporarily unavailable."));
      }

      const parsed = fxPriceResponseSchema.safeParse(await response.json());

      if (!parsed.success) {
        this.#logger.error({
          event: "coingecko.fx_schema_mismatch",
          detail: parsed.error.issues.map((issue) => issue.message).join("; "),
        });

        return err(AppError.upstream("Unexpected currency FX payload from CoinGecko."));
      }

      const rates = new Map<DisplayCurrencyCode, number>([["USD", 1]]);
      const usdcRates = parsed.data["usd-coin"];
      const solUsd = parsed.data.solana?.["usd"];

      if (solUsd !== undefined && solUsd > 0) {
        rates.set("SOL", 1 / solUsd);
      }

      for (const spec of SUPPORTED_DISPLAY_CURRENCIES) {
        if (spec.code === "USD" || spec.code === "SOL") {
          continue;
        }

        const rateValue = usdcRates?.[spec.coingeckoKey];

        if (rateValue !== undefined && Number.isFinite(rateValue) && rateValue > 0) {
          rates.set(spec.code, rateValue);
        }
      }

      return ok(rates);
    } catch (error) {
      this.#logger.error({
        event: "coingecko.fx_network_error",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("CoinGecko FX rate request timed out or failed."));
    }
  }

  async fetchTokenPrices(
    mintAddresses: readonly string[],
  ): Promise<Result<ReadonlyMap<string, SharedTokenMarketPrice>, AppError>> {
    const result = new Map<string, SharedTokenMarketPrice>();

    if (mintAddresses.length === 0) {
      return ok(result);
    }

    const canonicalByLower = new Map<string, string>();
    const coreMints: string[] = [];
    const nonCoreMints: string[] = [];
    let upstreamFailures = 0;

    for (const mint of mintAddresses) {
      canonicalByLower.set(mint.toLowerCase(), mint);

      if (CORE_MINT_TO_COINGECKO_ID.has(mint)) {
        coreMints.push(mint);
      } else {
        nonCoreMints.push(mint);
      }
    }

    if (coreMints.length > 0) {
      const okCore = await this.#fetchCoreTokenPricesFromCoinGecko(coreMints, result);

      if (!okCore) {
        upstreamFailures += 1;
      }
    }

    for (let offset = 0; offset < nonCoreMints.length; offset += SIMPLE_TOKEN_PRICE_CHUNK_SIZE) {
      const slice = nonCoreMints.slice(offset, offset + SIMPLE_TOKEN_PRICE_CHUNK_SIZE);
      const okBatch = await this.#fetchSimpleSolanaTokenPrices(slice, canonicalByLower, result);

      if (!okBatch) {
        upstreamFailures += 1;
      }
    }

    const unresolvedMints: string[] = [];

    for (const mint of mintAddresses) {
      if (!result.has(mint)) {
        unresolvedMints.push(mint);
      }
    }

    if (unresolvedMints.length > 0) {
      const onchainChunkSize = this.#coingecko.isPro ? 100 : 30;

      for (let offset = 0; offset < unresolvedMints.length; offset += onchainChunkSize) {
        const slice = unresolvedMints.slice(offset, offset + onchainChunkSize);

        const okOnchain = await this.#fetchOnchainSolanaTokenPrices(
          slice,
          canonicalByLower,
          result,
        );

        if (!okOnchain) {
          upstreamFailures += 1;
        }
      }
    }

    if (result.size === 0 && upstreamFailures > 0) {
      return err(AppError.upstream("CoinGecko token price endpoints failed for all requested mints."));
    }

    return ok(result);
  }

  async fetchSolanaCollectionIdMap(): Promise<Result<ReadonlyMap<string, string>, AppError>> {
    const url = this.#resolveCoinGeckoUrl("nfts/list");

    url.searchParams.set("per_page", "250");
    url.searchParams.set("page", "1");

    try {
      const response = await fetch(url.toString(), {
        method: "GET",
        headers: this.#buildCoinGeckoHeaders(),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      if (!response.ok) {
        this.#logger.error({
          event: "coingecko.nft_list_http_error",
          statusCode: response.status,
          detail: "CoinGecko /nfts/list returned non-OK status.",
        });

        return err(AppError.upstream("CoinGecko NFT list is temporarily unavailable."));
      }

      const parsed = z.array(nftListItemSchema).safeParse(await response.json());

      if (!parsed.success) {
        this.#logger.error({
          event: "coingecko.nft_list_schema_mismatch",
          detail: parsed.error.issues.map((issue) => issue.message).join("; "),
        });

        return err(AppError.upstream("Unexpected NFT directory response from CoinGecko."));
      }

      const slugMap = new Map<string, string>();

      for (const item of parsed.data) {
        if (item.asset_platform_id !== "solana") {
          continue;
        }

        const nameKey = normalizeSlugKey(item.name);

        if (nameKey.length > 0) {
          slugMap.set(nameKey, item.id);
        }

        if (item.symbol !== undefined && item.symbol !== null) {
          const symbolKey = normalizeSlugKey(item.symbol);

          if (symbolKey.length > 0 && !slugMap.has(symbolKey)) {
            slugMap.set(symbolKey, item.id);
          }
        }
      }

      return ok(slugMap);
    } catch (error) {
      this.#logger.error({
        event: "coingecko.nft_list_network_error",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("CoinGecko NFT directory request timed out or failed."));
    }
  }

  async fetchCollectionStatsById(
    coingeckoId: string,
  ): Promise<Result<NftCollectionMarketStats, AppError>> {
    const url = this.#resolveCoinGeckoUrl(`nfts/${encodeURIComponent(coingeckoId)}`);

    try {
      const response = await fetch(url.toString(), {
        method: "GET",
        headers: this.#buildCoinGeckoHeaders(),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      if (response.status === 404) {
        return err(AppError.notFound("NFT collection was not found on CoinGecko."));
      }

      if (!response.ok) {
        this.#logger.error({
          event: "coingecko.nft_detail_http_error",
          statusCode: response.status,
          detail: `collectionId=${coingeckoId}`,
        });

        return err(AppError.upstream("CoinGecko NFT collection stats unavailable."));
      }

      const parsed = nftDetailSchema.safeParse(await response.json());

      if (!parsed.success) {
        this.#logger.error({
          event: "coingecko.nft_detail_schema_mismatch",
          detail: `collectionId=${coingeckoId} ${parsed.error.issues.map((issue) => issue.message).join("; ")}`,
        });

        return err(AppError.upstream("Unexpected NFT collection payload from CoinGecko."));
      }

      const data = parsed.data;

      return ok({
        coingeckoId: data.id,
        name: data.name,
        symbol: data.symbol ?? "",
        description: data.description ?? "",
        smallImageUrl: data.image?.small ?? "",
        bannerImageUrl: data.banner_image ?? "",
        floorPriceUsd: data.floor_price?.usd ?? 0,
        floorPriceNative: data.floor_price?.native_currency ?? 0,
        volume24hUsd: data.volume_24h?.usd ?? 0,
        marketCapUsd: data.market_cap?.usd ?? 0,
        floorChange24hPct: data.floor_price_in_usd_24h_percentage_change ?? 0,
        homepageUrl: fromNullable(data.links?.homepage ?? null),
        twitterUrl: fromNullable(data.links?.twitter ?? null),
        discordUrl: fromNullable(data.links?.discord ?? null),
      });
    } catch (error) {
      this.#logger.error({
        event: "coingecko.nft_detail_network_error",
        detail: `collectionId=${coingeckoId} ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
      });

      return err(AppError.upstream("CoinGecko NFT collection request timed out or failed."));
    }
  }

  async fetchTokensForTab(
    tab: MarketDiscoverTab,
    limit: number,
  ): Promise<Result<readonly MarketTokenItem[], AppError>> {
    if (tab === "trending") {
      const cgTrending = await this.#fetchCoinGeckoOnchainPools("trending_pools", limit);

      if (cgTrending.ok && cgTrending.value.length > 0) {
        return cgTrending;
      }

      this.#logger.warn({
        event: "market.trending_fallback_to_jupiter",
        detail: cgTrending.ok ? "empty_coingecko_pools" : cgTrending.error.message,
      });

      return await this.#fetchJupiterTokensList("/tokens/v2/toptrending/24h", limit);
    }

    if (tab === "new") {
      const cgNew = await this.#fetchCoinGeckoOnchainPools("new_pools", limit);

      if (cgNew.ok && cgNew.value.length > 0) {
        return cgNew;
      }

      this.#logger.warn({
        event: "market.new_tokens_fallback_to_jupiter",
        detail: cgNew.ok ? "empty_coingecko_pools" : cgNew.error.message,
      });

      return await this.#fetchJupiterTokensList("/tokens/v2/recent", limit);
    }

    if (tab === "stocks") {
      return await this.#fetchJupiterTokensList("/tokens/v2/stocks/24h", limit);
    }

    if (tab === "volume") {
      return await this.#fetchJupiterTokensList("/tokens/v2/toptraded/24h", limit);
    }

    if (tab === "market_cap") {
      const organic = await this.#fetchJupiterTokensList("/tokens/v2/toporganicscore/24h", 100);

      if (!organic.ok) {
        return organic;
      }

      const sorted = [...organic.value].sort((left, right) => right.marketCap - left.marketCap);

      return ok(sorted.slice(0, limit));
    }

    const candidates = await this.#fetchJupiterTokensList("/tokens/v2/toptrending/24h", 100);

    if (!candidates.ok) {
      return candidates;
    }

    const gainers: MarketTokenItem[] = [];

    for (const item of candidates.value) {
      if (item.priceChange > 0) {
        gainers.push(item);
      }
    }

    gainers.sort((left, right) => right.priceChange - left.priceChange);

    return ok((gainers.length > 0 ? gainers : candidates.value).slice(0, limit));
  }

  async searchTokens(
    rawQuery: string,
    rawLimit: number,
  ): Promise<Result<readonly MarketTokenItem[], AppError>> {
    const trimmed = rawQuery.trim();
    const limit = Math.max(1, Math.min(50, Math.trunc(rawLimit)));

    if (trimmed.length === 0) {
      return ok([]);
    }

    const isExactMint = SOLANA_MINT_PATTERN.test(trimmed);
    const cleanQuery = isExactMint ? trimmed : trimmed.replace(/^\$+/u, "").trim();

    if (cleanQuery.length === 0) {
      return ok([]);
    }

    const jupiterResult = await this.#searchJupiterTokens(cleanQuery, isExactMint, limit);

    if (jupiterResult.ok && jupiterResult.value.length > 0) {
      return jupiterResult;
    }

    if (!jupiterResult.ok) {
      this.#logger.warn({
        event: "market.search_fallback_to_coingecko",
        detail: `isExactMint=${isExactMint} reason=${jupiterResult.error.message}`,
      });
    }

    if (isExactMint) {
      const exactResult = await this.#fetchCoinGeckoOnchainTokenByMint(cleanQuery);

      if (exactResult.ok && exactResult.value.length > 0) {
        return exactResult;
      }

      return jupiterResult.ok ? ok([]) : exactResult;
    }

    const poolsResult = await this.#searchCoinGeckoOnchainPools(cleanQuery, limit);

    if (poolsResult.ok) {
      return poolsResult;
    }

    return jupiterResult.ok ? ok([]) : poolsResult;
  }

  async #searchJupiterTokens(
    query: string,
    isExactMint: boolean,
    limit: number,
  ): Promise<Result<readonly MarketTokenItem[], AppError>> {
    const url = new URL("/tokens/v2/search", this.#jupiter.baseUrl);

    url.searchParams.set("query", query);

    try {
      const response = await fetch(url.toString(), {
        method: "GET",
        headers: this.#buildJupiterHeaders(),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      if (!response.ok) {
        this.#logger.warn({
          event: "jupiter.search_http_error",
          statusCode: response.status,
          detail: `queryLength=${query.length}`,
        });

        return err(AppError.upstream("Jupiter token search is temporarily unavailable."));
      }

      const parsed = z.array(jupiterTokenV2Schema).safeParse(await response.json());

      if (!parsed.success) {
        this.#logger.warn({
          event: "jupiter.search_schema_mismatch",
          detail: parsed.error.issues.map((issue) => issue.message).join("; "),
        });

        return err(AppError.upstream("Unexpected response from Jupiter token search."));
      }

      const lowerQuery = query.toLowerCase();
      const candidates: MarketTokenItem[] = [];

      for (const token of parsed.data) {
        if (!isExactMint && token.audit?.isSus === true) {
          continue;
        }

        candidates.push(mapJupiterTokenToMarketItem(token));
      }

      candidates.sort((left, right) => {
        const leftExactMint = left.mint === query ? 1 : 0;
        const rightExactMint = right.mint === query ? 1 : 0;

        if (leftExactMint !== rightExactMint) {
          return rightExactMint - leftExactMint;
        }

        const leftExactSymbol = left.symbol.toLowerCase() === lowerQuery ? 1 : 0;
        const rightExactSymbol = right.symbol.toLowerCase() === lowerQuery ? 1 : 0;

        if (leftExactSymbol !== rightExactSymbol) {
          return rightExactSymbol - leftExactSymbol;
        }

        if (left.marketCap !== right.marketCap) {
          return right.marketCap - left.marketCap;
        }

        return right.volume - left.volume;
      });

      return ok(candidates.slice(0, limit));
    } catch (error) {
      this.#logger.warn({
        event: "jupiter.search_network_error",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("Jupiter token search timed out or failed."));
    }
  }

  async #fetchCoinGeckoOnchainTokenByMint(
    mint: string,
  ): Promise<Result<readonly MarketTokenItem[], AppError>> {
    const url = this.#resolveCoinGeckoUrl(
      `onchain/networks/solana/tokens/${encodeURIComponent(mint)}`,
    );

    try {
      const response = await fetch(url.toString(), {
        method: "GET",
        headers: this.#buildCoinGeckoHeaders(),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      if (response.status === 404) {
        return ok([]);
      }

      if (!response.ok) {
        this.#logger.warn({
          event: "coingecko.token_by_mint_http_error",
          statusCode: response.status,
          detail: `mint=${mint}`,
        });

        return err(AppError.upstream("CoinGecko token lookup returned an error."));
      }

      const parsed = onchainSingleTokenSchema.safeParse(await response.json());

      if (!parsed.success) {
        this.#logger.warn({
          event: "coingecko.token_by_mint_schema_mismatch",
          detail: parsed.error.issues.map((issue) => issue.message).join("; "),
        });

        return err(AppError.upstream("Unexpected CoinGecko token lookup schema."));
      }

      const attrs = parsed.data.data.attributes;

      return ok([
        {
          mint: attrs.address,
          name: attrs.name ?? attrs.symbol ?? "Unknown",
          symbol: attrs.symbol ?? "TOKEN",
          icon: attrs.image_url === "missing.png" ? "" : (attrs.image_url ?? ""),
          price: toFiniteNumber(attrs.price_usd),
          volume: toFiniteNumber(attrs.volume_usd?.h24),
          priceChange: 0,
          marketCap: toFiniteNumber(attrs.market_cap_usd) || toFiniteNumber(attrs.fdv_usd),
        },
      ]);
    } catch (error) {
      this.#logger.warn({
        event: "coingecko.token_by_mint_network_error",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("CoinGecko token lookup timed out or failed."));
    }
  }

  async #searchCoinGeckoOnchainPools(
    query: string,
    limit: number,
  ): Promise<Result<readonly MarketTokenItem[], AppError>> {
    const url = this.#resolveCoinGeckoUrl("onchain/search/pools");

    url.searchParams.set("query", query);
    url.searchParams.set("network", "solana");
    url.searchParams.set("include", "base_token");
    url.searchParams.set("page", "1");

    try {
      const response = await fetch(url.toString(), {
        method: "GET",
        headers: this.#buildCoinGeckoHeaders(),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      if (!response.ok) {
        this.#logger.warn({
          event: "coingecko.search_pools_http_error",
          statusCode: response.status,
          detail: `queryLength=${query.length}`,
        });

        return err(AppError.upstream("CoinGecko search pools returned an error."));
      }

      const parsed = onchainPoolsEnvelopeSchema.safeParse(await response.json());

      if (!parsed.success) {
        this.#logger.warn({
          event: "coingecko.search_pools_schema_mismatch",
          detail: parsed.error.issues.map((issue) => issue.message).join("; "),
        });

        return err(AppError.upstream("Unexpected CoinGecko search pools schema."));
      }

      const tokenMetaById = new Map<
        string,
        {
          readonly address: string;
          readonly name: string;
          readonly symbol: string;
          readonly icon: string;
        }
      >();

      for (const inc of parsed.data.included ?? []) {
        tokenMetaById.set(inc.id, {
          address: inc.attributes.address,
          name: inc.attributes.name ?? inc.attributes.symbol ?? "Unknown",
          symbol: inc.attributes.symbol ?? "TOKEN",
          icon: inc.attributes.image_url === "missing.png" ? "" : (inc.attributes.image_url ?? ""),
        });
      }

      const seenMints = new Set<string>();
      const items: MarketTokenItem[] = [];

      for (const pool of parsed.data.data) {
        const refId = pool.relationships?.base_token?.data?.id;
        const meta = refId === undefined ? undefined : tokenMetaById.get(refId);

        const fallbackMint = refId?.startsWith("solana_")
          ? refId.slice("solana_".length)
          : undefined;

        const mint = meta?.address ?? fallbackMint;

        if (mint === undefined || mint.length < 32 || seenMints.has(mint)) {
          continue;
        }

        seenMints.add(mint);
        items.push({
          mint,
          name: meta?.name ?? pool.attributes.name ?? "Unknown",
          symbol: meta?.symbol ?? "TOKEN",
          icon: meta?.icon ?? "",
          price: toFiniteNumber(pool.attributes.base_token_price_usd),
          volume: toFiniteNumber(pool.attributes.volume_usd?.h24),
          priceChange: toFiniteNumber(pool.attributes.price_change_percentage?.h24),
          marketCap:
            toFiniteNumber(pool.attributes.market_cap_usd) ||
            toFiniteNumber(pool.attributes.fdv_usd),
        });

        if (items.length >= limit) {
          break;
        }
      }

      return ok(items);
    } catch (error) {
      this.#logger.warn({
        event: "coingecko.search_pools_network_error",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("CoinGecko search pools timed out or failed."));
    }
  }

  async #fetchCoreTokenPricesFromCoinGecko(
    coreMints: readonly string[],
    target: Map<string, SharedTokenMarketPrice>,
  ): Promise<boolean> {
    const requestedIds: string[] = [];

    for (const mint of coreMints) {
      const cgId = CORE_MINT_TO_COINGECKO_ID.get(mint);

      if (cgId !== undefined) {
        requestedIds.push(cgId);
      }
    }

    if (requestedIds.length === 0) {
      return true;
    }

    const url = this.#resolveCoinGeckoUrl("simple/price");

    url.searchParams.set("ids", requestedIds.join(","));
    url.searchParams.set("vs_currencies", "usd");
    url.searchParams.set("include_24hr_change", "true");
    url.searchParams.set("include_market_cap", "true");

    try {
      const response = await fetch(url.toString(), {
        method: "GET",
        headers: this.#buildCoinGeckoHeaders(),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      if (!response.ok) {
        this.#logger.warn({
          event: "coingecko.core_price_http_error",
          statusCode: response.status,
          detail: `ids=${requestedIds.join(",")} falling_back_to_onchain`,
        });

        return false;
      }

      const parsed = simplePriceMapSchema.safeParse(await response.json());

      if (!parsed.success) {
        this.#logger.warn({
          event: "coingecko.core_price_schema_mismatch",
          detail: parsed.error.issues.map((issue) => issue.message).join("; "),
        });

        return false;
      }

      for (const mint of coreMints) {
        const cgId = CORE_MINT_TO_COINGECKO_ID.get(mint);
        const entry = cgId === undefined ? undefined : parsed.data[cgId];

        if (entry?.usd !== undefined && entry.usd > 0) {
          target.set(mint, {
            mintAddress: mint,
            priceUsd: entry.usd,
            priceChange24hPct: entry.usd_24h_change ?? 0,
            marketCapUsd: entry.usd_market_cap ?? 0,
          });
        }
      }

      return true;
    } catch (error) {
      this.#logger.warn({
        event: "coingecko.core_price_network_error",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return false;
    }
  }

  async #fetchSimpleSolanaTokenPrices(
    mints: readonly string[],
    canonicalByLower: ReadonlyMap<string, string>,
    target: Map<string, SharedTokenMarketPrice>,
  ): Promise<boolean> {
    const url = this.#resolveCoinGeckoUrl("simple/token_price/solana");

    url.searchParams.set("contract_addresses", mints.join(","));
    url.searchParams.set("vs_currencies", "usd");
    url.searchParams.set("include_24hr_change", "true");
    url.searchParams.set("include_market_cap", "true");

    try {
      const response = await fetch(url.toString(), {
        method: "GET",
        headers: this.#buildCoinGeckoHeaders(),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      if (!response.ok) {
        this.#logger.warn({
          event: "coingecko.token_price_http_error",
          statusCode: response.status,
          detail: `mintCount=${mints.length} falling_back_to_onchain`,
        });

        return false;
      }

      const parsed = simplePriceMapSchema.safeParse(await response.json());

      if (!parsed.success) {
        this.#logger.warn({
          event: "coingecko.token_price_schema_mismatch",
          detail: parsed.error.issues.map((issue) => issue.message).join("; "),
        });

        return false;
      }

      for (const [key, entry] of Object.entries(parsed.data)) {
        const canonical = canonicalByLower.get(key.toLowerCase()) ?? key;

        if (entry.usd !== undefined && entry.usd > 0) {
          target.set(canonical, {
            mintAddress: canonical,
            priceUsd: entry.usd,
            priceChange24hPct: entry.usd_24h_change ?? 0,
            marketCapUsd: entry.usd_market_cap ?? 0,
          });
        }
      }

      return true;
    } catch (error) {
      this.#logger.warn({
        event: "coingecko.token_price_network_error",
        detail: `mintCount=${mints.length} ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
      });

      return false;
    }
  }

  async #fetchOnchainSolanaTokenPrices(
    mints: readonly string[],
    canonicalByLower: ReadonlyMap<string, string>,
    target: Map<string, SharedTokenMarketPrice>,
  ): Promise<boolean> {
    const encodedAddresses = encodeURIComponent(mints.join(","));

    const url = this.#resolveCoinGeckoUrl(
      `onchain/simple/networks/solana/token_price/${encodedAddresses}`,
    );

    url.searchParams.set("include_24hr_price_change", "true");
    url.searchParams.set("include_market_cap", "true");
    url.searchParams.set("mcap_fdv_fallback", "true");

    try {
      const response = await fetch(url.toString(), {
        method: "GET",
        headers: this.#buildCoinGeckoHeaders(),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      if (!response.ok) {
        this.#logger.warn({
          event: "coingecko.onchain_price_http_error",
          statusCode: response.status,
          detail: `mintCount=${mints.length}`,
        });

        return false;
      }

      const parsed = onchainPriceResponseSchema.safeParse(await response.json());

      if (!parsed.success) {
        this.#logger.warn({
          event: "coingecko.onchain_price_schema_mismatch",
          detail: parsed.error.issues.map((issue) => issue.message).join("; "),
        });

        return false;
      }

      const attrs = parsed.data.data.attributes;

      for (const [key, rawPrice] of Object.entries(attrs.token_prices)) {
        const priceUsd = toFiniteNumber(rawPrice);

        if (priceUsd <= 0) {
          continue;
        }

        const canonical = canonicalByLower.get(key.toLowerCase()) ?? key;
        const changePct = toFiniteNumber(attrs.h24_price_change_percentage?.[key]);
        const marketCap = toFiniteNumber(attrs.market_cap_usd?.[key]);

        target.set(canonical, {
          mintAddress: canonical,
          priceUsd,
          priceChange24hPct: changePct,
          marketCapUsd: marketCap,
        });
      }

      return true;
    } catch (error) {
      this.#logger.warn({
        event: "coingecko.onchain_price_network_error",
        detail: `mintCount=${mints.length} ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
      });

      return false;
    }
  }

  async #fetchCoinGeckoOnchainPools(
    poolKind: "trending_pools" | "new_pools",
    limit: number,
  ): Promise<Result<readonly MarketTokenItem[], AppError>> {
    const url = this.#resolveCoinGeckoUrl(`onchain/networks/solana/${poolKind}`);

    url.searchParams.set("include", "base_token");
    url.searchParams.set("page", "1");

    try {
      const response = await fetch(url.toString(), {
        method: "GET",
        headers: this.#buildCoinGeckoHeaders(),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      if (!response.ok) {
        this.#logger.warn({
          event: "coingecko.onchain_pools_http_error",
          statusCode: response.status,
          detail: `poolKind=${poolKind}`,
        });

        return err(AppError.upstream("CoinGecko Onchain pools endpoint returned an error."));
      }

      const parsed = onchainPoolsEnvelopeSchema.safeParse(await response.json());

      if (!parsed.success) {
        this.#logger.warn({
          event: "coingecko.onchain_pools_schema_mismatch",
          detail: `poolKind=${poolKind} ${parsed.error.issues.map((issue) => issue.message).join("; ")}`,
        });

        return err(AppError.upstream("Unexpected CoinGecko Onchain pools schema."));
      }

      const tokenMetaById = new Map<
        string,
        { readonly address: string; readonly name: string; readonly symbol: string; readonly icon: string }
      >();

      for (const inc of parsed.data.included ?? []) {
        tokenMetaById.set(inc.id, {
          address: inc.attributes.address,
          name: inc.attributes.name ?? inc.attributes.symbol ?? "Unknown",
          symbol: inc.attributes.symbol ?? "TOKEN",
          icon: inc.attributes.image_url === "missing.png" ? "" : (inc.attributes.image_url ?? ""),
        });
      }

      const seenMints = new Set<string>();
      const items: MarketTokenItem[] = [];

      for (const pool of parsed.data.data) {
        const refId = pool.relationships?.base_token?.data?.id;
        const meta = refId === undefined ? undefined : tokenMetaById.get(refId);
        const fallbackMint = refId?.startsWith("solana_") ? refId.slice("solana_".length) : undefined;
        const mint = meta?.address ?? fallbackMint;

        if (mint === undefined || mint.length < 32 || seenMints.has(mint)) {
          continue;
        }

        seenMints.add(mint);
        items.push({
          mint,
          name: meta?.name ?? pool.attributes.name ?? "Unknown",
          symbol: meta?.symbol ?? "TOKEN",
          icon: meta?.icon ?? "",
          price: toFiniteNumber(pool.attributes.base_token_price_usd),
          volume: toFiniteNumber(pool.attributes.volume_usd?.h24),
          priceChange: toFiniteNumber(pool.attributes.price_change_percentage?.h24),
          marketCap:
            toFiniteNumber(pool.attributes.market_cap_usd) ||
            toFiniteNumber(pool.attributes.fdv_usd),
        });

        if (items.length >= limit) {
          break;
        }
      }

      return ok(items);
    } catch (error) {
      this.#logger.warn({
        event: "coingecko.onchain_pools_network_error",
        detail: `poolKind=${poolKind} ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
      });

      return err(AppError.upstream("CoinGecko Onchain pools request timed out or failed."));
    }
  }

  async #fetchJupiterTokensList(
    path: string,
    limit: number,
  ): Promise<Result<readonly MarketTokenItem[], AppError>> {
    const url = new URL(path, this.#jupiter.baseUrl);

    url.searchParams.set("limit", String(Math.min(100, Math.max(1, limit))));

    try {
      const response = await fetch(url.toString(), {
        method: "GET",
        headers: this.#buildJupiterHeaders(),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      if (!response.ok) {
        this.#logger.error({
          event: "jupiter.tokens_http_error",
          statusCode: response.status,
          detail: `path=${path}`,
        });

        return err(AppError.upstream("Jupiter Tokens v2 API is temporarily unavailable."));
      }

      const parsed = z.array(jupiterTokenV2Schema).safeParse(await response.json());

      if (!parsed.success) {
        this.#logger.error({
          event: "jupiter.tokens_schema_mismatch",
          detail: `path=${path} ${parsed.error.issues.map((issue) => issue.message).join("; ")}`,
        });

        return err(AppError.upstream("Unexpected response from Jupiter Tokens v2 API."));
      }

      const safeItems: MarketTokenItem[] = [];

      for (const token of parsed.data) {
        if (token.audit?.isSus === true) {
          continue;
        }

        safeItems.push(mapJupiterTokenToMarketItem(token));

        if (safeItems.length >= limit) {
          break;
        }
      }

      return ok(safeItems);
    } catch (error) {
      this.#logger.error({
        event: "jupiter.tokens_network_error",
        detail: `path=${path} ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
      });

      return err(AppError.upstream("Jupiter Tokens v2 request timed out or failed."));
    }
  }
}
