import { z } from "zod";

import { jsonValueSchema } from "@/shared/json.ts";

/**
 * Strict AI SDK v7 `Output.object()` schemas compatible with OpenAI / Azure strict JSON Schema:
 * every property in every object is required (using `.nullable()` instead of `.optional()`).
 */
export const chartPointSchema = z.object({
  value: z.number().describe("Price at this point in USD"),
  time: z.number().describe("Unix timestamp in seconds"),
});

export const securityLevelSchema = z.enum([
  "verified",
  "healthy",
  "fair",
  "low",
  "whale",
  "rug",
]);

export const conversationCardSchema = z.object({
  type: z.literal("conversation"),
});

export const tokenOverviewCardSchema = z.object({
  type: z.literal("token_overview"),
  name: z.string().describe("Full token name, e.g. 'Bonk'"),
  ticker: z.string().describe("Ticker symbol, e.g. 'BONK'"),
  mintAddress: z.string().describe("On-chain Solana mint address"),
  logoUrl: z.string().nullable().describe("Token logo HTTPS URL, or null"),
  priceUsd: z.number().nullable().describe("Current price in USD, or null"),
  priceChange24h: z.number().nullable().describe("24h percentage change (e.g. -4.25), or null"),
  isVerified: z.boolean().nullable().describe("Whether token is verified, or null"),
  securityLevel: securityLevelSchema.nullable().describe("Trust badge level, or null"),
  securityLabel: z.string().nullable().describe("Short trust badge label, or null"),
  alert: z.string().nullable().describe("Short risk or opportunity alert badge, or null"),
  description: z.string().nullable().describe("1-3 sentence project description, or null"),
  aiReview: z.string().nullable().describe("Concise AI risk/opportunity take, or null"),
  marketCapUsd: z.number().nullable().describe("Market cap in USD, or null"),
  liquidityUsd: z.number().nullable().describe("Pool liquidity in USD, or null"),
  volume24hUsd: z.number().nullable().describe("24h trading volume in USD, or null"),
  dexPaid: z.string().nullable().describe("DEX Paid status if known, or null"),
  insidersPct: z.string().nullable().describe("Insider/sniper holdings percentage, e.g. '12.5%'"),
  devHoldingsPct: z.string().nullable().describe("Dev holdings percentage, e.g. '4.2%'"),
  top10HoldersPct: z.string().nullable().describe("Top-10 holder concentration, e.g. '38.1%'"),
  holderCount: z.string().nullable().describe("Total unique holder count string, or null"),
  audit: z.enum(["pass", "warn", "fail"]).nullable().describe("On-chain safety audit outcome"),
  websiteUrl: z.string().nullable().describe("Official HTTPS website URL, or null"),
  twitterUrl: z.string().nullable().describe("Official HTTPS X/Twitter URL, or null"),
  telegramUrl: z.string().nullable().describe("Official HTTPS Telegram URL, or null"),
  chartData: z
    .array(chartPointSchema)
    .nullable()
    .describe("Price history points for sparkline chart, or null"),
});

export const tokenListItemSchema = z.object({
  name: z.string().describe("Full token name"),
  ticker: z.string().describe("Ticker symbol"),
  mintAddress: z.string().describe("Solana mint address"),
  logoUrl: z.string().nullable().describe("Token logo HTTPS URL, or null"),
  priceUsd: z.number().nullable().describe("Current price in USD, or null"),
  priceChange24h: z.number().nullable().describe("24h percentage change, or null"),
  marketCapUsd: z.number().nullable().describe("Market cap in USD, or null"),
  volume24hUsd: z.number().nullable().describe("24h volume in USD, or null"),
  isVerified: z.boolean().nullable().describe("Verified status, or null"),
});

export const tokenListCardSchema = z.object({
  type: z.literal("token_list"),
  title: z.string().describe("Card heading, e.g. 'Trending Solana Tokens (24H)'"),
  category: z.string().nullable().describe("Feed category, e.g. 'trending', 'gainers', 'search'"),
  tokens: z.array(tokenListItemSchema).describe("Ordered list of tokens"),
});

export const comparedTokenSchema = z.object({
  name: z.string().describe("Full token name"),
  ticker: z.string().describe("Ticker symbol"),
  mintAddress: z.string().describe("Solana mint address"),
  logoUrl: z.string().nullable().describe("Token logo HTTPS URL, or null"),
  priceUsd: z.number().nullable().describe("Current price in USD, or null"),
  priceChange24h: z.number().nullable().describe("24h percentage change, or null"),
  marketCapUsd: z.number().nullable().describe("Market cap in USD, or null"),
  volume24hUsd: z.number().nullable().describe("24h volume in USD, or null"),
  liquidityUsd: z.number().nullable().describe("Pool liquidity in USD, or null"),
  holderCount: z.string().nullable().describe("Unique holder count string, or null"),
  audit: z.enum(["pass", "warn", "fail"]).nullable().describe("Safety audit outcome, or null"),
});

export const tokenComparisonCardSchema = z.object({
  type: z.literal("token_comparison"),
  tokenA: comparedTokenSchema.describe("First token being compared"),
  tokenB: comparedTokenSchema.describe("Second token being compared"),
  winnerTicker: z.string().nullable().describe("Ticker of the stronger token, or null if tied"),
  verdict: z.string().describe("1-2 sentence head-to-head comparison summary"),
});

export const portfolioAllocationSchema = z.object({
  symbol: z.string().describe("Token symbol"),
  mintAddress: z.string().describe("Solana mint address"),
  percentage: z.number().describe("Allocation percentage 0-100"),
  valueUsd: z.number().describe("Holding value in USD"),
  color: z.string().describe("Hex color for allocation bar segment, e.g. '#22C55E'"),
});

export const portfolioMoverSchema = z.object({
  symbol: z.string().describe("Token symbol"),
  mintAddress: z.string().describe("Solana mint address"),
  change24hPct: z.number().describe("24h percentage change"),
});

export const portfolioSnapshotCardSchema = z.object({
  type: z.literal("portfolio_snapshot"),
  totalValueUsd: z.number().describe("Total portfolio net worth in USD"),
  change24hPct: z.number().nullable().describe("24h portfolio percentage change, or null"),
  allocations: z.array(portfolioAllocationSchema).describe("Top portfolio allocations"),
  topMovers: z.array(portfolioMoverSchema).describe("Top 24h gainers/losers in portfolio"),
});

export const walletHoldingSchema = z.object({
  symbol: z.string().describe("Token symbol"),
  mintAddress: z.string().describe("Solana mint address"),
  logoUrl: z.string().nullable().describe("Token logo HTTPS URL, or null"),
  amount: z.string().describe("Formatted token balance"),
  valueUsd: z.number().describe("Holding value in USD"),
});

export const walletActivitySchema = z.object({
  activityType: z.enum(["buy", "sell", "transfer", "swap", "other"]),
  description: z.string().describe("Short human-readable activity summary"),
  timeAgo: z.string().describe("Relative time label, e.g. '12m ago'"),
  signature: z.string().nullable().describe("Solana transaction signature, or null"),
});

export const walletPreviewCardSchema = z.object({
  type: z.literal("wallet_preview"),
  address: z.string().describe("Solana wallet public key"),
  domainName: z.string().nullable().describe("Resolved .sol domain if any, or null"),
  totalValueUsd: z.number().describe("Total wallet value in USD"),
  solBalance: z.number().describe("Native SOL balance"),
  holdings: z.array(walletHoldingSchema).describe("Top token holdings"),
  recentActivity: z.array(walletActivitySchema).describe("Recent on-chain activity"),
});

export const walletTxItemSchema = z.object({
  signature: z.string().describe("Solana transaction signature"),
  txType: z.string().describe("Parsed type, e.g. 'SWAP', 'TRANSFER', 'NFT_SALE'"),
  description: z.string().describe("Human-readable transaction summary"),
  timestamp: z.number().describe("Unix timestamp in seconds"),
  inputSymbol: z.string().nullable().describe("Outgoing token symbol, or null"),
  inputAmount: z.string().nullable().describe("Outgoing token amount, or null"),
  outputSymbol: z.string().nullable().describe("Incoming token symbol, or null"),
  outputAmount: z.string().nullable().describe("Incoming token amount, or null"),
  status: z.enum(["confirmed", "failed"]),
});

export const walletTxHistoryCardSchema = z.object({
  type: z.literal("wallet_tx_history"),
  walletAddress: z.string().describe("Solana wallet address"),
  transactions: z.array(walletTxItemSchema).describe("Recent parsed transactions"),
});

export const nftCollectionCardSchema = z.object({
  type: z.literal("nft_collection"),
  name: z.string().describe("NFT collection name"),
  collectionSlug: z.string().nullable().describe("Collection slug/symbol for Magic Eden, or null"),
  bannerUrl: z.string().nullable().describe("Collection banner HTTPS URL, or null"),
  iconUrl: z.string().nullable().describe("Collection avatar HTTPS URL, or null"),
  floorPriceSol: z.number().nullable().describe("Floor price in SOL, or null"),
  floorPriceUsd: z.number().nullable().describe("Floor price in USD, or null"),
  floorChange24hPct: z.number().nullable().describe("24h floor price change %, or null"),
  volume24hUsd: z.number().nullable().describe("24h trading volume in USD, or null"),
  totalSupply: z.number().nullable().describe("Total collection supply, or null"),
});

export const nftItemCardSchema = z.object({
  type: z.literal("nft_item"),
  name: z.string().describe("NFT item name"),
  collectionName: z.string().describe("Collection display name"),
  imageUrl: z.string().nullable().describe("NFT artwork HTTPS URL, or null"),
  collectionIconUrl: z.string().nullable().describe("Collection icon HTTPS URL, or null"),
  mintAddress: z.string().describe("NFT asset mint address"),
  floorPriceSol: z.number().nullable().describe("Collection floor in SOL, or null"),
  floorPriceUsd: z.number().nullable().describe("Collection floor in USD, or null"),
});

export const swapPreviewCardSchema = z.object({
  type: z.literal("swap_preview"),
  inputMint: z.string().describe("Input token Solana mint address"),
  inputSymbol: z.string().describe("Input token ticker, e.g. 'SOL'"),
  inputLogoUrl: z.string().nullable().describe("Input token logo HTTPS URL, or null"),
  inputAmount: z.string().describe("Human-readable input amount, e.g. '1.5'"),
  outputMint: z.string().describe("Output token Solana mint address"),
  outputSymbol: z.string().describe("Output token ticker, e.g. 'USDC'"),
  outputLogoUrl: z.string().nullable().describe("Output token logo HTTPS URL, or null"),
  estimatedOutputAmount: z.string().describe("Estimated output amount from Jupiter quote"),
  rateLabel: z.string().nullable().describe("Exchange rate label, e.g. '1 SOL ≈ 180.50 USDC'"),
  slippageBps: z.number().describe("Slippage tolerance in basis points, e.g. 50"),
  priceImpactPct: z.string().nullable().describe("Price impact percentage string, or null"),
  networkFeeLabel: z.string().nullable().describe("Estimated network fee label, or null"),
  routeLabel: z.string().nullable().describe("Routing venue, e.g. 'Jupiter Swap v2'"),
});

export const predictionOutcomeSummarySchema = z.object({
  marketId: z.string().describe("Child market ID"),
  name: z.string().describe("Outcome label, e.g. 'Yes' or '25 bps cut'"),
  probabilityPct: z.number().describe("Implied probability 0-100"),
  yesCents: z.number().describe("Yes share price in cents 0-100"),
  noCents: z.number().describe("No share price in cents 0-100"),
});

export const predictionMarketCardSchema = z.object({
  type: z.literal("prediction_market"),
  eventId: z.string().describe("Prediction event ID (e.g. 'POLY-770451')"),
  title: z.string().describe("Event question/title"),
  imageUrl: z.string().nullable().describe("Event thumbnail HTTPS URL, or null"),
  category: z.string().describe("Event category, e.g. 'crypto', 'politics', 'sports'"),
  volumeUsd: z.string().describe("Formatted volume label, e.g. '$17.2M'"),
  isLive: z.boolean().describe("Whether event is currently live"),
  outcomes: z.array(predictionOutcomeSummarySchema).describe("Top 1-4 active outcomes"),
});

export const perpMarketCardSchema = z.object({
  type: z.literal("perp_market"),
  marketSymbol: z.string().describe("Phoenix perp symbol, e.g. 'SOL-PERP'"),
  baseSymbol: z.string().describe("Base asset ticker, e.g. 'SOL'"),
  logoUrl: z.string().nullable().describe("Asset logo HTTPS URL, or null"),
  markPriceUsd: z.number().describe("Current mark price in USD"),
  change24hPct: z.number().nullable().describe("24h percentage change, or null"),
  fundingRatePct: z.number().nullable().describe("Hourly/8h funding rate %, or null"),
  openInterestUsd: z.number().nullable().describe("Open interest in USD, or null"),
  maxLeverage: z.number().nullable().describe("Max supported leverage, e.g. 20"),
});

export const otakuCardSchema = z.discriminatedUnion("type", [
  conversationCardSchema,
  tokenOverviewCardSchema,
  tokenListCardSchema,
  tokenComparisonCardSchema,
  portfolioSnapshotCardSchema,
  walletPreviewCardSchema,
  walletTxHistoryCardSchema,
  nftCollectionCardSchema,
  nftItemCardSchema,
  swapPreviewCardSchema,
  predictionMarketCardSchema,
  perpMarketCardSchema,
]);

export const otakuAgentResponseSchema = z.object({
  content: z
    .string()
    .describe("Primary user-facing Markdown response: concise summary, insight, or narrative."),
  card: otakuCardSchema.describe(
    "Structured UI card rendered with this response. Use { type: 'conversation' } when no visual card is needed.",
  ),
});

export type TokenInfoContract = {
  readonly name: string;
  readonly symbol: string;
  readonly address: string;
  readonly iconUrl: string;
  readonly price: number | null;
  readonly priceChange: number | null;
  readonly marketCap: number | null;
  readonly liquidity: number | null;
  readonly volume: number | null;
  readonly description: string | null;
  readonly websiteUrl: string | null;
  readonly twitterUrl: string | null;
  readonly telegramUrl: string | null;
  readonly dexPaid: string | null;
  readonly alert: string | null;
  readonly devHoldings: string | null;
  readonly topHolders: string | null;
  readonly holderCount: string | null;
  readonly audit: "pass" | "warn" | null;
  readonly insiders: string | null;
  readonly chartData: ReadonlyArray<{ readonly value: number; readonly time: number }> | null;
};

export type TokenSummaryContract = {
  readonly name: string;
  readonly symbol: string;
  readonly address: string;
  readonly iconUrl: string;
  readonly price: number | null;
  readonly priceChange: number | null;
  readonly marketCap: number | null;
  readonly volume: number | null;
};

export type OtakuCardContract = z.infer<typeof otakuCardSchema>;

export type OtakuAgentResponseContract = z.infer<typeof otakuAgentResponseSchema>;

export const incomingChatPartSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("text"),
    text: z.string().max(16_000),
  }),
  z.object({
    type: z.literal("file"),
    mediaType: z.string().min(3).max(120),
    filename: z.string().max(256).optional(),
    url: z.string().min(1).max(200_000),
  }),
]);

export const assistantTxProposalSchema = z.object({
  id: z.string().trim().min(1).max(128),
  kind: z.enum(["swap", "transfer", "perp_order", "predict_order", "transaction"]),
  transactionBase64: z
    .string()
    .trim()
    .min(32)
    .max(16_384)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/u),
  advisoryTitle: z.string().trim().max(120).optional(),
});

export type AssistantTxProposal = z.infer<typeof assistantTxProposalSchema>;

export const incomingChatMessageSchema = z.object({
  id: z.string().trim().min(1).max(128).optional(),
  role: z.enum(["user", "assistant", "system"]),
  content: z.string().max(16_000).optional(),
  parts: z.array(jsonValueSchema).max(32).optional(),
});

export type IncomingChatMessage = z.infer<typeof incomingChatMessageSchema>;
