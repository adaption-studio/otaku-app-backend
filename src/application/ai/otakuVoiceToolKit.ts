import { z } from "zod";

import {
  createOtakuToolExecutors,
  type OtakuAiToolDependencies,
} from "@/application/ai/createOtakuAiTools.ts";
import type { AssistantTxProposal } from "@/domain/ai/schemas.ts";
import type { ZoomToolDefinition } from "@/infrastructure/ai/zoomVoiceProtocol.ts";
import { jsonObjectSchema, jsonValueSchema, type JsonObject, type JsonValue } from "@/shared/json.ts";

export interface VoiceToolExecutionResult {
  readonly ok: boolean;
  readonly toolName: string;
  readonly outputJson: string;
  readonly structured: JsonValue;
  readonly txProposal?: AssistantTxProposal | undefined;
  readonly txProposals?: readonly AssistantTxProposal[] | undefined;
}

export interface OtakuVoiceToolKit {
  readonly definitions: readonly ZoomToolDefinition[];
  execute(toolName: string, rawArgumentsJson: string): Promise<VoiceToolExecutionResult>;
}

const agentMemoryArgsSchema = z.object({
  action: z.enum(["save", "load", "clear"]),
  key: z.string().min(1).max(120),
  valueJson: z.string().nullable().default(null),
});

const getMarketDataArgsSchema = z.object({
  category: z.enum([
    "trending",
    "new_pairs",
    "market_cap",
    "volume",
    "top_picks",
    "gainers",
    "stocks",
  ]),
  limit: z.coerce.number().int().min(1).max(25).default(6),
  minPriceUsd: z.coerce.number().min(0).nullable().default(null),
  maxPriceUsd: z.coerce.number().min(0).nullable().default(null),
  minMarketCapUsd: z.coerce.number().min(0).nullable().default(null),
  maxMarketCapUsd: z.coerce.number().min(0).nullable().default(null),
  minVolume24hUsd: z.coerce.number().min(0).nullable().default(null),
  minChange24hPct: z.coerce.number().nullable().default(null),
  maxChange24hPct: z.coerce.number().nullable().default(null),
  sortBy: z
    .enum([
      "default",
      "price_desc",
      "price_asc",
      "change_24h_desc",
      "change_24h_asc",
      "market_cap_desc",
      "volume_24h_desc",
    ])
    .default("default"),
});

const getTokenDetailsArgsSchema = z.object({
  mint: z.string().min(32).max(44),
});

const searchTokensArgsSchema = z.object({
  query: z.string().min(1).max(120),
  limit: z.coerce.number().int().min(1).max(15).default(5),
  minMarketCapUsd: z.coerce.number().min(0).nullable().default(null),
  maxMarketCapUsd: z.coerce.number().min(0).nullable().default(null),
  minVolume24hUsd: z.coerce.number().min(0).nullable().default(null),
  minChange24hPct: z.coerce.number().nullable().default(null),
  sortBy: z
    .enum([
      "relevance",
      "price_desc",
      "price_asc",
      "change_24h_desc",
      "market_cap_desc",
      "volume_24h_desc",
    ])
    .default("relevance"),
});

const checkTokenSafetyArgsSchema = z.object({
  mint: z.string().min(32).max(44),
});

const analyzeWalletArgsSchema = z.object({
  address: z.string().min(32).max(44).nullable().default(null),
});

const getWalletHistoryArgsSchema = z.object({
  address: z.string().min(32).max(44).nullable().default(null),
  limit: z.coerce.number().int().min(1).max(25).default(10),
});

const resolveSolanaDomainArgsSchema = z.object({
  domain: z.string().min(5).max(128),
});

const getNftCollectionArgsSchema = z.object({
  collectionId: z.string().min(2).max(100),
});

const quoteSwapArgsSchema = z.object({
  inputMint: z.string().min(32).max(44),
  outputMint: z.string().min(32).max(44),
  amountBaseUnits: z.string().regex(/^[1-9]\d{0,29}$/u),
  slippageBps: z.coerce.number().int().min(1).max(5000).default(50),
});

const searchPredictionMarketsArgsSchema = z.object({
  query: z.string().max(120).nullable().default(null),
  category: z.string().max(40).nullable().default(null),
  limit: z.coerce.number().int().min(1).max(10).default(5),
});

const getPerpMarketsArgsSchema = z.object({
  symbol: z.string().max(24).nullable().default(null),
});

const prepareSwapArgsSchema = z.object({
  inputMint: z.string().min(32).max(44),
  outputMint: z.string().min(32).max(44),
  amount: z.string().min(1).max(40),
  slippageBps: z.coerce.number().int().min(1).max(5000).default(50),
});

const prepareTransferArgsSchema = z.object({
  recipient: z.string().min(5).max(128),
  mint: z.string().min(32).max(44).nullable().default(null),
  amount: z.string().min(1).max(40),
});

const preparePredictionOrderArgsSchema = z.object({
  marketId: z.string().min(1).max(128),
  side: z.enum(["yes", "no"]),
  amountUsdc: z.string().min(1).max(24),
});

const preparePerpOrderArgsSchema = z.object({
  symbol: z.string().min(2).max(24),
  side: z.enum(["bid", "ask", "buy", "sell"]),
  size: z.string().min(1).max(24),
  leverage: z.coerce.number().min(1).max(50).nullable().default(null),
  reduceOnly: z.boolean().default(false),
  maxSlippageBps: z.coerce.number().int().min(1).max(5000).nullable().default(null),
});

const prepareTokenLaunchArgsSchema = z.object({
  name: z.string().min(1).max(48),
  ticker: z.string().min(1).max(12),
  description: z.string().min(1).max(280),
  preset: z.enum(["meme", "indie", "custom"]).default("meme"),
  quoteToken: z.enum(["USDC", "SOL"]).default("USDC"),
  initialMarketCapUsd: z.coerce.number().min(1000).max(1_000_000).nullable().default(null),
  migrationMarketCapUsd: z.coerce.number().min(5000).max(10_000_000).nullable().default(null),
  antiSniping: z.boolean().nullable().default(null),
  feeBps: z
    .coerce
    .number()
    .refine((val): val is 100 | 200 => val === 100 || val === 200, "feeBps must be 100 or 200")
    .default(100),
  websiteUrl: z.string().nullable().default(null),
  twitterUrl: z.string().nullable().default(null),
  telegramUrl: z.string().nullable().default(null),
});

const getTransactionDetailsArgsSchema = z.object({
  signature: z.string().min(64).max(96),
});

const searchConversationHistoryArgsSchema = z.object({
  action: z.enum(["search", "get_recent", "get_thread"]),
  query: z.string().max(120).nullable().default(null),
  chatId: z.string().max(64).nullable().default(null),
  limit: z.coerce.number().int().min(1).max(20).default(5),
});

const getTokenPnlArgsSchema = z.object({
  address: z.string().min(32).max(44).nullable().default(null),
  mint: z.string().min(32).max(44).nullable().default(null),
});

const searchTokensByDexArgsSchema = z.object({
  dex: z.enum(["raydium", "orca", "meteora", "pump-fun", "pumpswap", "launchlab"]),
  limit: z.coerce.number().int().min(1).max(20).default(6),
  minVolume24hUsd: z.coerce.number().min(0).nullable().default(null),
  sortBy: z.enum(["default", "volume_24h_desc", "change_24h_desc"]).default("volume_24h_desc"),
});

const getLatestCryptoNewsArgsSchema = z.object({
  category: z.enum(["all", "crypto", "business", "world"]).default("all"),
  query: z.string().max(80).nullable().default(null),
  limit: z.coerce.number().int().min(1).max(8).default(5),
});

const getSolanaKolPostsArgsSchema = z.object({
  tier: z.enum(["all", "tier1", "tier2", "tier3"]).default("all"),
  handle: z.string().max(40).nullable().default(null),
  limit: z.coerce.number().int().min(1).max(8).default(5),
});

const searchTwitterArgsSchema = z.object({
  query: z.string().min(1).max(160),
  sortType: z.enum(["Top", "Latest"]).default("Top"),
  limit: z.coerce.number().int().min(1).max(10).default(5),
});

const previewTokenLaunchArgsSchema = z.object({
  name: z.string().min(1).max(48),
  ticker: z.string().min(1).max(12),
  description: z.string().min(1).max(280),
  platform: z.enum(["jupiter_studio", "pump", "bags", "bonk"]).default("jupiter_studio"),
  imageUrl: z.string().nullable().default(null),
  initialBuySol: z.coerce.number().min(0).max(1000).nullable().default(null),
  websiteUrl: z.string().nullable().default(null),
  twitterUrl: z.string().nullable().default(null),
  telegramUrl: z.string().nullable().default(null),
});

const previewLimitOrderArgsSchema = z.object({
  orderType: z.enum(["single", "oco", "otoco"]).default("single"),
  inputToken: z.string().min(1).max(64),
  outputToken: z.string().min(1).max(64),
  amount: z.string().min(1).max(40),
  triggerPriceUsd: z.coerce.number().positive().nullable().default(null),
  tpPriceUsd: z.coerce.number().positive().nullable().default(null),
  slPriceUsd: z.coerce.number().positive().nullable().default(null),
  expiresInDays: z.coerce.number().int().min(1).max(30).default(7),
});

const previewDcaScheduleArgsSchema = z.object({
  inputToken: z.string().min(1).max(64),
  outputToken: z.string().min(1).max(64),
  totalAmount: z.string().min(1).max(40),
  orderCount: z.coerce.number().int().min(2).max(365),
  intervalSeconds: z.coerce.number().int().min(60).max(31_536_000),
});

const scanWalletTokenAccountsArgsSchema = z.object({
  mode: z.enum(["all", "empty", "burnable"]).default("all"),
});

const prepareTokenCleanupArgsSchema = z.object({
  mode: z.enum(["close_empty", "burn_and_close"]),
  tokenAccounts: z.array(z.string().min(32).max(44)).min(1).max(48),
});

const emptyArgsSchema = z.object({});

const preparePredictionPositionActionArgsSchema = z.object({
  positionPubkey: z.string().min(32).max(44),
  marketTitle: z.string().max(120).nullable().default(null),
});

const prepareClosePerpPositionArgsSchema = z.object({
  symbol: z.string().min(2).max(24),
  size: z.string().max(24).nullable().default(null),
  closePct: z.coerce.number().min(1).max(100).nullable().default(null),
  maxSlippageBps: z.coerce.number().int().min(1).max(2_500).nullable().default(null),
});

const getStudioCreatorFeesArgsSchema = z.object({
  mint: z.string().min(32).max(44).nullable().default(null),
  poolAddress: z.string().min(32).max(44).nullable().default(null),
  quoteSymbol: z.enum(["USDC", "SOL"]).nullable().default(null),
});

const prepareClaimStudioFeesArgsSchema = z.object({
  mint: z.string().min(32).max(44).nullable().default(null),
  poolAddress: z.string().min(32).max(44).nullable().default(null),
  maxQuoteAmount: z.coerce.number().int().positive().nullable().default(null),
  quoteSymbol: z.enum(["USDC", "SOL"]).nullable().default(null),
});

const prepareCreateLimitOrderArgsSchema = z.object({
  orderKind: z.enum(["single", "oco", "otoco"]).default("single"),
  inputToken: z.string().min(1).max(64),
  outputToken: z.string().min(1).max(64),
  amount: z.string().min(1).max(40),
  triggerPriceUsd: z.coerce.number().positive().nullable().default(null),
  tpPriceUsd: z.coerce.number().positive().nullable().default(null),
  slPriceUsd: z.coerce.number().positive().nullable().default(null),
  triggerCondition: z.enum(["above", "below"]).nullable().default(null),
  trailingBps: z.coerce.number().int().min(50).max(9_000).nullable().default(null),
  slippageBps: z.coerce.number().int().min(1).max(2_500).nullable().default(null),
  expiresInDays: z.coerce.number().int().min(1).max(365).default(7),
});

const triggerListOrdersArgsSchema = z.object({
  state: z.enum(["active", "past"]).nullable().default("active"),
  mint: z.string().min(32).max(44).nullable().default(null),
  limit: z.coerce.number().int().min(1).max(50).nullable().default(20),
});

const prepareCancelTriggerOrderArgsSchema = z.object({
  orderId: z.string().min(6).max(96),
  marketLabel: z.string().max(120).nullable().default(null),
  pairLabel: z.string().max(120).nullable().default(null),
});

const prepareCreateDcaOrderArgsSchema = z.object({
  inputToken: z.string().min(1).max(64),
  outputToken: z.string().min(1).max(64),
  totalAmount: z.string().min(1).max(40),
  orderCount: z.coerce.number().int().min(2).max(365),
  intervalSeconds: z.coerce.number().int().min(60).max(31_536_000),
  dcaMode: z.enum(["time_based", "price_conditional"]).default("time_based"),
  minPriceUsd: z.coerce.number().positive().nullable().default(null),
  maxPriceUsd: z.coerce.number().positive().nullable().default(null),
});

const getSolanaYieldsArgsSchema = z.object({
  type: z
    .enum(["staking", "restaking", "lending", "vault", "liquid-staking"])
    .nullable()
    .default(null),
  token: z.string().max(44).nullable().default(null),
  limit: z.coerce.number().int().min(1).max(12).nullable().default(8),
});

const getYieldValidatorsArgsSchema = z.object({
  yieldId: z.string().min(3).max(96),
  limit: z.coerce.number().int().min(1).max(25).nullable().default(8),
});

const getMyYieldPositionsArgsSchema = z.object({
  yieldId: z.string().min(3).max(96).nullable().default(null),
});

const prepareEnterYieldArgsSchema = z.object({
  yieldId: z.string().min(3).max(96),
  amount: z.string().min(1).max(40),
  validatorAddress: z.string().min(32).max(44).nullable().default(null),
});

const prepareExitYieldArgsSchema = z.object({
  yieldId: z.string().min(3).max(96),
  amount: z.string().min(1).max(40).nullable().default(null),
  validatorAddress: z.string().min(32).max(44).nullable().default(null),
  useInstantExecution: z.boolean().nullable().default(null),
});

const prepareManageYieldArgsSchema = z.object({
  yieldId: z.string().min(3).max(96),
  action: z.string().min(1).max(64),
  passthrough: z.string().min(1).max(4096),
  amount: z.string().min(1).max(40).nullable().default(null),
});

const VOICE_TOOL_DEFINITIONS: readonly ZoomToolDefinition[] = [
  {
    type: "function",
    name: "agentMemory",
    description:
      "Save, load, or clear persistent per-user memory (trading style, watchlists, preferences).",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["save", "load", "clear"] },
        key: { type: "string" },
        valueJson: { type: ["string", "null"] },
      },
      required: ["action", "key"],
    },
  },
  {
    type: "function",
    name: "getMarketData",
    description:
      "Fetch and filter live Solana market discovery lists (trending, gainers, volume, stocks, market_cap, new_pairs) with optional price, market cap, 24h volume, 24h % change filters and sorting.",
    parameters: {
      type: "object",
      properties: {
        category: {
          type: "string",
          enum: ["trending", "new_pairs", "market_cap", "volume", "top_picks", "gainers", "stocks"],
        },
        limit: { type: "integer", minimum: 1, maximum: 25 },
        minPriceUsd: { type: ["number", "null"] },
        maxPriceUsd: { type: ["number", "null"] },
        minMarketCapUsd: { type: ["number", "null"] },
        maxMarketCapUsd: { type: ["number", "null"] },
        minVolume24hUsd: { type: ["number", "null"] },
        minChange24hPct: { type: ["number", "null"] },
        maxChange24hPct: { type: ["number", "null"] },
        sortBy: {
          type: "string",
          enum: [
            "default",
            "price_desc",
            "price_asc",
            "change_24h_desc",
            "change_24h_asc",
            "market_cap_desc",
            "volume_24h_desc",
          ],
        },
      },
      required: ["category"],
    },
  },
  {
    type: "function",
    name: "searchTokens",
    description:
      "Search verified Solana tokens by name, ticker symbol (SOL, BONK, JUP), or mint address, with optional market cap, volume, 24h change filters and sorting.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 15 },
        minMarketCapUsd: { type: ["number", "null"] },
        maxMarketCapUsd: { type: ["number", "null"] },
        minVolume24hUsd: { type: ["number", "null"] },
        minChange24hPct: { type: ["number", "null"] },
        sortBy: {
          type: "string",
          enum: [
            "relevance",
            "price_desc",
            "price_asc",
            "change_24h_desc",
            "market_cap_desc",
            "volume_24h_desc",
          ],
        },
      },
      required: ["query"],
    },
  },
  {
    type: "function",
    name: "getTokenDetails",
    description:
      "Deep dive on a single Solana token mint address using CoinGecko Pro, Helius DAS, and on-chain safety checks. Call searchTokens first if you only have a ticker.",
    parameters: {
      type: "object",
      properties: {
        mint: { type: "string" },
      },
      required: ["mint"],
    },
  },
  {
    type: "function",
    name: "checkTokenSafety",
    description:
      "Run an on-chain Solana token safety audit via Helius DAS and RPC (mint authority, freeze authority, top-10 holder concentration).",
    parameters: {
      type: "object",
      properties: {
        mint: { type: "string" },
      },
      required: ["mint"],
    },
  },
  {
    type: "function",
    name: "analyzeWallet",
    description:
      "Summarize token balances, total portfolio value, and NFT count for the authenticated user's wallet (address=null) or any Solana wallet address.",
    parameters: {
      type: "object",
      properties: {
        address: { type: ["string", "null"] },
      },
    },
  },
  {
    type: "function",
    name: "getWalletTransactionHistory",
    description:
      "Fetch recent decoded Solana transactions (swaps, transfers) via Helius Parsed Events. Pass address=null for the authenticated user's wallet.",
    parameters: {
      type: "object",
      properties: {
        address: { type: ["string", "null"] },
        limit: { type: "integer", minimum: 1, maximum: 25 },
      },
    },
  },
  {
    type: "function",
    name: "resolveSolanaDomain",
    description: "Resolve a .sol Bonfida SNS domain name (e.g. 'toly.sol') to its Solana address.",
    parameters: {
      type: "object",
      properties: {
        domain: { type: "string" },
      },
      required: ["domain"],
    },
  },
  {
    type: "function",
    name: "getNftCollection",
    description:
      "Get Solana NFT collection floor price, 24h volume, market cap, and links from CoinGecko Pro.",
    parameters: {
      type: "object",
      properties: {
        collectionId: { type: "string" },
      },
      required: ["collectionId"],
    },
  },
  {
    type: "function",
    name: "quoteSwap",
    description:
      "Fetch a live non-custodial Jupiter Swap v2 quote between two Solana token mint addresses.",
    parameters: {
      type: "object",
      properties: {
        inputMint: { type: "string" },
        outputMint: { type: "string" },
        amountBaseUnits: { type: "string" },
        slippageBps: { type: "integer", minimum: 1, maximum: 5000 },
      },
      required: ["inputMint", "outputMint", "amountBaseUnits"],
    },
  },
  {
    type: "function",
    name: "searchPredictionMarkets",
    description:
      "Search live Solana prediction markets (Jupiter Prediction + Polymarket) by keyword or category.",
    parameters: {
      type: "object",
      properties: {
        query: { type: ["string", "null"] },
        category: { type: ["string", "null"] },
        limit: { type: "integer", minimum: 1, maximum: 10 },
      },
      required: ["limit"],
    },
  },
  {
    type: "function",
    name: "getPerpMarkets",
    description:
      "Fetch live Phoenix Trade perpetual futures mark prices, funding rates, open interest, and orderbook.",
    parameters: {
      type: "object",
      properties: {
        symbol: { type: ["string", "null"] },
      },
      required: [],
    },
  },
  {
    type: "function",
    name: "prepareSwapTransaction",
    description:
      "Build an unsigned non-custodial Jupiter Swap v2 transaction for on-device Biometric review & signing. Never executes on-chain directly. Call searchTokens first if you only have ticker symbols.",
    parameters: {
      type: "object",
      properties: {
        inputMint: { type: "string" },
        outputMint: { type: "string" },
        amount: { type: "string" },
        slippageBps: { type: "integer", minimum: 1, maximum: 5000 },
      },
      required: ["inputMint", "outputMint", "amount"],
    },
  },
  {
    type: "function",
    name: "prepareTransferTransaction",
    description:
      "Build an unsigned non-custodial SOL or SPL/Token-2022 transfer transaction for on-device Biometric review & signing. Pass mint=null for native SOL.",
    parameters: {
      type: "object",
      properties: {
        recipient: { type: "string" },
        mint: { type: ["string", "null"] },
        amount: { type: "string" },
      },
      required: ["recipient", "amount"],
    },
  },
  {
    type: "function",
    name: "preparePredictionOrder",
    description:
      "Build an unsigned non-custodial Jupiter Prediction market order transaction for on-device Biometric review & signing.",
    parameters: {
      type: "object",
      properties: {
        marketId: { type: "string" },
        side: { type: "string", enum: ["yes", "no"] },
        amountUsdc: { type: "string" },
      },
      required: ["marketId", "side", "amountUsdc"],
    },
  },
  {
    type: "function",
    name: "preparePerpOrder",
    description:
      "Build an unsigned non-custodial Phoenix Trade perpetual futures market order transaction for on-device Biometric review & signing.",
    parameters: {
      type: "object",
      properties: {
        symbol: { type: "string" },
        side: { type: "string", enum: ["bid", "ask", "buy", "sell"] },
        size: { type: "string" },
        leverage: { type: ["number", "null"] },
        reduceOnly: { type: "boolean" },
        maxSlippageBps: { type: ["integer", "null"] },
      },
      required: ["symbol", "side", "size"],
    },
  },
  {
    type: "function",
    name: "prepareTokenLaunch",
    description:
      "Prepare an unsigned non-custodial Jupiter Studio bonding curve token launch transaction and upload token metadata for on-device Biometric review & signing.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        ticker: { type: "string" },
        description: { type: "string" },
        preset: { type: "string", enum: ["meme", "indie", "custom"] },
        quoteToken: { type: "string", enum: ["USDC", "SOL"] },
        initialMarketCapUsd: { type: ["number", "null"] },
        migrationMarketCapUsd: { type: ["number", "null"] },
        antiSniping: { type: ["boolean", "null"] },
        feeBps: { type: "integer", enum: [100, 200] },
        websiteUrl: { type: ["string", "null"] },
        twitterUrl: { type: ["string", "null"] },
        telegramUrl: { type: ["string", "null"] },
      },
      required: ["name", "ticker", "description"],
    },
  },
  {
    type: "function",
    name: "getTransactionDetails",
    description: "Parse and inspect a Solana transaction signature via Helius Enhanced Transactions / RPC.",
    parameters: {
      type: "object",
      properties: {
        signature: { type: "string" },
      },
      required: ["signature"],
    },
  },
  {
    type: "function",
    name: "searchConversationHistory",
    description: "Search or recall the authenticated user's past AI chat sessions and messages.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["search", "get_recent", "get_thread"] },
        query: { type: ["string", "null"] },
        chatId: { type: ["string", "null"] },
        limit: { type: "integer", minimum: 1, maximum: 20 },
      },
      required: ["action"],
    },
  },
  {
    type: "function",
    name: "getTokenPnl",
    description: "Compute wallet realized/unrealized PnL and top token position performance.",
    parameters: {
      type: "object",
      properties: {
        address: { type: ["string", "null"] },
        mint: { type: ["string", "null"] },
      },
    },
  },
  {
    type: "function",
    name: "searchTokensByDex",
    description: "Discover active Solana DEX pools (raydium, orca, meteora, pump-fun, pumpswap, launchlab) via CoinGecko.",
    parameters: {
      type: "object",
      properties: {
        dex: { type: "string", enum: ["raydium", "orca", "meteora", "pump-fun", "pumpswap", "launchlab"] },
        limit: { type: "integer", minimum: 1, maximum: 20 },
        minVolume24hUsd: { type: ["number", "null"] },
        sortBy: { type: "string", enum: ["default", "volume_24h_desc", "change_24h_desc"] },
      },
      required: ["dex"],
    },
  },
  {
    type: "function",
    name: "getLatestCryptoNews",
    description: "Fetch latest curated crypto, business/macro, and world breaking news headlines.",
    parameters: {
      type: "object",
      properties: {
        category: { type: "string", enum: ["all", "crypto", "business", "world"] },
        query: { type: ["string", "null"] },
        limit: { type: "integer", minimum: 1, maximum: 8 },
      },
    },
  },
  {
    type: "function",
    name: "getSolanaKolPosts",
    description: "Fetch recent X/Twitter posts from curated Tier 1/2/3 Solana KOLs or a specific handle.",
    parameters: {
      type: "object",
      properties: {
        tier: { type: "string", enum: ["all", "tier1", "tier2", "tier3"] },
        handle: { type: ["string", "null"] },
        limit: { type: "integer", minimum: 1, maximum: 8 },
      },
    },
  },
  {
    type: "function",
    name: "searchTwitter",
    description: "Search live X/Twitter posts by query when configured.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        sortType: { type: "string", enum: ["Top", "Latest"] },
        limit: { type: "integer", minimum: 1, maximum: 10 },
      },
      required: ["query"],
    },
  },
  {
    type: "function",
    name: "previewTokenLaunch",
    description: "Prepare a non-custodial token launch preview card without deploying or signing.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        ticker: { type: "string" },
        description: { type: "string" },
        platform: { type: "string", enum: ["jupiter_studio", "pump", "bags", "bonk"] },
        imageUrl: { type: ["string", "null"] },
        initialBuySol: { type: ["number", "null"] },
        websiteUrl: { type: ["string", "null"] },
        twitterUrl: { type: ["string", "null"] },
        telegramUrl: { type: ["string", "null"] },
      },
      required: ["name", "ticker", "description", "platform"],
    },
  },
  {
    type: "function",
    name: "previewLimitOrder",
    description: "Prepare a non-custodial limit, stop-loss, OCO, or OTOCO order preview card.",
    parameters: {
      type: "object",
      properties: {
        orderType: { type: "string", enum: ["single", "oco", "otoco"] },
        inputToken: { type: "string" },
        outputToken: { type: "string" },
        amount: { type: "string" },
        triggerPriceUsd: { type: ["number", "null"] },
        tpPriceUsd: { type: ["number", "null"] },
        slPriceUsd: { type: ["number", "null"] },
        expiresInDays: { type: "integer", minimum: 1, maximum: 30 },
      },
      required: ["inputToken", "outputToken", "amount"],
    },
  },
  {
    type: "function",
    name: "previewDcaSchedule",
    description: "Prepare a non-custodial recurring DCA order schedule preview card.",
    parameters: {
      type: "object",
      properties: {
        inputToken: { type: "string" },
        outputToken: { type: "string" },
        totalAmount: { type: "string" },
        orderCount: { type: "integer", minimum: 2, maximum: 365 },
        intervalSeconds: { type: "integer", minimum: 60, maximum: 31536000 },
      },
      required: ["inputToken", "outputToken", "totalAmount", "orderCount", "intervalSeconds"],
    },
  },
  {
    type: "function",
    name: "scanWalletTokenAccounts",
    description:
      "Scan the authenticated user's wallet for empty SPL/Token-2022 accounts to reclaim locked rent SOL (~0.00204 SOL per account) and burnable tokens, rendering an interactive selection card.",
    parameters: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["all", "empty", "burnable"] },
      },
    },
  },
  {
    type: "function",
    name: "prepareTokenCleanupTransaction",
    description:
      "Build an unsigned non-custodial SPL Token / Token-2022 close-empty or burn-and-close transaction for on-device Biometric review & signing with 0% protocol fee.",
    parameters: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["close_empty", "burn_and_close"] },
        tokenAccounts: { type: "array", items: { type: "string" } },
      },
      required: ["mode", "tokenAccounts"],
    },
  },
  {
    type: "function",
    name: "getMyPredictionPositions",
    description:
      "Fetch the authenticated user's open, resolved, and claimable Jupiter/Polymarket prediction positions.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
  {
    type: "function",
    name: "prepareClosePredictionPosition",
    description:
      "Build an unsigned transaction to close an active prediction market position before resolution for on-device Biometric/PIN approval.",
    parameters: {
      type: "object",
      properties: {
        positionPubkey: { type: "string" },
        marketTitle: { type: ["string", "null"] },
      },
      required: ["positionPubkey"],
    },
  },
  {
    type: "function",
    name: "prepareClaimPredictionWinnings",
    description:
      "Build an unsigned transaction to claim winning prediction market payouts for on-device Biometric/PIN approval.",
    parameters: {
      type: "object",
      properties: {
        positionPubkey: { type: "string" },
        marketTitle: { type: ["string", "null"] },
      },
      required: ["positionPubkey"],
    },
  },
  {
    type: "function",
    name: "getMyPerpPositions",
    description:
      "Fetch the authenticated user's open Phoenix Trade perpetual futures positions, unrealized PnL, and leverage.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
  {
    type: "function",
    name: "prepareClosePerpPosition",
    description:
      "Build an unsigned reduce-only Phoenix Trade market close transaction to close an open perpetual position for on-device Biometric/PIN approval.",
    parameters: {
      type: "object",
      properties: {
        symbol: { type: "string" },
        size: { type: ["string", "null"] },
        closePct: { type: ["number", "null"] },
        maxSlippageBps: { type: ["integer", "null"] },
      },
      required: ["symbol"],
    },
  },
  {
    type: "function",
    name: "getStudioCreatorFees",
    description:
      "Check unclaimed and total creator trading fees for a Jupiter Studio token mint or DBC pool address.",
    parameters: {
      type: "object",
      properties: {
        mint: { type: ["string", "null"] },
        poolAddress: { type: ["string", "null"] },
        quoteSymbol: { type: ["string", "null"], enum: ["USDC", "SOL", null] },
      },
    },
  },
  {
    type: "function",
    name: "prepareClaimStudioFees",
    description:
      "Build an unsigned transaction to claim accrued Jupiter Studio creator trading fees for on-device Biometric/PIN approval.",
    parameters: {
      type: "object",
      properties: {
        mint: { type: ["string", "null"] },
        poolAddress: { type: ["string", "null"] },
        maxQuoteAmount: { type: ["integer", "null"] },
        quoteSymbol: { type: ["string", "null"], enum: ["USDC", "SOL", null] },
      },
    },
  },
  {
    type: "function",
    name: "prepareCreateLimitOrder",
    description:
      "Prepare an unsigned on-chain Jupiter Trigger V2 limit, TP/SL, OCO, or OTOCO order transaction for on-device Biometric review & signing.",
    parameters: {
      type: "object",
      properties: {
        orderKind: { type: "string", enum: ["single", "oco", "otoco"] },
        inputToken: { type: "string" },
        outputToken: { type: "string" },
        amount: { type: "string" },
        triggerPriceUsd: { type: ["number", "null"] },
        tpPriceUsd: { type: ["number", "null"] },
        slPriceUsd: { type: ["number", "null"] },
        triggerCondition: { type: ["string", "null"], enum: ["above", "below", null] },
        trailingBps: { type: ["integer", "null"] },
        slippageBps: { type: ["integer", "null"] },
        expiresInDays: { type: "integer", minimum: 1, maximum: 365 },
      },
      required: ["inputToken", "outputToken", "amount"],
    },
  },
  {
    type: "function",
    name: "getOpenLimitOrders",
    description:
      "List the user's open or past Jupiter Trigger V2 limit and TP/SL orders.",
    parameters: {
      type: "object",
      properties: {
        state: { type: ["string", "null"], enum: ["active", "past", null] },
        mint: { type: ["string", "null"] },
        limit: { type: ["integer", "null"] },
      },
      required: [],
    },
  },
  {
    type: "function",
    name: "prepareCancelLimitOrder",
    description:
      "Build an unsigned transaction to cancel an open Jupiter Trigger V2 limit order for on-device Biometric signing.",
    parameters: {
      type: "object",
      properties: {
        orderId: { type: "string" },
        marketLabel: { type: ["string", "null"] },
      },
      required: ["orderId"],
    },
  },
  {
    type: "function",
    name: "prepareCreateDcaOrder",
    description:
      "Prepare an unsigned on-chain Jupiter Trigger V2 recurring DCA order transaction for on-device Biometric review & signing.",
    parameters: {
      type: "object",
      properties: {
        inputToken: { type: "string" },
        outputToken: { type: "string" },
        totalAmount: { type: "string" },
        orderCount: { type: "integer", minimum: 2, maximum: 365 },
        intervalSeconds: { type: "integer", minimum: 60, maximum: 31536000 },
        dcaMode: { type: "string", enum: ["time_based", "price_conditional"] },
        minPriceUsd: { type: ["number", "null"] },
        maxPriceUsd: { type: ["number", "null"] },
      },
      required: ["inputToken", "outputToken", "totalAmount", "orderCount", "intervalSeconds"],
    },
  },
  {
    type: "function",
    name: "getActiveDcaOrders",
    description:
      "List the user's active or past Jupiter Trigger V2 recurring DCA schedules.",
    parameters: {
      type: "object",
      properties: {
        state: { type: ["string", "null"], enum: ["active", "past", null] },
        mint: { type: ["string", "null"] },
        limit: { type: ["integer", "null"] },
      },
      required: [],
    },
  },
  {
    type: "function",
    name: "prepareCancelDcaOrder",
    description:
      "Build an unsigned transaction to cancel an active Jupiter Trigger V2 DCA schedule for on-device Biometric signing.",
    parameters: {
      type: "object",
      properties: {
        orderId: { type: "string" },
        pairLabel: { type: ["string", "null"] },
      },
      required: ["orderId"],
    },
  },
  {
    type: "function",
    name: "getSolanaYields",
    description:
      "List top live Solana staking, liquid staking (Marinade), and DeFi lending/vault yield opportunities via Yield.xyz.",
    parameters: {
      type: "object",
      properties: {
        type: {
          type: ["string", "null"],
          enum: ["staking", "restaking", "lending", "vault", "liquid-staking", null],
        },
        token: { type: ["string", "null"] },
        limit: { type: ["integer", "null"], minimum: 1, maximum: 12 },
      },
      required: [],
    },
  },
  {
    type: "function",
    name: "getYieldValidators",
    description:
      "List preferred Solana validators with APY, commission, and TVL for native SOL staking yields.",
    parameters: {
      type: "object",
      properties: {
        yieldId: { type: "string" },
        limit: { type: ["integer", "null"], minimum: 1, maximum: 25 },
      },
      required: ["yieldId"],
    },
  },
  {
    type: "function",
    name: "getMyYieldPositions",
    description:
      "Fetch the user's active, exiting, withdrawable, and claimable Solana staking and earn positions.",
    parameters: {
      type: "object",
      properties: {
        yieldId: { type: ["string", "null"] },
      },
      required: [],
    },
  },
  {
    type: "function",
    name: "prepareEnterYield",
    description:
      "Build unsigned Solana transaction(s) to stake SOL or deposit into a Yield.xyz yield/vault for on-device Biometric signing.",
    parameters: {
      type: "object",
      properties: {
        yieldId: { type: "string" },
        amount: { type: "string" },
        validatorAddress: { type: ["string", "null"] },
      },
      required: ["yieldId", "amount"],
    },
  },
  {
    type: "function",
    name: "prepareExitYield",
    description:
      "Build unsigned Solana transaction(s) to unstake or withdraw from a Yield.xyz position for on-device Biometric signing.",
    parameters: {
      type: "object",
      properties: {
        yieldId: { type: "string" },
        amount: { type: ["string", "null"] },
        validatorAddress: { type: ["string", "null"] },
        useInstantExecution: { type: ["boolean", "null"] },
      },
      required: ["yieldId"],
    },
  },
  {
    type: "function",
    name: "prepareManageYield",
    description:
      "Build unsigned Solana transaction(s) for a pending Yield.xyz lifecycle action (WITHDRAW, CLAIM_REWARDS, etc.) for on-device Biometric signing.",
    parameters: {
      type: "object",
      properties: {
        yieldId: { type: "string" },
        action: { type: "string" },
        passthrough: { type: "string" },
        amount: { type: ["string", "null"] },
      },
      required: ["yieldId", "action", "passthrough"],
    },
  },
];

function parseToolArgsObject(rawJson: string): JsonObject | undefined {
  try {
    const parsed = jsonObjectSchema.safeParse(JSON.parse(rawJson || "{}"));

    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function serializeSafeResult(
  toolName: string,
  rawOutput: JsonValue,
  txProposal?: AssistantTxProposal | undefined,
  txProposals?: readonly AssistantTxProposal[] | undefined,
): VoiceToolExecutionResult {
  const outputJson = JSON.stringify(rawOutput);

  return {
    ok: true,
    toolName,
    outputJson,
    structured: rawOutput,
    txProposal,
    txProposals:
      txProposals !== undefined && txProposals.length > 0
        ? txProposals
        : txProposal !== undefined
          ? [txProposal]
          : undefined,
  };
}

function buildToolErrorResult(toolName: string, message: string): VoiceToolExecutionResult {
  const structured: JsonObject = { ok: false, error: message };

  return {
    ok: false,
    toolName,
    outputJson: JSON.stringify(structured),
    structured,
  };
}

export function createOtakuVoiceToolKit(deps: OtakuAiToolDependencies): OtakuVoiceToolKit {
  const readExecutors = createOtakuToolExecutors(deps);

  return {
    definitions: VOICE_TOOL_DEFINITIONS,

    async execute(toolName: string, rawArgumentsJson: string): Promise<VoiceToolExecutionResult> {
      const rawArgs = parseToolArgsObject(rawArgumentsJson);

      if (rawArgs === undefined) {
        return buildToolErrorResult(toolName, "Tool arguments must be a valid JSON object.");
      }

      const executors = readExecutors;
      let capturedProposal: AssistantTxProposal | undefined = undefined;
      const capturedProposals: AssistantTxProposal[] = [];

      const buildTxExecutors = () =>
        createOtakuToolExecutors({
          ...deps,
          onTransactionProposal: (proposal) => {
            capturedProposal = proposal;
            capturedProposals.push(proposal);
            deps.onTransactionProposal?.(proposal);
          },
        });

      try {
        switch (toolName) {
          case "agentMemory": {
            const parsed = agentMemoryArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid agentMemory arguments.");
            }

            const result = await executors.agentMemory(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: true },
            );
          }

          case "getMarketData": {
            const parsed = getMarketDataArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid getMarketData arguments.");
            }

            const result = await executors.getMarketData(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
            );
          }

          case "searchTokens": {
            const parsed = searchTokensArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid searchTokens arguments.");
            }

            const result = await executors.searchTokens(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
            );
          }

          case "getTokenDetails": {
            const parsed = getTokenDetailsArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid getTokenDetails arguments.");
            }

            let capturedFullToken: JsonValue | undefined = undefined;

            const voiceDetailExecutors = createOtakuToolExecutors({
              ...deps,
              onTokenDetailsFetched: (fullToken) => {
                const fullNormalized = jsonValueSchema.safeParse({ ok: true, token: fullToken });

                if (fullNormalized.success) {
                  capturedFullToken = fullNormalized.data;
                }
              },
            });

            const result = await voiceDetailExecutors.getTokenDetails(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);
            const llmOutput = normalized.success ? normalized.data : { ok: false };

            return {
              ok: true,
              toolName,
              outputJson: JSON.stringify(llmOutput),
              structured: capturedFullToken ?? llmOutput,
            };
          }

          case "checkTokenSafety": {
            const parsed = checkTokenSafetyArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid checkTokenSafety arguments.");
            }

            const result = await executors.checkTokenSafety(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
            );
          }

          case "analyzeWallet": {
            const parsed = analyzeWalletArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid analyzeWallet arguments.");
            }

            const result = await executors.analyzeWallet(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
            );
          }

          case "getWalletTransactionHistory": {
            const parsed = getWalletHistoryArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid getWalletTransactionHistory arguments.");
            }

            const result = await executors.getWalletTransactionHistory(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
            );
          }

          case "resolveSolanaDomain": {
            const parsed = resolveSolanaDomainArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid resolveSolanaDomain arguments.");
            }

            const result = await executors.resolveSolanaDomain(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
            );
          }

          case "getNftCollection": {
            const parsed = getNftCollectionArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid getNftCollection arguments.");
            }

            const result = await executors.getNftCollection(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
            );
          }

          case "quoteSwap": {
            const parsed = quoteSwapArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid quoteSwap arguments.");
            }

            const result = await executors.quoteSwap(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
            );
          }

          case "searchPredictionMarkets": {
            const parsed = searchPredictionMarketsArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid searchPredictionMarkets arguments.");
            }

            const result = await executors.searchPredictionMarkets(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
            );
          }

          case "getPerpMarkets": {
            const parsed = getPerpMarketsArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid getPerpMarkets arguments.");
            }

            const result = await executors.getPerpMarkets(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
            );
          }

          case "prepareSwapTransaction": {
            const parsed = prepareSwapArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid prepareSwapTransaction arguments.");
            }

            const result = await buildTxExecutors().prepareSwapTransaction(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
              capturedProposal,
            );
          }

          case "prepareTransferTransaction": {
            const parsed = prepareTransferArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(
                toolName,
                "Invalid prepareTransferTransaction arguments.",
              );
            }

            const result = await buildTxExecutors().prepareTransferTransaction(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
              capturedProposal,
            );
          }

          case "preparePredictionOrder": {
            const parsed = preparePredictionOrderArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid preparePredictionOrder arguments.");
            }

            const result = await buildTxExecutors().preparePredictionOrder(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
              capturedProposal,
            );
          }

          case "preparePerpOrder": {
            const parsed = preparePerpOrderArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid preparePerpOrder arguments.");
            }

            const result = await buildTxExecutors().preparePerpOrder(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
              capturedProposal,
            );
          }

          case "prepareTokenLaunch": {
            const parsed = prepareTokenLaunchArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid prepareTokenLaunch arguments.");
            }

            const result = await buildTxExecutors().prepareTokenLaunch(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
              capturedProposal,
            );
          }

          case "getTransactionDetails": {
            const parsed = getTransactionDetailsArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid getTransactionDetails arguments.");
            }

            const result = await executors.getTransactionDetails(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(toolName, normalized.success ? normalized.data : { ok: false });
          }

          case "searchConversationHistory": {
            const parsed = searchConversationHistoryArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid searchConversationHistory arguments.");
            }

            const result = await executors.searchConversationHistory(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(toolName, normalized.success ? normalized.data : { ok: false });
          }

          case "getTokenPnl": {
            const parsed = getTokenPnlArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid getTokenPnl arguments.");
            }

            const result = await executors.getTokenPnl(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(toolName, normalized.success ? normalized.data : { ok: false });
          }

          case "searchTokensByDex": {
            const parsed = searchTokensByDexArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid searchTokensByDex arguments.");
            }

            const result = await executors.searchTokensByDex(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(toolName, normalized.success ? normalized.data : { ok: false });
          }

          case "getLatestCryptoNews": {
            const parsed = getLatestCryptoNewsArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid getLatestCryptoNews arguments.");
            }

            const result = await executors.getLatestCryptoNews(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(toolName, normalized.success ? normalized.data : { ok: false });
          }

          case "getSolanaKolPosts": {
            const parsed = getSolanaKolPostsArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid getSolanaKolPosts arguments.");
            }

            const result = await executors.getSolanaKolPosts(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(toolName, normalized.success ? normalized.data : { ok: false });
          }

          case "searchTwitter": {
            const parsed = searchTwitterArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid searchTwitter arguments.");
            }

            const result = await executors.searchTwitter(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(toolName, normalized.success ? normalized.data : { ok: false });
          }

          case "previewTokenLaunch": {
            const parsed = previewTokenLaunchArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid previewTokenLaunch arguments.");
            }

            const result = await executors.previewTokenLaunch(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(toolName, normalized.success ? normalized.data : { ok: false });
          }

          case "previewLimitOrder": {
            const parsed = previewLimitOrderArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid previewLimitOrder arguments.");
            }

            const result = await executors.previewLimitOrder(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(toolName, normalized.success ? normalized.data : { ok: false });
          }

          case "previewDcaSchedule": {
            const parsed = previewDcaScheduleArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid previewDcaSchedule arguments.");
            }

            const result = await executors.previewDcaSchedule(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(toolName, normalized.success ? normalized.data : { ok: false });
          }

          case "scanWalletTokenAccounts": {
            const parsed = scanWalletTokenAccountsArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid scanWalletTokenAccounts arguments.");
            }

            const result = await executors.scanWalletTokenAccounts(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(toolName, normalized.success ? normalized.data : { ok: false });
          }

          case "prepareTokenCleanupTransaction": {
            const parsed = prepareTokenCleanupArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(
                toolName,
                "Invalid prepareTokenCleanupTransaction arguments.",
              );
            }

            const result = await buildTxExecutors().prepareTokenCleanupTransaction(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
              capturedProposal,
            );
          }

          case "getMyPredictionPositions": {
            const parsed = emptyArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid getMyPredictionPositions arguments.");
            }

            const result = await executors.getMyPredictionPositions();
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(toolName, normalized.success ? normalized.data : { ok: false });
          }

          case "prepareClosePredictionPosition": {
            const parsed = preparePredictionPositionActionArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(
                toolName,
                "Invalid prepareClosePredictionPosition arguments.",
              );
            }

            const result = await buildTxExecutors().prepareClosePredictionPosition(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
              capturedProposal,
            );
          }

          case "prepareClaimPredictionWinnings": {
            const parsed = preparePredictionPositionActionArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(
                toolName,
                "Invalid prepareClaimPredictionWinnings arguments.",
              );
            }

            const result = await buildTxExecutors().prepareClaimPredictionWinnings(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
              capturedProposal,
            );
          }

          case "getMyPerpPositions": {
            const parsed = emptyArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid getMyPerpPositions arguments.");
            }

            const result = await executors.getMyPerpPositions();
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(toolName, normalized.success ? normalized.data : { ok: false });
          }

          case "prepareClosePerpPosition": {
            const parsed = prepareClosePerpPositionArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid prepareClosePerpPosition arguments.");
            }

            const result = await buildTxExecutors().prepareClosePerpPosition(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
              capturedProposal,
            );
          }

          case "getStudioCreatorFees": {
            const parsed = getStudioCreatorFeesArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid getStudioCreatorFees arguments.");
            }

            const result = await executors.getStudioCreatorFees(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(toolName, normalized.success ? normalized.data : { ok: false });
          }

          case "prepareClaimStudioFees": {
            const parsed = prepareClaimStudioFeesArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid prepareClaimStudioFees arguments.");
            }

            const result = await buildTxExecutors().prepareClaimStudioFees(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
              capturedProposal,
            );
          }

          case "prepareCreateLimitOrder": {
            const parsed = prepareCreateLimitOrderArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid prepareCreateLimitOrder arguments.");
            }

            const result = await buildTxExecutors().prepareCreateLimitOrder(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
              capturedProposal,
            );
          }

          case "getOpenLimitOrders": {
            const parsed = triggerListOrdersArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid getOpenLimitOrders arguments.");
            }

            const result = await executors.getOpenLimitOrders(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(toolName, normalized.success ? normalized.data : { ok: false });
          }

          case "prepareCancelLimitOrder": {
            const parsed = prepareCancelTriggerOrderArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid prepareCancelLimitOrder arguments.");
            }

            const result = await buildTxExecutors().prepareCancelLimitOrder({
              orderId: parsed.data.orderId,
              marketLabel: parsed.data.marketLabel,
            });

            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
              capturedProposal,
            );
          }

          case "prepareCreateDcaOrder": {
            const parsed = prepareCreateDcaOrderArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid prepareCreateDcaOrder arguments.");
            }

            const result = await buildTxExecutors().prepareCreateDcaOrder(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
              capturedProposal,
            );
          }

          case "getActiveDcaOrders": {
            const parsed = triggerListOrdersArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid getActiveDcaOrders arguments.");
            }

            const result = await executors.getActiveDcaOrders(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(toolName, normalized.success ? normalized.data : { ok: false });
          }

          case "prepareCancelDcaOrder": {
            const parsed = prepareCancelTriggerOrderArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid prepareCancelDcaOrder arguments.");
            }

            const result = await buildTxExecutors().prepareCancelDcaOrder({
              orderId: parsed.data.orderId,
              pairLabel: parsed.data.pairLabel ?? parsed.data.marketLabel,
            });

            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
              capturedProposal,
              capturedProposals,
            );
          }

          case "getSolanaYields": {
            const parsed = getSolanaYieldsArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid getSolanaYields arguments.");
            }

            const result = await executors.getSolanaYields(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(toolName, normalized.success ? normalized.data : { ok: false });
          }

          case "getYieldValidators": {
            const parsed = getYieldValidatorsArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid getYieldValidators arguments.");
            }

            const result = await executors.getYieldValidators(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(toolName, normalized.success ? normalized.data : { ok: false });
          }

          case "getMyYieldPositions": {
            const parsed = getMyYieldPositionsArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid getMyYieldPositions arguments.");
            }

            const result = await executors.getMyYieldPositions(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(toolName, normalized.success ? normalized.data : { ok: false });
          }

          case "prepareEnterYield": {
            const parsed = prepareEnterYieldArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid prepareEnterYield arguments.");
            }

            const result = await buildTxExecutors().prepareEnterYield(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
              capturedProposals[0] ?? capturedProposal,
              capturedProposals,
            );
          }

          case "prepareExitYield": {
            const parsed = prepareExitYieldArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid prepareExitYield arguments.");
            }

            const result = await buildTxExecutors().prepareExitYield(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
              capturedProposals[0] ?? capturedProposal,
              capturedProposals,
            );
          }

          case "prepareManageYield": {
            const parsed = prepareManageYieldArgsSchema.safeParse(rawArgs);

            if (!parsed.success) {
              return buildToolErrorResult(toolName, "Invalid prepareManageYield arguments.");
            }

            const result = await buildTxExecutors().prepareManageYield(parsed.data);
            const normalized = jsonValueSchema.safeParse(result);

            return serializeSafeResult(
              toolName,
              normalized.success ? normalized.data : { ok: false },
              capturedProposals[0] ?? capturedProposal,
              capturedProposals,
            );
          }

          default:
            return buildToolErrorResult(toolName, `Unsupported tool '${toolName}'.`);
        }
      } catch (error) {
        deps.logger.error({
          event: "ai.voice_tool_execution_error",
          detail: `${toolName}: ${error instanceof Error ? error.message : String(error)}`,
        });

        return buildToolErrorResult(toolName, "Tool execution failed.");
      }
    },
  };
}
