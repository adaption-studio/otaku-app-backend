import { tool } from "ai";
import { z } from "zod";

import type { MarketDiscoveryApplicationService } from "@/application/market/marketUseCases.ts";
import type { PortfolioApplicationService } from "@/application/portfolio/portfolioUseCases.ts";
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

export function createOtakuAiTools(deps: OtakuAiToolDependencies) {
  return {
    agentMemory: tool({
      description:
        "Manage persistent user memory (trading preferences, watchlists, notes). Keyed by logical names.",
      inputSchema: z.object({
        action: z.enum(["save", "load", "clear"]),
        key: z.string().trim().min(1).max(120),
        value: jsonValueSchema.optional(),
      }),
      execute: async ({ action, key, value }) => {
        if (action === "save") {
          if (value === undefined) {
            return { success: false, error: "value is required when action is save." };
          }

          await deps.memoryRepository.setKey(deps.walletId, key, value, deps.clock.nowDate());

          return { success: true, message: `Saved memory key '${key}'.` };
        }

        if (action === "load") {
          const all = await deps.memoryRepository.getAll(deps.walletId);
          const entry = all[key];

          return {
            success: true,
            key,
            exists: entry !== undefined,
            data: entry ?? null,
          };
        }

        if (key === "all") {
          await deps.memoryRepository.clearAll(deps.walletId);

          return { success: true, message: "Cleared all memory." };
        }

        const removed = await deps.memoryRepository.deleteKey(deps.walletId, key);

        return { success: true, removed, key };
      },
    }),

    getMarketData: tool({
      description:
        "Fetch Solana market discovery lists (trending, gainers, volume, stocks, market_cap, new_pairs) powered by CoinGecko Pro and Jupiter.",
      inputSchema: z.object({
        category: z.enum([
          "trending",
          "new_pairs",
          "market_cap",
          "volume",
          "top_picks",
          "gainers",
          "stocks",
        ]),
        limit: z.number().int().min(1).max(25).default(10),
      }),
      execute: async ({ category, limit }) => {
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

          return { error: result.error.message };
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
          category,
          currency: result.value.currency,
          tokens,
        };
      },
    }),

    getTokenDetails: tool({
      description:
        "Deep dive on a single Solana token mint using CoinGecko Pro + Helius DAS + on-chain holder/authority checks.",
      inputSchema: z.object({
        mint: z.string().trim().min(32).max(44),
      }),
      execute: async ({ mint }) => {
        if (!decodeSolanaPublicKey(mint).ok) {
          return { error: "Invalid Solana token mint address." };
        }

        const result = await deps.tokenIntelligence.fetchTokenDetails(mint);

        if (!result.ok) {
          return { error: result.error.message };
        }

        return { token: result.value };
      },
    }),

    searchTokens: tool({
      description: "Search verified Solana tokens by name, ticker symbol, or mint address.",
      inputSchema: z.object({
        query: z.string().trim().min(1).max(120),
        limit: z.number().int().min(1).max(10).default(5),
      }),
      execute: async ({ query, limit }) => {
        const result = await deps.tokenIntelligence.searchTokens(query, limit);

        if (!result.ok) {
          return { error: result.error.message };
        }

        return { tokens: result.value };
      },
    }),

    checkTokenSafety: tool({
      description:
        "On-chain Solana token safety audit via Helius DAS and RPC (mint authority, freeze authority, top-10 holder concentration).",
      inputSchema: z.object({
        mint: z.string().trim().min(32).max(44),
      }),
      execute: async ({ mint }) => {
        if (!decodeSolanaPublicKey(mint).ok) {
          return { error: "Invalid Solana token mint address." };
        }

        const result = await deps.tokenIntelligence.checkTokenSafety(mint);

        if (!result.ok) {
          return { error: result.error.message };
        }

        return { report: result.value };
      },
    }),

    analyzeWallet: tool({
      description:
        "Summarize token balances, total portfolio value, and NFT count for the user's wallet or any Solana address (Helius DAS + CoinGecko Pro).",
      inputSchema: z.object({
        address: z.string().trim().min(32).max(44).optional(),
      }),
      execute: async ({ address }) => {
        const target = address ?? deps.publicKey;

        if (!decodeSolanaPublicKey(target).ok) {
          return { error: "Invalid Solana wallet address." };
        }

        const portfolio = await deps.portfolioService.getUnifiedPortfolio({
          walletId: deps.walletId,
          publicKey: target,
          bypassCache: false,
        });

        if (!portfolio.ok) {
          return { error: portfolio.error.message };
        }

        return {
          wallet: target,
          currency: portfolio.value.currency,
          totalBalance: portfolio.value.totalBalance,
          totalChange24h: portfolio.value.totalChange,
          tokenCount: portfolio.value.items.length,
          collectibleCount: portfolio.value.collectibles.length,
          topHoldings: portfolio.value.items.slice(0, 10),
        };
      },
    }),

    getWalletTransactionHistory: tool({
      description:
        "Fetch recent decoded Solana transactions (swaps, transfers) via Helius Parsed Events for the user's wallet or a specified address.",
      inputSchema: z.object({
        address: z.string().trim().min(32).max(44).optional(),
        limit: z.number().int().min(1).max(25).default(10),
      }),
      execute: async ({ address, limit }) => {
        const target = address ?? deps.publicKey;

        if (!decodeSolanaPublicKey(target).ok) {
          return { error: "Invalid Solana wallet address." };
        }

        const result = await deps.portfolioService.getTransactionHistory({
          publicKey: target,
          limit,
        });

        if (!result.ok) {
          return { error: result.error.message };
        }

        return {
          wallet: target,
          transactions: result.value.items,
          nextCursor: result.value.nextCursor.present ? result.value.nextCursor.value : null,
        };
      },
    }),

    resolveSolanaDomain: tool({
      description: "Resolve a .sol Bonfida SNS domain name to its Solana wallet address.",
      inputSchema: z.object({
        domain: z.string().trim().min(5).max(128),
      }),
      execute: async ({ domain }) => {
        const result = await deps.portfolioService.resolveSolanaDomain(domain);

        if (!result.ok) {
          return { error: result.error.message };
        }

        return { domain, address: result.value };
      },
    }),

    getNftCollection: tool({
      description:
        "Get Solana NFT collection floor price, 24h volume, market cap, and links from CoinGecko Pro.",
      inputSchema: z.object({
        collectionId: z.string().trim().min(2).max(100),
      }),
      execute: async ({ collectionId }) => {
        const result = await deps.portfolioService.getNftCollectionStats(collectionId);

        if (!result.ok) {
          return { error: result.error.message };
        }

        return { collection: result.value };
      },
    }),
  };
}
