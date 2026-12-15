import { tool } from "ai";
import { z } from "zod";

import type { MarketDiscoveryApplicationService } from "@/application/market/marketUseCases.ts";
import type { PerpsApplicationService } from "@/application/perps/perpsUseCases.ts";
import type { PortfolioApplicationService } from "@/application/portfolio/portfolioUseCases.ts";
import type { PredictionMarketApplicationService } from "@/application/prediction/predictionUseCases.ts";
import type { SwapApplicationService } from "@/application/swap/swapUseCases.ts";
import type { AiMemoryRepository, TokenIntelligenceGateway } from "@/domain/ai/ports.ts";
import type { MarketDiscoverTab } from "@/domain/market/ports.ts";
import type { Clock } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { decodeSolanaPublicKey } from "@/security/base58.ts";
import { jsonValueSchema } from "@/shared/json.ts";

export interface OtakuAiToolDependencies {
  readonly walletId: string;
  readonly publicKey: string;
  readonly memoryRepository: AiMemoryRepository;
  readonly portfolioService: PortfolioApplicationService;
  readonly marketService: MarketDiscoveryApplicationService;
  readonly tokenIntelligence: TokenIntelligenceGateway;
  readonly swapService?: SwapApplicationService | undefined;
  readonly predictionService?: PredictionMarketApplicationService | undefined;
  readonly perpsService?: PerpsApplicationService | undefined;
  readonly clock: Clock;
  readonly logger: Logger;
}

function mapCategoryToMarketTab(
  category: "trending" | "new_pairs" | "market_cap" | "volume" | "top_picks" | "gainers" | "stocks",
): MarketDiscoverTab {
  switch (category) {
    case "new_pairs":
      return "new";
    case "market_cap":
      return "market_cap";
    case "volume":
      return "volume";
    case "gainers":
      return "gainers";
    case "stocks":
      return "stocks";
    case "top_picks":
    case "trending":
      return "trending";
  }
}

function formatToolError(error: Error | string): string {
  return error instanceof Error ? error.message : error;
}

export function createOtakuToolExecutors(deps: OtakuAiToolDependencies) {
  return {
    agentMemory: async ({
      action,
      key,
      valueJson,
    }: {
      readonly action: "save" | "load" | "clear";
      readonly key: string;
      readonly valueJson: string | null;
    }) => {
      try {
        const cleanKey = key.trim();

        if (action === "save") {
          if (valueJson === null || valueJson.trim().length === 0) {
            return { ok: false, error: "valueJson is required when action is 'save'." };
          }

          let parsedValue = jsonValueSchema.safeParse(valueJson);

          try {
            parsedValue = jsonValueSchema.safeParse(JSON.parse(valueJson));
          } catch {
            parsedValue = jsonValueSchema.safeParse(valueJson);
          }

          if (!parsedValue.success) {
            return { ok: false, error: "valueJson must be valid JSON or a plain string." };
          }

          await deps.memoryRepository.setKey(
            deps.walletId,
            cleanKey,
            parsedValue.data,
            deps.clock.nowDate(),
          );

          return { ok: true, message: `Saved memory key '${cleanKey}'.` };
        }

        if (action === "load") {
          const all = await deps.memoryRepository.getAll(deps.walletId);
          const entry = all[cleanKey];

          return {
            ok: true,
            key: cleanKey,
            exists: entry !== undefined,
            data: entry ?? null,
          };
        }

        if (cleanKey === "all") {
          await deps.memoryRepository.clearAll(deps.walletId);

          return { ok: true, message: "Cleared all user memory." };
        }

        const removed = await deps.memoryRepository.deleteKey(deps.walletId, cleanKey);

        return { ok: true, removed, key: cleanKey };
      } catch (error) {
        deps.logger.error({
          event: "ai.tool.agent_memory_error",
          detail: formatToolError(error instanceof Error ? error : String(error)),
        });

        return { ok: false, error: "Memory operation failed." };
      }
    },

    getMarketData: async ({
      category,
      limit,
    }: {
      readonly category:
        | "trending"
        | "new_pairs"
        | "market_cap"
        | "volume"
        | "top_picks"
        | "gainers"
        | "stocks";
      readonly limit: number;
    }) => {
      try {
        const tab = mapCategoryToMarketTab(category);

        const result = await deps.marketService.listTokens({
          tab,
          limit,
          walletId: deps.walletId,
        });

        if (!result.ok) {
          deps.logger.warn({
            event: "ai.tool.get_market_data_failed",
            detail: `category=${category} reason=${result.error.message}`,
          });

          return { ok: false, error: result.error.message };
        }

        const tokens = result.value.items.map((item) => ({
          name: item.name,
          symbol: item.symbol,
          address: item.mint,
          iconUrl: item.icon,
          price: item.price,
          priceChange: item.priceChange,
          marketCap: item.marketCap,
          volume: item.volume,
        }));

        return {
          ok: true,
          category,
          currency: result.value.currency,
          tokens,
        };
      } catch (error) {
        return { ok: false, error: formatToolError(error instanceof Error ? error : String(error)) };
      }
    },

    getTokenDetails: async ({ mint }: { readonly mint: string }) => {
      const cleanMint = mint.trim();

      if (!decodeSolanaPublicKey(cleanMint).ok) {
        return {
          ok: false,
          error: "Invalid Solana token mint address. Call searchTokens first to get a valid mint.",
        };
      }

      const result = await deps.tokenIntelligence.fetchTokenDetails(cleanMint);

      if (!result.ok) {
        return { ok: false, error: result.error.message };
      }

      return { ok: true, token: result.value };
    },

    searchTokens: async ({ query, limit }: { readonly query: string; readonly limit: number }) => {
      const result = await deps.tokenIntelligence.searchTokens(query.trim(), limit);

      if (!result.ok) {
        return { ok: false, error: result.error.message };
      }

      return { ok: true, tokens: result.value };
    },

    checkTokenSafety: async ({ mint }: { readonly mint: string }) => {
      const cleanMint = mint.trim();

      if (!decodeSolanaPublicKey(cleanMint).ok) {
        return { ok: false, error: "Invalid Solana token mint address." };
      }

      const result = await deps.tokenIntelligence.checkTokenSafety(cleanMint);

      if (!result.ok) {
        return { ok: false, error: result.error.message };
      }

      return { ok: true, report: result.value };
    },

    analyzeWallet: async ({ address }: { readonly address: string | null }) => {
      const target = address !== null ? address.trim() : deps.publicKey;

      if (!decodeSolanaPublicKey(target).ok) {
        return { ok: false, error: "Invalid Solana wallet address." };
      }

      const portfolio = await deps.portfolioService.getUnifiedPortfolio({
        walletId: deps.walletId,
        publicKey: target,
        bypassCache: false,
      });

      if (!portfolio.ok) {
        return { ok: false, error: portfolio.error.message };
      }

      return {
        ok: true,
        wallet: target,
        currency: portfolio.value.currency,
        totalBalance: portfolio.value.totalBalance,
        totalChange24h: portfolio.value.totalChange,
        tokenCount: portfolio.value.items.length,
        collectibleCount: portfolio.value.collectibles.length,
        topHoldings: portfolio.value.items.slice(0, 10),
      };
    },

    getWalletTransactionHistory: async ({
      address,
      limit,
    }: {
      readonly address: string | null;
      readonly limit: number;
    }) => {
      const target = address !== null ? address.trim() : deps.publicKey;

      if (!decodeSolanaPublicKey(target).ok) {
        return { ok: false, error: "Invalid Solana wallet address." };
      }

      const result = await deps.portfolioService.getTransactionHistory({
        publicKey: target,
        limit,
      });

      if (!result.ok) {
        return { ok: false, error: result.error.message };
      }

      return {
        ok: true,
        wallet: target,
        transactions: result.value.items,
        nextCursor: result.value.nextCursor.present ? result.value.nextCursor.value : null,
      };
    },

    resolveSolanaDomain: async ({ domain }: { readonly domain: string }) => {
      const result = await deps.portfolioService.resolveSolanaDomain(domain.trim());

      if (!result.ok) {
        return { ok: false, error: result.error.message };
      }

      return { ok: true, domain: domain.trim(), address: result.value };
    },

    getNftCollection: async ({ collectionId }: { readonly collectionId: string }) => {
      const result = await deps.portfolioService.getNftCollectionStats(collectionId.trim());

      if (!result.ok) {
        return { ok: false, error: result.error.message };
      }

      return { ok: true, collection: result.value };
    },

    quoteSwap: async ({
      inputMint,
      outputMint,
      amountBaseUnits,
      slippageBps,
    }: {
      readonly inputMint: string;
      readonly outputMint: string;
      readonly amountBaseUnits: string;
      readonly slippageBps: number;
    }) => {
      if (deps.swapService === undefined) {
        return { ok: false, error: "Swap quoting is currently unavailable." };
      }

      const result = await deps.swapService.getQuote({
        inputMint: inputMint.trim(),
        outputMint: outputMint.trim(),
        amountBaseUnits: amountBaseUnits.trim(),
        slippageBps,
      });

      if (!result.ok) {
        return { ok: false, error: result.error.message };
      }

      return { ok: true, quote: result.value };
    },

    searchPredictionMarkets: async ({
      query,
      category,
      limit,
    }: {
      readonly query: string | null;
      readonly category: string | null;
      readonly limit: number;
    }) => {
      if (deps.predictionService === undefined) {
        return { ok: false, error: "Prediction markets are currently unavailable." };
      }

      const result = await deps.predictionService.listMarkets({
        query: query?.trim() || undefined,
        category: category?.trim() || undefined,
        includeMarkets: true,
        limit,
      });

      if (!result.ok) {
        return { ok: false, error: result.error.message };
      }

      return { ok: true, markets: result.value };
    },

    getPerpMarkets: async ({ symbol }: { readonly symbol: string | null }) => {
      if (deps.perpsService === undefined) {
        return { ok: false, error: "Perpetual markets are currently unavailable." };
      }

      const cleanSymbol = symbol?.trim().toUpperCase();

      if (cleanSymbol !== undefined && cleanSymbol.length > 0) {
        const bookResult = await deps.perpsService.getOrderbook(cleanSymbol);
        const overviewResult = await deps.perpsService.listMarketsOverview();

        return {
          ok: overviewResult.ok,
          symbol: cleanSymbol,
          overview: overviewResult.ok ? overviewResult.value : null,
          orderbook: bookResult.ok ? bookResult.value : null,
          error: overviewResult.ok ? null : overviewResult.error.message,
        };
      }

      const overviewResult = await deps.perpsService.listMarketsOverview();

      if (!overviewResult.ok) {
        return { ok: false, error: overviewResult.error.message };
      }

      return { ok: true, overview: overviewResult.value };
    },
  };
}

export function createOtakuAiTools(deps: OtakuAiToolDependencies) {
  const executors = createOtakuToolExecutors(deps);

  return {
    agentMemory: tool({
      description:
        "Save, load, or clear persistent per-user memory (trading style, watchlists, preferences). Pass valueJson as a JSON-encoded string when saving, or null otherwise.",
      strict: true,
      inputSchema: z.object({
        action: z.enum(["save", "load", "clear"]).describe("Memory operation to perform."),
        key: z.string().min(1).max(120).describe("Logical memory key, or 'all' when clearing everything."),
        valueJson: z
          .string()
          .nullable()
          .describe("JSON-encoded value to save when action is 'save'; null for load/clear."),
      }),
      execute: executors.agentMemory,
    }),

    getMarketData: tool({
      description:
        "Fetch live Solana market discovery lists (trending, gainers, volume, stocks, market_cap, new_pairs) powered by CoinGecko Pro and Jupiter. Use when the user asks what is trending, top gainers, or new tokens.",
      strict: true,
      inputSchema: z.object({
        category: z
          .enum(["trending", "new_pairs", "market_cap", "volume", "top_picks", "gainers", "stocks"])
          .describe("Discovery category to fetch."),
        limit: z.number().int().min(1).max(25).describe("Number of tokens to return (e.g. 5 or 10)."),
      }),
      execute: executors.getMarketData,
    }),

    getTokenDetails: tool({
      description:
        "Deep dive on a single Solana token mint address using CoinGecko Pro + Helius DAS + on-chain holder/authority audit. Always call searchTokens first if you only have a symbol like 'BONK' or 'JUP'.",
      strict: true,
      inputSchema: z.object({
        mint: z.string().min(32).max(44).describe("Base58 Solana token mint address."),
      }),
      execute: executors.getTokenDetails,
    }),

    searchTokens: tool({
      description:
        "Search verified Solana tokens by name, ticker symbol (e.g. 'SOL', 'BONK', 'JUP'), or mint address. Filters out flagged scam tokens.",
      strict: true,
      inputSchema: z.object({
        query: z.string().min(1).max(120).describe("Token symbol, name, or mint address to search."),
        limit: z.number().int().min(1).max(10).describe("Maximum number of results (e.g. 5)."),
      }),
      execute: executors.searchTokens,
    }),

    checkTokenSafety: tool({
      description:
        "Run an on-chain Solana token safety audit via Helius DAS and RPC (checks mint authority, freeze authority, and top-10 holder concentration).",
      strict: true,
      inputSchema: z.object({
        mint: z.string().min(32).max(44).describe("Base58 Solana token mint address."),
      }),
      execute: executors.checkTokenSafety,
    }),

    analyzeWallet: tool({
      description:
        "Summarize token balances, total portfolio value, and NFT count for the authenticated user's wallet (pass address=null) or any specific Solana wallet address.",
      strict: true,
      inputSchema: z.object({
        address: z
          .string()
          .min(32)
          .max(44)
          .nullable()
          .describe("Base58 Solana wallet address, or null to inspect the authenticated user's own wallet."),
      }),
      execute: executors.analyzeWallet,
    }),

    getWalletTransactionHistory: tool({
      description:
        "Fetch recent decoded Solana transactions (swaps, transfers) via Helius Parsed Events. Pass address=null for the authenticated user's own wallet.",
      strict: true,
      inputSchema: z.object({
        address: z
          .string()
          .min(32)
          .max(44)
          .nullable()
          .describe("Base58 Solana wallet address, or null for the authenticated user's wallet."),
        limit: z.number().int().min(1).max(25).describe("Number of recent transactions (e.g. 10)."),
      }),
      execute: executors.getWalletTransactionHistory,
    }),

    resolveSolanaDomain: tool({
      description: "Resolve a .sol Bonfida SNS domain name (e.g. 'toly.sol') to its Solana wallet address.",
      strict: true,
      inputSchema: z.object({
        domain: z.string().min(5).max(128).describe("The .sol domain name to resolve."),
      }),
      execute: executors.resolveSolanaDomain,
    }),

    getNftCollection: tool({
      description:
        "Get Solana NFT collection floor price, 24h volume, market cap, and links from CoinGecko Pro.",
      strict: true,
      inputSchema: z.object({
        collectionId: z
          .string()
          .min(2)
          .max(100)
          .describe("CoinGecko NFT collection slug id (e.g. 'mad-lads')."),
      }),
      execute: executors.getNftCollection,
    }),

    quoteSwap: tool({
      description:
        "Fetch a non-custodial live Jupiter Swap v2 quote between two Solana token mint addresses. Amount must be integer base units (e.g. '1000000000' for 1 SOL with 9 decimals, '1000000' for 1 USDC with 6 decimals). Always searchTokens first if you only have ticker symbols.",
      strict: true,
      inputSchema: z.object({
        inputMint: z.string().min(32).max(44).describe("Input Solana mint address."),
        outputMint: z.string().min(32).max(44).describe("Output Solana mint address."),
        amountBaseUnits: z
          .string()
          .regex(/^[1-9]\d{0,29}$/u)
          .describe("Positive integer input amount in smallest token base units."),
        slippageBps: z
          .number()
          .int()
          .min(1)
          .max(5000)
          .describe("Slippage tolerance in basis points (e.g. 50 for 0.5%)."),
      }),
      execute: executors.quoteSwap,
    }),

    searchPredictionMarkets: tool({
      description:
        "Fetch live Solana prediction markets and event odds (Jupiter Prediction + Polymarket fallback) by keyword or category (crypto, politics, sports, economics).",
      strict: true,
      inputSchema: z.object({
        query: z.string().max(120).nullable().describe("Search query string, or null for top trending events."),
        category: z
          .string()
          .max(40)
          .nullable()
          .describe("Category filter (e.g. 'crypto', 'politics', 'sports'), or null for all."),
        limit: z.number().int().min(1).max(10).describe("Maximum number of events to return (e.g. 5)."),
      }),
      execute: executors.searchPredictionMarkets,
    }),

    getPerpMarkets: tool({
      description:
        "Fetch live Phoenix Trade perpetual futures markets overview, mark prices, funding rates, open interest, and optional market orderbook (e.g. 'SOL-PERP', 'BTC-PERP').",
      strict: true,
      inputSchema: z.object({
        symbol: z
          .string()
          .max(24)
          .nullable()
          .describe("Specific perp market symbol like 'SOL-PERP', or null for all perp markets."),
      }),
      execute: executors.getPerpMarkets,
    }),
  };
}
