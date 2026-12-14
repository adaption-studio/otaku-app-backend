import { z } from "zod";

import type { CoingeckoConfig, JupiterConfig } from "@/config/environment.ts";
import type { OnChainTokenSafetyReport, TokenIntelligenceGateway } from "@/domain/ai/ports.ts";
import type { TokenInfoContract, TokenSummaryContract } from "@/domain/ai/schemas.ts";
import type { SolanaRpcUpstream } from "@/domain/rpc/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const UPSTREAM_TIMEOUT_MS = 10_000;

const cgOnchainTokenReplySchema = z.object({
  data: z.object({
    attributes: z.object({
      address: z.string().optional(),
      name: z.string().optional(),
      symbol: z.string().optional(),
      image_url: z.string().nullable().optional(),
      price_usd: z.union([z.string(), z.number()]).nullable().optional(),
      fdv_usd: z.union([z.string(), z.number()]).nullable().optional(),
      market_cap_usd: z.union([z.string(), z.number()]).nullable().optional(),
      total_reserve_in_usd: z.union([z.string(), z.number()]).nullable().optional(),
      volume_usd: z
        .object({
          h24: z.union([z.string(), z.number()]).nullable().optional(),
        })
        .optional(),
    }),
  }),
  included: z
    .array(
      z.object({
        attributes: z
          .object({
            price_change_percentage: z
              .object({
                h24: z.union([z.string(), z.number()]).nullable().optional(),
              })
              .optional(),
            reserve_in_usd: z.union([z.string(), z.number()]).nullable().optional(),
          })
          .optional(),
      }),
    )
    .optional(),
});

const jupiterSearchTokenSchema = z.object({
  id: z.string(),
  name: z.string(),
  symbol: z.string(),
  icon: z.string().nullable().optional(),
  usdPrice: z.number().nullable().optional(),
  mcap: z.number().nullable().optional(),
  fdv: z.number().nullable().optional(),
  audit: z
    .object({
      isSus: z.boolean().optional(),
    })
    .optional(),
  stats24h: z
    .object({
      priceChange: z.number().nullable().optional(),
      buyVolume: z.number().nullable().optional(),
      sellVolume: z.number().nullable().optional(),
    })
    .optional(),
});

const heliusAssetRpcSchema = z.object({
  result: z
    .object({
      content: z
        .object({
          metadata: z
            .object({
              name: z.string().optional(),
              symbol: z.string().optional(),
              description: z.string().optional(),
            })
            .optional(),
          links: z
            .object({
              image: z.string().optional(),
              external_url: z.string().optional(),
            })
            .optional(),
        })
        .optional(),
      token_info: z
        .object({
          mint_authority: z.string().nullable().optional(),
          freeze_authority: z.string().nullable().optional(),
        })
        .optional(),
    })
    .optional(),
});

const tokenSupplyRpcSchema = z.object({
  result: z
    .object({
      value: z.object({
        uiAmount: z.number().nullable().optional(),
      }),
    })
    .optional(),
});

const largestAccountsRpcSchema = z.object({
  result: z
    .object({
      value: z.array(
        z.object({
          uiAmount: z.number().nullable().optional(),
        }),
      ),
    })
    .optional(),
});

function toNullableNumber(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined) {
    return null;
  }

  const parsed = Number(raw);

  return Number.isFinite(parsed) ? parsed : null;
}

export class CoinGeckoHeliusTokenIntelligenceClient implements TokenIntelligenceGateway {
  readonly #coingecko: CoingeckoConfig;
  readonly #jupiter: JupiterConfig;
  readonly #rpcUpstream: SolanaRpcUpstream;
  readonly #logger: Logger;

  constructor(
    coingecko: CoingeckoConfig,
    jupiter: JupiterConfig,
    rpcUpstream: SolanaRpcUpstream,
    logger: Logger,
  ) {
    this.#coingecko = coingecko;
    this.#jupiter = jupiter;
    this.#rpcUpstream = rpcUpstream;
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

  async fetchTokenDetails(mint: string): Promise<Result<TokenInfoContract, AppError>> {
    const [cgResult, safetyResult, assetMeta] = await Promise.all([
      this.#fetchCoinGeckoToken(mint),
      this.checkTokenSafety(mint),
      this.#fetchHeliusAssetMetadata(mint),
    ]);

    if (!cgResult.ok && assetMeta === undefined) {
      return cgResult;
    }

    const attrs = cgResult.ok ? cgResult.value.data.attributes : undefined;
    const topPool = cgResult.ok ? cgResult.value.included?.[0]?.attributes : undefined;
    const safety = safetyResult.ok ? safetyResult.value : undefined;

    const name = attrs?.name ?? assetMeta?.name ?? mint.slice(0, 8);
    const symbol = (attrs?.symbol ?? assetMeta?.symbol ?? "TOKEN").toUpperCase();
    const iconUrl = attrs?.image_url ?? assetMeta?.imageUrl ?? "";
    const price = toNullableNumber(attrs?.price_usd);
    const priceChange = toNullableNumber(topPool?.price_change_percentage?.h24);
    const marketCap = toNullableNumber(attrs?.market_cap_usd) ?? toNullableNumber(attrs?.fdv_usd);

    const liquidity =
      toNullableNumber(attrs?.total_reserve_in_usd) ?? toNullableNumber(topPool?.reserve_in_usd);

    const volume = toNullableNumber(attrs?.volume_usd?.h24);

    return ok({
      name,
      symbol,
      address: mint,
      iconUrl,
      price,
      priceChange,
      marketCap,
      liquidity,
      volume,
      description: assetMeta?.description ?? null,
      websiteUrl: assetMeta?.websiteUrl ?? null,
      twitterUrl: null,
      telegramUrl: null,
      dexPaid: null,
      alert: safety !== undefined && safety.warnings.length > 0 ? safety.warnings.join("; ") : null,
      devHoldings: null,
      topHolders:
        safety?.top10HoldersPct !== null && safety?.top10HoldersPct !== undefined
          ? `${safety.top10HoldersPct.toFixed(2)}%`
          : null,
      holderCount: null,
      audit: safety?.audit ?? null,
      insiders: null,
      chartData: null,
    });
  }

  async searchTokens(
    query: string,
    limit: number,
  ): Promise<Result<readonly TokenSummaryContract[], AppError>> {
    const boundedLimit = Math.max(1, Math.min(20, Math.trunc(limit)));
    const url = new URL(`${this.#jupiter.baseUrl}/tokens/v2/search`);

    url.searchParams.set("query", query.trim());

    try {
      const response = await fetch(url.toString(), {
        method: "GET",
        headers: this.#buildJupiterHeaders(),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      if (!response.ok) {
        this.#logger.error({
          event: "ai.search_tokens_http_error",
          statusCode: response.status,
          detail: `query=${query.slice(0, 40)}`,
        });

        return err(AppError.upstream("Token search upstream returned an error."));
      }

      const parsed = z.array(jupiterSearchTokenSchema).safeParse(await response.json());

      if (!parsed.success) {
        this.#logger.error({
          event: "ai.search_tokens_schema_mismatch",
          detail: parsed.error.issues.map((issue) => issue.message).join("; "),
        });

        return err(AppError.upstream("Unexpected token search response schema."));
      }

      const items: TokenSummaryContract[] = [];

      for (const token of parsed.data) {
        if (token.audit?.isSus === true) {
          continue;
        }

        const buyVol = token.stats24h?.buyVolume ?? 0;
        const sellVol = token.stats24h?.sellVolume ?? 0;

        items.push({
          name: token.name,
          symbol: token.symbol,
          address: token.id,
          iconUrl: token.icon ?? "",
          price: token.usdPrice ?? null,
          priceChange: token.stats24h?.priceChange ?? null,
          marketCap: token.mcap ?? token.fdv ?? null,
          volume: buyVol + sellVol > 0 ? buyVol + sellVol : null,
        });

        if (items.length >= boundedLimit) {
          break;
        }
      }

      return ok(items);
    } catch (error) {
      this.#logger.error({
        event: "ai.search_tokens_network_error",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("Token search request timed out or failed."));
    }
  }

  async checkTokenSafety(mint: string): Promise<Result<OnChainTokenSafetyReport, AppError>> {
    const [assetRes, supplyRes, largestRes] = await Promise.all([
      this.#rpcUpstream.forwardJsonRpc(
        JSON.stringify({ jsonrpc: "2.0", id: "ai-asset", method: "getAsset", params: { id: mint } }),
      ),
      this.#rpcUpstream.forwardJsonRpc(
        JSON.stringify({ jsonrpc: "2.0", id: "ai-supply", method: "getTokenSupply", params: [mint] }),
      ),
      this.#rpcUpstream.forwardJsonRpc(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "ai-largest",
          method: "getTokenLargestAccounts",
          params: [mint],
        }),
      ),
    ]);

    let mintAuthorityRevoked = true;
    let freezeAuthorityRevoked = true;
    const warnings: string[] = [];

    if (assetRes.ok) {
      try {
        const parsed = heliusAssetRpcSchema.safeParse(JSON.parse(assetRes.value.rawBody));

        if (parsed.success && parsed.data.result?.token_info !== undefined) {
          const info = parsed.data.result.token_info;

          if (info.mint_authority !== null && info.mint_authority !== undefined && info.mint_authority.length > 0) {
            mintAuthorityRevoked = false;
            warnings.push("Mint authority is still active");
          }

          if (info.freeze_authority !== null && info.freeze_authority !== undefined && info.freeze_authority.length > 0) {
            freezeAuthorityRevoked = false;
            warnings.push("Freeze authority is still active");
          }
        }
      } catch (error) {
        this.#logger.warn({
          event: "ai.safety_asset_parse_error",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }

    let top10HoldersPct: number | null = null;

    if (supplyRes.ok && largestRes.ok) {
      try {
        const supplyParsed = tokenSupplyRpcSchema.safeParse(JSON.parse(supplyRes.value.rawBody));
        const largestParsed = largestAccountsRpcSchema.safeParse(JSON.parse(largestRes.value.rawBody));
        const totalSupply = supplyParsed.success ? (supplyParsed.data.result?.value.uiAmount ?? 0) : 0;

        if (totalSupply > 0 && largestParsed.success && largestParsed.data.result !== undefined) {
          let top10Sum = 0;

          for (const acct of largestParsed.data.result.value.slice(0, 10)) {
            top10Sum += acct.uiAmount ?? 0;
          }

          top10HoldersPct = Math.min(100, Number(((top10Sum / totalSupply) * 100).toFixed(2)));

          if (top10HoldersPct >= 50) {
            warnings.push(`High top-10 holder concentration (${top10HoldersPct.toFixed(1)}%)`);
          }
        }
      } catch (error) {
        this.#logger.warn({
          event: "ai.safety_holders_parse_error",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return ok({
      mint,
      audit: warnings.length > 0 ? "warn" : "pass",
      mintAuthorityRevoked,
      freezeAuthorityRevoked,
      top10HoldersPct,
      warnings,
    });
  }

  async #fetchCoinGeckoToken(
    mint: string,
  ): Promise<Result<z.infer<typeof cgOnchainTokenReplySchema>, AppError>> {
    const url = new URL(
      `${this.#coingecko.baseUrl}/onchain/networks/solana/tokens/${encodeURIComponent(mint)}`,
    );

    url.searchParams.set("include", "top_pools");

    try {
      const response = await fetch(url.toString(), {
        method: "GET",
        headers: this.#buildCoinGeckoHeaders(),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      if (!response.ok) {
        this.#logger.warn({
          event: "ai.coingecko_token_detail_http_error",
          statusCode: response.status,
          detail: `mint=${mint.slice(0, 12)}`,
        });

        return err(AppError.upstream("CoinGecko token detail returned an error."));
      }

      const parsed = cgOnchainTokenReplySchema.safeParse(await response.json());

      if (!parsed.success) {
        this.#logger.warn({
          event: "ai.coingecko_token_detail_schema_mismatch",
          detail: parsed.error.issues.map((issue) => issue.message).join("; "),
        });

        return err(AppError.upstream("Unexpected CoinGecko token detail schema."));
      }

      return ok(parsed.data);
    } catch (error) {
      this.#logger.error({
        event: "ai.coingecko_token_detail_network_error",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("CoinGecko token detail request timed out or failed."));
    }
  }

  async #fetchHeliusAssetMetadata(
    mint: string,
  ): Promise<
    | {
        readonly name?: string | undefined;
        readonly symbol?: string | undefined;
        readonly description?: string | undefined;
        readonly imageUrl?: string | undefined;
        readonly websiteUrl?: string | undefined;
      }
    | undefined
  > {
    const res = await this.#rpcUpstream.forwardJsonRpc(
      JSON.stringify({ jsonrpc: "2.0", id: "ai-meta", method: "getAsset", params: { id: mint } }),
    );

    if (!res.ok) {
      return undefined;
    }

    try {
      const parsed = heliusAssetRpcSchema.safeParse(JSON.parse(res.value.rawBody));

      if (!parsed.success || parsed.data.result?.content === undefined) {
        return undefined;
      }

      const content = parsed.data.result.content;

      return {
        name: content.metadata?.name,
        symbol: content.metadata?.symbol,
        description: content.metadata?.description,
        imageUrl: content.links?.image,
        websiteUrl: content.links?.external_url,
      };
    } catch {
      return undefined;
    }
  }
}
