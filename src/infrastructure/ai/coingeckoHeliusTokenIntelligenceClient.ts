import { z } from "zod";

import type { CoingeckoConfig, JupiterConfig } from "@/config/environment.ts";
import type {
  OnChainTokenSafetyReport,
  SolanaDexSlug,
  TokenIntelligenceGateway,
} from "@/domain/ai/ports.ts";
import type { TokenInfoContract, TokenSummaryContract } from "@/domain/ai/schemas.ts";
import type {
  TokenCandlePoint,
  TokenDetailsGateway,
  TokenDetailsTimeframe,
  TokenDetailsView,
  TokenSocialLinksRecord,
} from "@/domain/market/ports.ts";
import type { SolanaRpcUpstream } from "@/domain/rpc/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const UPSTREAM_TIMEOUT_MS = 10_000;

const RUGCHECK_TIMEOUT_MS = 4_500;

const rugCheckReportSchema = z.object({
  rugged: z.boolean().nullable().optional(),
  score: z.number().nullable().optional(),
  score_normalised: z.number().nullable().optional(),
  totalHolders: z.number().nullable().optional(),
  graphInsidersDetected: z.number().nullable().optional(),
  mintAuthority: z.string().nullable().optional(),
  freezeAuthority: z.string().nullable().optional(),
  risks: z
    .array(
      z.object({
        name: z.string(),
        level: z.string().optional(),
        description: z.string().optional(),
      }),
    )
    .nullable()
    .optional(),
  topHolders: z
    .array(
      z.object({
        pct: z.number().nullable().optional(),
        insider: z.boolean().nullable().optional(),
      }),
    )
    .nullable()
    .optional(),
  markets: z
    .array(
      z.object({
        lp: z
          .object({
            lpLockedPct: z.number().nullable().optional(),
          })
          .nullable()
          .optional(),
      }),
    )
    .nullable()
    .optional(),
});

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
        id: z.string().optional(),
        attributes: z
          .object({
            address: z.string().optional(),
            price_change_percentage: z
              .object({
                h24: z.union([z.string(), z.number()]).nullable().optional(),
              })
              .optional(),
            volume_usd: z
              .object({
                h1: z.union([z.string(), z.number()]).nullable().optional(),
                h6: z.union([z.string(), z.number()]).nullable().optional(),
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

const cgOnchainTokenInfoSchema = z.object({
  data: z.object({
    attributes: z.object({
      description: z.string().nullable().optional(),
      websites: z.array(z.string()).nullable().optional(),
      twitter_handle: z.string().nullable().optional(),
      telegram_handle: z.string().nullable().optional(),
      discord_url: z.string().nullable().optional(),
      image_url: z.string().nullable().optional(),
    }),
  }),
});

const cgDexPoolsResponseSchema = z.object({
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

const cgOhlcvResponseSchema = z.object({
  data: z.object({
    attributes: z.object({
      ohlcv_list: z.array(z.tuple([z.number(), z.number(), z.number(), z.number(), z.number(), z.number()])),
    }),
  }),
});

const jupiterSearchTokenSchema = z.object({
  id: z.string(),
  name: z.string(),
  symbol: z.string(),
  icon: z.string().nullable().optional(),
  usdPrice: z.number().nullable().optional(),
  mcap: z.number().nullable().optional(),
  fdv: z.number().nullable().optional(),
  holderCount: z.number().nullable().optional(),
  isVerified: z.boolean().nullable().optional(),
  audit: z
    .object({
      isSus: z.boolean().optional(),
      mintAuthorityDisabled: z.boolean().optional(),
      freezeAuthorityDisabled: z.boolean().optional(),
      topHoldersPercentage: z.number().nullable().optional(),
      devBalancePercentage: z.number().nullable().optional(),
      devMints: z.number().nullable().optional(),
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

function sanitizeHttpsUrl(raw: string | null | undefined): string | undefined {
  if (raw === null || raw === undefined) {
    return undefined;
  }

  const trimmed = raw.trim();

  if (trimmed.length === 0) {
    return undefined;
  }

  try {
    const parsed = new URL(trimmed);

    return parsed.protocol === "https:" ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}

function buildHandleUrl(base: string, handle: string | null | undefined): string | undefined {
  if (handle === null || handle === undefined) {
    return undefined;
  }

  const clean = handle.trim().replace(/^@+/u, "");

  if (clean.length === 0 || clean.length > 64 || !/^[\w.-]+$/u.test(clean)) {
    return undefined;
  }

  return `${base}${clean}`;
}

interface OhlcvQueryParams {
  readonly bucket: "minute" | "hour" | "day";
  readonly aggregate: number;
  readonly limit: number;
}

function resolveOhlcvParams(timeframe: TokenDetailsTimeframe): OhlcvQueryParams {
  switch (timeframe) {
    case "1H":
      return { bucket: "minute", aggregate: 1, limit: 60 };
    case "6H":
      return { bucket: "minute", aggregate: 15, limit: 24 };
    case "12H":
      return { bucket: "minute", aggregate: 15, limit: 48 };
    case "24H":
      return { bucket: "hour", aggregate: 1, limit: 24 };
    case "7D":
      return { bucket: "hour", aggregate: 4, limit: 42 };
    case "30D":
      return { bucket: "day", aggregate: 1, limit: 30 };
    case "ALL":
      return { bucket: "day", aggregate: 1, limit: 90 };
  }
}

function deriveRiskLevel(input: {
  readonly mintRevoked: boolean;
  readonly freezeRevoked: boolean;
  readonly top10Pct: number | null;
  readonly liquidityUsd: number;
  readonly isVerified: boolean;
}): "Low" | "Medium" | "High" {
  if (input.isVerified && input.mintRevoked && input.freezeRevoked && input.liquidityUsd >= 250_000) {
    return "Low";
  }

  if (!input.mintRevoked || !input.freezeRevoked || (input.top10Pct !== null && input.top10Pct > 55)) {
    return "High";
  }

  if (input.liquidityUsd < 50_000 || (input.top10Pct !== null && input.top10Pct > 35)) {
    return "Medium";
  }

  return "Low";
}

function buildQuickAiReview(input: {
  readonly symbol: string;
  readonly riskLevel: "Low" | "Medium" | "High";
  readonly liquidityUsd: number;
  readonly volume24hUsd: number;
  readonly mintRevoked: boolean;
  readonly freezeRevoked: boolean;
  readonly isVerified: boolean;
}): string {
  const parts: string[] = [];

  if (input.isVerified) {
    parts.push(`${input.symbol} is a verified Solana token`);
  } else {
    parts.push(`${input.symbol} is an unverified Solana SPL token`);
  }

  if (input.liquidityUsd >= 1_000_000) {
    parts.push("with deep DEX liquidity");
  } else if (input.liquidityUsd >= 100_000) {
    parts.push("with moderate DEX liquidity");
  } else if (input.liquidityUsd > 0) {
    parts.push("with thin DEX liquidity (higher slippage risk)");
  }

  if (input.mintRevoked && input.freezeRevoked) {
    parts.push("and both mint and freeze authorities revoked.");
  } else {
    parts.push("— review active mint/freeze authorities before trading.");
  }

  if (input.volume24hUsd >= 1_000_000) {
    parts.push("Strong 24h trading activity.");
  }

  return `${parts.join(" ")} Risk profile: ${input.riskLevel}.`;
}

export class CoinGeckoHeliusTokenIntelligenceClient
  implements TokenIntelligenceGateway, TokenDetailsGateway
{
  readonly #coingecko: CoingeckoConfig;
  readonly #jupiter: JupiterConfig;
  readonly #rpcUpstream: SolanaRpcUpstream;
  readonly #logger: Logger;
  readonly #rugCheckBaseUrl: string;

  constructor(
    coingecko: CoingeckoConfig,
    jupiter: JupiterConfig,
    rpcUpstream: SolanaRpcUpstream,
    logger: Logger,
    rugCheckBaseUrl = "https://api.rugcheck.xyz",
  ) {
    this.#coingecko = coingecko;
    this.#jupiter = jupiter;
    this.#rpcUpstream = rpcUpstream;
    this.#logger = logger;
    this.#rugCheckBaseUrl = rugCheckBaseUrl.replace(/\/+$/u, "");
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
    const [cgResult, infoMeta, jupMatch, safetyResult, assetMeta] = await Promise.all([
      this.#fetchCoinGeckoToken(mint),
      this.#fetchCoinGeckoTokenInfo(mint),
      this.#fetchJupiterTokenByMint(mint),
      this.checkTokenSafety(mint),
      this.#fetchHeliusAssetMetadata(mint),
    ]);

    if (!cgResult.ok && jupMatch === undefined && assetMeta === undefined) {
      return cgResult;
    }

    const attrs = cgResult.ok ? cgResult.value.data.attributes : undefined;
    const topPoolEntry = cgResult.ok ? cgResult.value.included?.[0] : undefined;
    const topPool = topPoolEntry?.attributes;
    const safety = safetyResult.ok ? safetyResult.value : undefined;

    const topPoolAddress =
      topPool?.address ??
      (topPoolEntry?.id?.startsWith("solana_") ? topPoolEntry.id.slice("solana_".length) : undefined);

    const rawCandles =
      topPoolAddress !== undefined && topPoolAddress.length >= 32
        ? await this.#fetchPoolOhlcv(topPoolAddress, mint, "24H")
        : [];

    const candles =
      rawCandles.length < 2 && topPoolAddress !== undefined && topPoolAddress.length >= 32
        ? await this.#fetchPoolOhlcv(topPoolAddress, mint, "1H")
        : rawCandles;

    const chartData =
      candles.length >= 2
        ? candles.map((candle) => ({ time: candle.timestamp, value: candle.close }))
        : null;

    const name = attrs?.name ?? jupMatch?.name ?? assetMeta?.name ?? mint.slice(0, 8);
    const symbol = (attrs?.symbol ?? jupMatch?.symbol ?? assetMeta?.symbol ?? "TOKEN").toUpperCase();

    const rawIcon =
      jupMatch?.icon ??
      (attrs?.image_url === "missing.png" ? undefined : attrs?.image_url) ??
      (infoMeta?.imageUrl === "missing.png" ? undefined : infoMeta?.imageUrl) ??
      assetMeta?.imageUrl ??
      "";

    const iconUrl = sanitizeHttpsUrl(rawIcon) ?? "";
    const price = toNullableNumber(attrs?.price_usd) ?? jupMatch?.usdPrice ?? null;

    const priceChange =
      toNullableNumber(topPool?.price_change_percentage?.h24) ??
      jupMatch?.stats24h?.priceChange ??
      null;

    const marketCap =
      toNullableNumber(attrs?.market_cap_usd) ??
      toNullableNumber(attrs?.fdv_usd) ??
      jupMatch?.mcap ??
      jupMatch?.fdv ??
      null;

    const liquidity =
      toNullableNumber(attrs?.total_reserve_in_usd) ?? toNullableNumber(topPool?.reserve_in_usd);

    const jupVol24h =
      jupMatch?.stats24h !== undefined
        ? (jupMatch.stats24h.buyVolume ?? 0) + (jupMatch.stats24h.sellVolume ?? 0)
        : null;

    const volume = toNullableNumber(attrs?.volume_usd?.h24) ?? jupVol24h;

    const top10Pct = safety?.top10HoldersPct ?? jupMatch?.audit?.topHoldersPercentage ?? null;
    const devPct = jupMatch?.audit?.devBalancePercentage ?? null;
    const rawHolders = jupMatch?.holderCount ?? null;

    const formattedHolders =
      rawHolders !== null && Number.isFinite(rawHolders) && rawHolders > 0
        ? rawHolders >= 1_000_000
          ? `${(rawHolders / 1_000_000).toFixed(1)}M`
          : rawHolders >= 1_000
            ? `${(rawHolders / 1_000).toFixed(1)}K`
            : String(Math.trunc(rawHolders))
        : null;

    const formattedInsiders =
      safety?.insidersPct !== null && safety?.insidersPct !== undefined
        ? `${safety.insidersPct.toFixed(1)}%`
        : safety?.insidersDetected !== null && safety?.insidersDetected !== undefined
          ? safety.insidersDetected === 0
            ? "0%"
            : `${safety.insidersDetected} wallets`
          : null;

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
      description: infoMeta?.description?.trim() ?? assetMeta?.description ?? null,
      websiteUrl: sanitizeHttpsUrl(infoMeta?.website ?? assetMeta?.websiteUrl) ?? null,
      twitterUrl: buildHandleUrl("https://x.com/", infoMeta?.twitterHandle) ?? null,
      telegramUrl: buildHandleUrl("https://t.me/", infoMeta?.telegramHandle) ?? null,
      dexPaid: null,
      alert: safety !== undefined && safety.warnings.length > 0 ? safety.warnings.join("; ") : null,
      devHoldings: devPct !== null && Number.isFinite(devPct) ? `${devPct.toFixed(2)}%` : null,
      topHolders: top10Pct !== null && Number.isFinite(top10Pct) ? `${top10Pct.toFixed(2)}%` : null,
      holderCount: formattedHolders,
      audit: safety?.audit ?? (jupMatch?.audit?.isSus === true ? "warn" : "pass"),
      insiders: formattedInsiders,
      chartData,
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
    const [assetRes, supplyRes, largestRes, rugCheck] = await Promise.all([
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
      this.#fetchRugCheckReport(mint),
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

    let rugged = false;
    let hasDangerRisk = false;
    let rugScoreNormalized: number | null = null;
    let insidersDetected: number | null = null;
    let insidersPct: number | null = null;
    let lpLockedPct: number | null = null;

    if (rugCheck !== undefined) {
      rugged = rugCheck.rugged === true;
      rugScoreNormalized = rugCheck.score_normalised ?? null;
      insidersDetected = rugCheck.graphInsidersDetected ?? null;

      if (rugCheck.mintAuthority !== null && rugCheck.mintAuthority !== undefined && rugCheck.mintAuthority.length > 0) {
        mintAuthorityRevoked = false;
      }

      if (rugCheck.freezeAuthority !== null && rugCheck.freezeAuthority !== undefined && rugCheck.freezeAuthority.length > 0) {
        freezeAuthorityRevoked = false;
      }

      if (rugged) {
        hasDangerRisk = true;
        warnings.push("Token flagged as RUGGED by RugCheck");
      }

      if (Array.isArray(rugCheck.risks)) {
        for (const risk of rugCheck.risks.slice(0, 4)) {
          const level = (risk.level ?? "").toLowerCase();

          if (level === "danger") {
            hasDangerRisk = true;
          }

          if (!warnings.includes(risk.name)) {
            warnings.push(risk.name);
          }
        }
      }

      if (Array.isArray(rugCheck.topHolders) && rugCheck.topHolders.length > 0) {
        let insiderSum = 0;
        let top10FallbackSum = 0;

        for (let idx = 0; idx < rugCheck.topHolders.length; idx += 1) {
          const holder = rugCheck.topHolders[idx];
          const pct = holder?.pct ?? 0;

          if (idx < 10 && Number.isFinite(pct) && pct > 0) {
            top10FallbackSum += pct;
          }

          if (holder?.insider === true && Number.isFinite(pct) && pct > 0) {
            insiderSum += pct;
          }
        }

        if (top10HoldersPct === null && top10FallbackSum > 0) {
          top10HoldersPct = Math.min(100, Number(top10FallbackSum.toFixed(2)));
        }

        insidersPct = Math.min(100, Number(insiderSum.toFixed(2)));
      }

      const firstMarketLp = rugCheck.markets?.[0]?.lp?.lpLockedPct;

      if (firstMarketLp !== null && firstMarketLp !== undefined && Number.isFinite(firstMarketLp)) {
        lpLockedPct = Number(firstMarketLp.toFixed(2));
      }
    }

    const audit: "pass" | "warn" | "fail" =
      rugged || hasDangerRisk || (rugScoreNormalized !== null && rugScoreNormalized >= 60)
        ? "fail"
        : warnings.length > 0 || (rugScoreNormalized !== null && rugScoreNormalized >= 25)
          ? "warn"
          : "pass";

    const securityLevel: "healthy" | "fair" | "low" | "whale" | "rug" =
      audit === "fail"
        ? "rug"
        : top10HoldersPct !== null && top10HoldersPct >= 50
          ? "whale"
          : !mintAuthorityRevoked || !freezeAuthorityRevoked
            ? "low"
            : warnings.length > 0
              ? "fair"
              : "healthy";

    return ok({
      mint,
      audit,
      securityLevel,
      mintAuthorityRevoked,
      freezeAuthorityRevoked,
      top10HoldersPct,
      rugScoreNormalized,
      rugged,
      insidersDetected,
      insidersPct,
      lpLockedPct,
      warnings,
    });
  }

  async fetchDexPools(
    dex: SolanaDexSlug,
    limit: number,
  ): Promise<Result<readonly TokenSummaryContract[], AppError>> {
    const url = new URL(
      `${this.#coingecko.baseUrl}/onchain/networks/solana/dexes/${encodeURIComponent(dex)}/pools`,
    );

    url.searchParams.set("include", "base_token");
    url.searchParams.set("page", "1");

    try {
      const response = await fetch(url.toString(), {
        method: "GET",
        headers: this.#buildCoinGeckoHeaders(),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      if (!response.ok) {
        return err(AppError.upstream(`CoinGecko DEX pools (${dex}) returned HTTP ${response.status}.`));
      }

      const parsed = cgDexPoolsResponseSchema.safeParse(await response.json());

      if (!parsed.success) {
        return err(AppError.upstream(`Unexpected CoinGecko DEX pools schema for ${dex}.`));
      }

      const tokenMetaById = new Map<
        string,
        {
          readonly address: string;
          readonly name: string;
          readonly symbol: string;
          readonly iconUrl: string;
        }
      >();

      for (const inc of parsed.data.included ?? []) {
        tokenMetaById.set(inc.id, {
          address: inc.attributes.address,
          name: inc.attributes.name ?? inc.attributes.symbol ?? "Unknown",
          symbol: inc.attributes.symbol ?? "TOKEN",
          iconUrl:
            inc.attributes.image_url === "missing.png" ? "" : (inc.attributes.image_url ?? ""),
        });
      }

      const seen = new Set<string>();
      const tokens: TokenSummaryContract[] = [];
      const boundedLimit = Math.max(1, Math.min(25, Math.trunc(limit)));

      for (const pool of parsed.data.data) {
        const refId = pool.relationships?.base_token?.data?.id;
        const meta = refId === undefined ? undefined : tokenMetaById.get(refId);

        const fallbackMint = refId?.startsWith("solana_")
          ? refId.slice("solana_".length)
          : undefined;

        const mint = meta?.address ?? fallbackMint;

        if (mint === undefined || mint.length < 32 || seen.has(mint)) {
          continue;
        }

        seen.add(mint);
        tokens.push({
          name: meta?.name ?? pool.attributes.name ?? "Unknown",
          symbol: meta?.symbol ?? "TOKEN",
          address: mint,
          iconUrl: meta?.iconUrl ?? "",
          price: toNullableNumber(pool.attributes.base_token_price_usd),
          priceChange: toNullableNumber(pool.attributes.price_change_percentage?.h24),
          marketCap:
            toNullableNumber(pool.attributes.market_cap_usd) ??
            toNullableNumber(pool.attributes.fdv_usd),
          volume: toNullableNumber(pool.attributes.volume_usd?.h24),
        });

        if (tokens.length >= boundedLimit) {
          break;
        }
      }

      return ok(tokens);
    } catch (error) {
      this.#logger.warn({
        event: "coingecko.dex_pools_error",
        detail: `${dex}: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
      });

      return err(AppError.upstream(`CoinGecko DEX pools (${dex}) timed out or failed.`));
    }
  }

  async #fetchRugCheckReport(
    mint: string,
  ): Promise<z.infer<typeof rugCheckReportSchema> | undefined> {
    try {
      const response = await fetch(
        `${this.#rugCheckBaseUrl}/v1/tokens/${encodeURIComponent(mint)}/report`,
        {
          method: "GET",
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(RUGCHECK_TIMEOUT_MS),
        },
      );

      if (!response.ok) {
        return undefined;
      }

      const parsed = rugCheckReportSchema.safeParse(await response.json());

      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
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

  async fetchTokenDetailView(
    mint: string,
    timeframe: TokenDetailsTimeframe,
  ): Promise<Result<TokenDetailsView, AppError>> {
    const [cgResult, infoMeta, jupMatch, safetyResult, assetMeta] = await Promise.all([
      this.#fetchCoinGeckoToken(mint),
      this.#fetchCoinGeckoTokenInfo(mint),
      this.#fetchJupiterTokenByMint(mint),
      this.checkTokenSafety(mint),
      this.#fetchHeliusAssetMetadata(mint),
    ]);

    if (!cgResult.ok && jupMatch === undefined && assetMeta === undefined) {
      return cgResult;
    }

    const attrs = cgResult.ok ? cgResult.value.data.attributes : undefined;
    const topPoolEntry = cgResult.ok ? cgResult.value.included?.[0] : undefined;
    const topPool = topPoolEntry?.attributes;
    const safety = safetyResult.ok ? safetyResult.value : undefined;

    const topPoolAddress =
      topPool?.address ??
      (topPoolEntry?.id?.startsWith("solana_") ? topPoolEntry.id.slice("solana_".length) : undefined);

    const rawCandles =
      topPoolAddress !== undefined && topPoolAddress.length >= 32
        ? await this.#fetchPoolOhlcv(topPoolAddress, mint, timeframe)
        : [];

    const candles =
      rawCandles.length < 2 &&
      timeframe !== "1H" &&
      topPoolAddress !== undefined &&
      topPoolAddress.length >= 32
        ? await this.#fetchPoolOhlcv(topPoolAddress, mint, "1H")
        : rawCandles;

    const name = attrs?.name ?? jupMatch?.name ?? assetMeta?.name ?? mint.slice(0, 8);
    const symbol = (attrs?.symbol ?? jupMatch?.symbol ?? assetMeta?.symbol ?? "TOKEN").toUpperCase();

    const rawIcon =
      jupMatch?.icon ??
      (attrs?.image_url === "missing.png" ? undefined : attrs?.image_url) ??
      (infoMeta?.imageUrl === "missing.png" ? undefined : infoMeta?.imageUrl) ??
      assetMeta?.imageUrl ??
      "";

    const icon = sanitizeHttpsUrl(rawIcon) ?? "";
    const priceUsd = toNullableNumber(attrs?.price_usd) ?? jupMatch?.usdPrice ?? 0;

    const change24hPercent =
      toNullableNumber(topPool?.price_change_percentage?.h24) ??
      jupMatch?.stats24h?.priceChange ??
      0;

    const firstCandle = candles[0];
    const lastCandle = candles[candles.length - 1];

    const timeframeChangePct =
      timeframe !== "24H" &&
      firstCandle !== undefined &&
      lastCandle !== undefined &&
      firstCandle.open > 0
        ? ((lastCandle.close - firstCandle.open) / firstCandle.open) * 100
        : change24hPercent;

    const changePercent = Number.isFinite(timeframeChangePct) ? timeframeChangePct : change24hPercent;
    const priorPrice = changePercent !== -100 ? priceUsd / (1 + changePercent / 100) : priceUsd;
    const changeAmountUsd = Number.isFinite(priorPrice) ? priceUsd - priorPrice : 0;

    const marketCapUsd =
      toNullableNumber(attrs?.market_cap_usd) ??
      toNullableNumber(attrs?.fdv_usd) ??
      jupMatch?.mcap ??
      jupMatch?.fdv ??
      0;

    const liquidityUsd =
      toNullableNumber(attrs?.total_reserve_in_usd) ??
      toNullableNumber(topPool?.reserve_in_usd) ??
      0;

    const jupVol24h =
      jupMatch?.stats24h !== undefined
        ? (jupMatch.stats24h.buyVolume ?? 0) + (jupMatch.stats24h.sellVolume ?? 0)
        : 0;

    const volume24hUsd = toNullableNumber(attrs?.volume_usd?.h24) ?? jupVol24h;

    let candleVolumeSum = 0;

    for (const candle of candles) {
      if (candle.volume !== undefined && Number.isFinite(candle.volume) && candle.volume > 0) {
        candleVolumeSum += candle.volume;
      }
    }

    let volumeUsd = volume24hUsd;

    if (timeframe === "1H") {
      volumeUsd =
        toNullableNumber(topPool?.volume_usd?.h1) ??
        (candleVolumeSum > 0 ? candleVolumeSum : volume24hUsd);
    } else if (timeframe === "6H") {
      volumeUsd =
        toNullableNumber(topPool?.volume_usd?.h6) ??
        (candleVolumeSum > 0 ? candleVolumeSum : volume24hUsd);
    } else if (timeframe === "12H" || timeframe === "7D" || timeframe === "30D" || timeframe === "ALL") {
      volumeUsd = candleVolumeSum > 0 ? candleVolumeSum : volume24hUsd;
    } else if (volume24hUsd <= 0 && candleVolumeSum > 0) {
      volumeUsd = candleVolumeSum;
    }

    const holders = jupMatch?.holderCount ?? null;
    const top10HoldersPct = safety?.top10HoldersPct ?? jupMatch?.audit?.topHoldersPercentage ?? null;
    const isVerified = jupMatch?.isVerified === true;
    const mintAuthorityRevoked = safety?.mintAuthorityRevoked ?? true;
    const freezeAuthorityRevoked = safety?.freezeAuthorityRevoked ?? true;

    const riskLevel = deriveRiskLevel({
      mintRevoked: mintAuthorityRevoked,
      freezeRevoked: freezeAuthorityRevoked,
      top10Pct: top10HoldersPct,
      liquidityUsd,
      isVerified,
    });

    const socials: TokenSocialLinksRecord = {
      website: sanitizeHttpsUrl(infoMeta?.website ?? assetMeta?.websiteUrl),
      x: buildHandleUrl("https://x.com/", infoMeta?.twitterHandle),
      telegram: buildHandleUrl("https://t.me/", infoMeta?.telegramHandle),
      discord: sanitizeHttpsUrl(infoMeta?.discordUrl),
    };

    const description =
      infoMeta?.description?.trim() ||
      assetMeta?.description?.trim() ||
      `${name} ($${symbol}) is an SPL token on the Solana blockchain.`;

    const prices: number[] = [];

    for (const candle of candles) {
      prices.push(candle.close);
    }

    if (prices.length === 0 && priceUsd > 0) {
      prices.push(priorPrice > 0 ? priorPrice : priceUsd, priceUsd);
    }

    return ok({
      mint,
      name,
      symbol,
      icon,
      priceUsd,
      changePercent,
      changeAmountUsd,
      marketCapUsd,
      liquidityUsd,
      volumeUsd,
      volume24hUsd,
      holders,
      top10HoldersPct,
      riskLevel,
      isVerified,
      mintAuthorityRevoked,
      freezeAuthorityRevoked,
      description,
      quickAiReview: buildQuickAiReview({
        symbol,
        riskLevel,
        liquidityUsd,
        volume24hUsd,
        mintRevoked: mintAuthorityRevoked,
        freezeRevoked: freezeAuthorityRevoked,
        isVerified,
      }),
      socials,
      timeframe,
      candles,
      prices,
    });
  }

  async #fetchCoinGeckoTokenInfo(mint: string): Promise<
    | {
        readonly description?: string | undefined;
        readonly website?: string | undefined;
        readonly twitterHandle?: string | undefined;
        readonly telegramHandle?: string | undefined;
        readonly discordUrl?: string | undefined;
        readonly imageUrl?: string | undefined;
      }
    | undefined
  > {
    const url = new URL(`${this.#coingecko.baseUrl}/onchain/networks/solana/tokens/${encodeURIComponent(mint)}/info`);

    try {
      const response = await fetch(url.toString(), {
        method: "GET",
        headers: this.#buildCoinGeckoHeaders(),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      if (!response.ok) {
        return undefined;
      }

      const parsed = cgOnchainTokenInfoSchema.safeParse(await response.json());

      if (!parsed.success) {
        return undefined;
      }

      const attrs = parsed.data.data.attributes;

      return {
        description: attrs.description ?? undefined,
        website: attrs.websites?.[0],
        twitterHandle: attrs.twitter_handle ?? undefined,
        telegramHandle: attrs.telegram_handle ?? undefined,
        discordUrl: attrs.discord_url ?? undefined,
        imageUrl: attrs.image_url ?? undefined,
      };
    } catch {
      return undefined;
    }
  }

  async #fetchPoolOhlcv(
    poolAddress: string,
    mint: string,
    timeframe: TokenDetailsTimeframe,
  ): Promise<readonly TokenCandlePoint[]> {
    const { bucket, aggregate, limit } = resolveOhlcvParams(timeframe);

    const url = new URL(
      `${this.#coingecko.baseUrl}/onchain/networks/solana/pools/${encodeURIComponent(poolAddress)}/ohlcv/${bucket}`,
    );

    url.searchParams.set("aggregate", String(aggregate));
    url.searchParams.set("limit", String(limit));
    url.searchParams.set("currency", "usd");
    url.searchParams.set("token", mint);

    try {
      const response = await fetch(url.toString(), {
        method: "GET",
        headers: this.#buildCoinGeckoHeaders(),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      if (!response.ok) {
        return [];
      }

      const parsed = cgOhlcvResponseSchema.safeParse(await response.json());

      if (!parsed.success) {
        return [];
      }

      const points: TokenCandlePoint[] = [];

      for (const row of parsed.data.data.attributes.ohlcv_list) {
        points.push({
          timestamp: row[0],
          open: row[1],
          high: row[2],
          low: row[3],
          close: row[4],
          volume: row[5],
        });
      }

      points.sort((left, right) => left.timestamp - right.timestamp);

      return points;
    } catch {
      return [];
    }
  }

  async #fetchJupiterTokenByMint(
    mint: string,
  ): Promise<z.infer<typeof jupiterSearchTokenSchema> | undefined> {
    const url = new URL(`${this.#jupiter.baseUrl}/tokens/v2/search`);

    url.searchParams.set("query", mint);

    try {
      const response = await fetch(url.toString(), {
        method: "GET",
        headers: this.#buildJupiterHeaders(),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      if (!response.ok) {
        return undefined;
      }

      const parsed = z.array(jupiterSearchTokenSchema).safeParse(await response.json());

      if (!parsed.success) {
        return undefined;
      }

      return parsed.data.find((token) => token.id === mint);
    } catch {
      return undefined;
    }
  }
}
