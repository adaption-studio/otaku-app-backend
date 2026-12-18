import { z } from "zod";

import { jsonObjectSchema, jsonValueSchema } from "@/shared/json.ts";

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

export const transactionReceiptCardSchema = z.object({
  type: z.literal("transaction_receipt"),
  signature: z.string().describe("Solana Base58 transaction signature"),
  status: z.enum(["confirmed", "failed", "pending"]).describe("Execution outcome"),
  txType: z.string().describe("Decoded transaction type, e.g. 'SWAP', 'TRANSFER'"),
  description: z.string().describe("Human-readable transaction summary"),
  protocol: z.string().nullable().describe("Program or DEX source name, or null"),
  feeSol: z.number().nullable().describe("Network fee paid in SOL, or null"),
  timestamp: z.number().nullable().describe("Unix timestamp in seconds, or null"),
  inputSymbol: z.string().nullable().describe("Outgoing token symbol, or null"),
  inputAmount: z.string().nullable().describe("Outgoing token amount, or null"),
  outputSymbol: z.string().nullable().describe("Incoming token symbol, or null"),
  outputAmount: z.string().nullable().describe("Incoming token amount, or null"),
  solscanUrl: z.string().nullable().describe("HTTPS Solscan link for this signature, or null"),
});

export const pnlPositionItemSchema = z.object({
  symbol: z.string().describe("Token ticker symbol"),
  mintAddress: z.string().describe("Solana token mint address"),
  logoUrl: z.string().nullable().describe("Token logo HTTPS URL, or null"),
  pnlUsd: z.number().describe("Estimated total PnL in USD"),
  pnlPct: z.number().nullable().describe("Estimated return percentage, or null"),
  avgEntryUsd: z.number().nullable().describe("Estimated average entry price in USD, or null"),
  currentPriceUsd: z.number().nullable().describe("Live token price in USD, or null"),
  holdingValueUsd: z.number().describe("Current holding value in USD"),
});

export const pnlOverviewCardSchema = z.object({
  type: z.literal("pnl_overview"),
  walletAddress: z.string().describe("Solana wallet public key"),
  timeframeLabel: z.string().describe("Analysis window label, e.g. 'Recent On-Chain History'"),
  totalRealizedPnlUsd: z.number().describe("Estimated realized PnL in USD"),
  totalUnrealizedPnlUsd: z.number().describe("Estimated unrealized PnL in USD"),
  totalPnlUsd: z.number().describe("Total estimated PnL in USD"),
  winRatePct: z.number().nullable().describe("Percentage of profitable tracked positions, or null"),
  totalTrades: z.number().describe("Number of decoded swap/trade events analyzed"),
  topPositions: z.array(pnlPositionItemSchema).max(10).describe("Top position PnL breakdown"),
});

export const tokenLaunchCardSchema = z.object({
  type: z.literal("token_launch"),
  name: z.string().describe("Proposed token name"),
  ticker: z.string().describe("Proposed token ticker symbol"),
  description: z.string().describe("Short token pitch or description"),
  platform: z
    .enum(["jupiter_studio", "pump", "bags", "bonk"])
    .describe("Target Solana launchpad (prefer 'jupiter_studio')"),
  preset: z
    .enum(["meme", "indie", "custom"])
    .nullable()
    .describe("Jupiter Studio bonding curve preset ('meme', 'indie', 'custom'), or null"),
  mintAddress: z
    .string()
    .nullable()
    .describe("Generated Jupiter Studio mint address once prepared, or null"),
  initialMarketCapUsd: z
    .number()
    .nullable()
    .describe("Bonding curve starting market cap in USD/quote units, or null"),
  migrationMarketCapUsd: z
    .number()
    .nullable()
    .describe("Bonding curve graduation market cap in USD/quote units, or null"),
  antiSniping: z
    .boolean()
    .nullable()
    .describe("Whether Jupiter Studio anti-sniping protection is enabled, or null"),
  feeBps: z
    .number()
    .nullable()
    .describe("Creator fee tier in basis points (100 or 200), or null"),
  isLpLocked: z
    .boolean()
    .nullable()
    .describe("Whether graduated LP tokens are locked, or null"),
  studioUrl: z
    .string()
    .nullable()
    .describe("Direct HTTPS URL on jup.ag/studio once mint is generated, or null"),
  imageUrl: z.string().nullable().describe("Token artwork HTTPS URL, or null"),
  initialBuySol: z.number().nullable().describe("Optional initial dev buy in SOL, or null"),
  websiteUrl: z.string().nullable().describe("Project website HTTPS URL, or null"),
  twitterUrl: z.string().nullable().describe("Project X/Twitter HTTPS URL, or null"),
  telegramUrl: z.string().nullable().describe("Project Telegram HTTPS URL, or null"),
  status: z.enum(["preview", "ready"]).describe("Preview or unsigned transaction readiness status"),
});

export const cardLoadingSchema = z.object({
  cardType: z.enum([
    "token_overview",
    "token_list",
    "token_comparison",
    "portfolio_snapshot",
    "wallet_preview",
    "wallet_tx_history",
    "nft_collection",
    "nft_item",
    "swap_preview",
    "prediction_market",
    "perp_market",
    "transaction_receipt",
    "pnl_overview",
    "token_launch",
    "social_feed",
    "tweet",
    "limit_order",
    "dca_schedule",
    "token_cleanup",
    "prediction_positions",
    "perp_positions",
    "studio_fees",
    "limit_orders_list",
    "dca_orders_list",
    "yield_opportunities",
    "yield_positions",
    "tx_executed",
    "agent_research",
    "agent_wallet_info",
    "agent_alert",
  ]),
  toolName: z.string().min(1).max(64),
  label: z.string().min(1).max(120),
  status: z.enum(["loading", "ready", "error"]),
});

export type CardLoadingContract = z.infer<typeof cardLoadingSchema>;

export const socialFeedItemSchema = z.object({
  id: z.string().describe("Unique item identifier"),
  title: z.string().describe("Headline or post title"),
  summary: z.string().describe("Concise 1-2 sentence excerpt"),
  author: z.string().describe("Author or handle"),
  source: z.string().describe("Publication or X feed source"),
  url: z.string().nullable().describe("HTTPS article or post URL, or null"),
  publishedAt: z.string().describe("ISO timestamp or readable date/time"),
  imageUrl: z.string().nullable().describe("Thumbnail HTTPS URL, or null"),
  sentiment: z.enum(["bullish", "bearish", "neutral"]).nullable().describe("Market tone, or null"),
});

export const socialFeedCardSchema = z.object({
  type: z.literal("social_feed"),
  title: z.string().describe("Feed heading, e.g. 'Latest Crypto & Solana News'"),
  sourceLabel: z.string().describe("Source filter label"),
  items: z.array(socialFeedItemSchema).max(8).describe("News or KOL feed items"),
});

export const tweetCardSchema = z.object({
  type: z.literal("tweet"),
  id: z.string().describe("Post ID"),
  authorName: z.string().describe("X/Twitter display name"),
  authorHandle: z.string().describe("X/Twitter handle without leading @"),
  authorAvatarUrl: z.string().nullable().describe("Author avatar HTTPS URL, or null"),
  verified: z.boolean().describe("Verified badge status"),
  text: z.string().describe("Post body text"),
  createdAt: z.string().describe("Timestamp or relative time label"),
  likes: z.number().nullable().describe("Like count, or null"),
  retweets: z.number().nullable().describe("Repost count, or null"),
  replies: z.number().nullable().describe("Reply count, or null"),
  tweetUrl: z.string().nullable().describe("HTTPS link to X post, or null"),
});

export const limitOrderCardSchema = z.object({
  type: z.literal("limit_order"),
  orderType: z.string().describe("Human label such as 'Limit Buy', 'Limit Sell', 'Stop-Loss', or 'OCO'"),
  orderKind: z.enum(["single", "oco", "otoco"]).describe("Order structure"),
  orderId: z.string().nullable().describe("Created Jupiter Trigger order ID once confirmed, or null"),
  inputSymbol: z.string().describe("Token sold ticker"),
  inputMint: z.string().describe("Token sold mint address"),
  outputSymbol: z.string().describe("Token bought ticker"),
  outputMint: z.string().describe("Token bought mint address"),
  amount: z.string().describe("Human-readable sell amount"),
  totalValueUsd: z.number().nullable().describe("Approximate order value in USD, or null"),
  currentPriceUsd: z.number().nullable().describe("Current market USD price, or null"),
  triggerPriceUsd: z.number().nullable().describe("Numeric trigger USD price when applicable, or null"),
  tpPriceUsd: z.number().nullable().describe("Numeric take-profit USD price when applicable, or null"),
  slPriceUsd: z.number().nullable().describe("Numeric stop-loss USD price when applicable, or null"),
  targetPriceLabel: z.string().describe("Target trigger summary, e.g. '$150.00'"),
  expiresInDays: z.number().describe("Expiry window in days"),
  requiresTriggerAuth: z.boolean().describe("True when one-time Jupiter Trigger authorization is required"),
  status: z.enum(["preview", "ready", "open"]).describe("Preview, unsigned tx ready, or open order status"),
});

export const dcaScheduleCardSchema = z.object({
  type: z.literal("dca_schedule"),
  orderId: z.string().nullable().describe("Created Jupiter DCA order ID once confirmed, or null"),
  inputSymbol: z.string().describe("Token spent per round"),
  inputMint: z.string().describe("Input mint address"),
  outputSymbol: z.string().describe("Token accumulated per round"),
  outputMint: z.string().describe("Output mint address"),
  totalAmount: z.string().describe("Total deposit amount"),
  orderAmount: z.string().describe("Amount executed per round"),
  intervalSeconds: z.number().int().positive().describe("Seconds between DCA rounds"),
  frequency: z.string().describe("Interval description, e.g. 'Every 1 day'"),
  totalOrders: z.number().describe("Planned number of rounds"),
  completedOrders: z.number().describe("Completed rounds count"),
  avgEntryPrice: z.string().describe("Average entry price label or 'Pending'"),
  nextExecution: z.string().describe("Next scheduled execution label"),
  requiresTriggerAuth: z.boolean().describe("True when one-time Jupiter Trigger authorization is required"),
  status: z.enum(["preview", "ready", "active"]).describe("Preview, unsigned tx ready, or active DCA status"),
});

export const tokenCleanupAccountSchema = z.object({
  tokenAccount: z.string().describe("Associated or SPL token account Base58 address"),
  mint: z.string().describe("SPL / Token-2022 mint address"),
  name: z.string().describe("Token display name"),
  ticker: z.string().describe("Token ticker symbol"),
  logoUrl: z.string().nullable().describe("Token icon HTTPS URL, or null"),
  balanceUi: z.number().describe("Human-readable balance in the token account"),
  rawAmount: z.string().describe("Raw base-unit integer balance string"),
  decimals: z.number().int().min(0).max(18).describe("Token decimals"),
  usdValue: z.number().nullable().describe("Estimated USD value of balance, or null"),
  rentSol: z.number().describe("Reclaimable account rent in SOL (~0.002039)"),
  tokenProgram: z.enum(["spl_token", "token_2022"]).describe("Owning Solana token program"),
  isEmpty: z.boolean().describe("True when balance is zero"),
  canBurn: z.boolean().describe("True when account is eligible for burn+close"),
  isFrozen: z.boolean().describe("True when frozen by mint authority"),
  isWrappedSol: z.boolean().describe("True when mint is native Wrapped SOL"),
  ineligibleReason: z.string().nullable().describe("Reason if non-closable/non-burnable, or null"),
});

export const tokenCleanupCardSchema = z.object({
  type: z.literal("token_cleanup"),
  title: z.string().describe("Card heading, e.g. 'Reclaim SOL & Clean Wallet'"),
  mode: z.enum(["all", "close_empty", "burn_and_close"]).describe("Active cleanup filter mode"),
  totalAccounts: z.number().int().nonnegative().describe("Total discovered empty + burnable accounts"),
  emptyAccountCount: z.number().int().nonnegative().describe("Count of zero-balance closable accounts"),
  burnableAccountCount: z.number().int().nonnegative().describe("Count of non-zero burnable accounts"),
  totalReclaimableSol: z.number().nonnegative().describe("Total reclaimable SOL across eligible accounts"),
  accounts: z.array(tokenCleanupAccountSchema).max(30).describe("Selectable token accounts in wallet"),
  selectedAccounts: z.array(z.string()).max(48).describe("Pre-selected token account addresses (empty accounts only)"),
  status: z.enum(["select", "ready"]).describe("Interactive selection or prepared unsigned tx status"),
});

export const predictionPositionItemSchema = z.object({
  positionPubkey: z.string().describe("On-chain Jupiter Prediction position PDA address"),
  marketId: z.string().describe("Prediction market identifier"),
  eventId: z.string().nullable().describe("Parent event identifier, or null"),
  title: z.string().describe("Market or event title"),
  imageUrl: z.string().nullable().describe("Event thumbnail HTTPS URL, or null"),
  side: z.enum(["yes", "no"]).describe("Held outcome side"),
  shares: z.string().describe("Formatted share count"),
  valueUsd: z.number().nullable().describe("Current position value in USD, or null"),
  pnlUsd: z.number().nullable().describe("Unrealized or realized PnL in USD, or null"),
  phase: z.enum(["primary", "secondary", "resolved", "cancelled"]).describe("Market settlement phase"),
  claimable: z.boolean().describe("True when winning payout can be claimed on-chain"),
  claimed: z.boolean().describe("True when payout has already been claimed"),
  canClose: z.boolean().describe("True when active position can be exited before resolution"),
});

export const predictionPositionsCardSchema = z.object({
  type: z.literal("prediction_positions"),
  title: z.string().describe("Card heading, e.g. 'Prediction Positions'"),
  walletAddress: z.string().describe("Authenticated Solana wallet public key"),
  totalValueUsd: z.number().nonnegative().describe("Total USD value across open prediction positions"),
  totalPnlUsd: z.number().describe("Total PnL USD across prediction positions"),
  openCount: z.number().int().nonnegative().describe("Number of active/open positions"),
  claimableCount: z.number().int().nonnegative().describe("Number of claimable winning positions"),
  positions: z.array(predictionPositionItemSchema).max(20).describe("User prediction positions"),
});

export const perpPositionItemSchema = z.object({
  id: z.string().describe("Unique position row key"),
  symbol: z.string().describe("Perp base market symbol, e.g. 'SOL'"),
  side: z.enum(["long", "short"]).describe("Position direction"),
  sizeBase: z.number().positive().describe("Absolute base position size"),
  notionalUsd: z.number().nonnegative().describe("Position notional value in USD"),
  entryPrice: z.number().nonnegative().describe("Average entry price in USD"),
  markPrice: z.number().nonnegative().describe("Current Phoenix mark price in USD"),
  unrealizedPnlUsd: z.number().describe("Unrealized PnL in USD"),
  leverage: z.number().nullable().describe("Isolated leverage multiplier, or null"),
});

export const perpPositionsCardSchema = z.object({
  type: z.literal("perp_positions"),
  title: z.string().describe("Card heading, e.g. 'Phoenix Perp Positions'"),
  walletAddress: z.string().describe("Authenticated Solana wallet public key"),
  totalNotionalUsd: z.number().nonnegative().describe("Combined notional exposure in USD"),
  totalUnrealizedPnlUsd: z.number().describe("Combined unrealized PnL in USD"),
  openCount: z.number().int().nonnegative().describe("Open perp position count"),
  positions: z.array(perpPositionItemSchema).max(20).describe("Open Phoenix perpetual positions"),
});

export const studioFeesCardSchema = z.object({
  type: z.literal("studio_fees"),
  title: z.string().describe("Card heading, e.g. 'Jupiter Studio Creator Fees'"),
  mintAddress: z.string().nullable().describe("Launched token mint address, or null"),
  poolAddress: z.string().describe("Dynamic Bonding Curve pool address"),
  tokenName: z.string().nullable().describe("Token display name, or null"),
  tokenSymbol: z.string().nullable().describe("Token ticker symbol, or null"),
  quoteSymbol: z.string().describe("Fee quote token symbol, e.g. 'USDC' or 'SOL'"),
  unclaimedRaw: z.string().describe("Unclaimed quote fee amount in raw base units"),
  totalRaw: z.string().describe("Cumulative creator share quote fee in raw base units"),
  unclaimedUi: z.number().nonnegative().describe("Unclaimed creator fees in quote token units"),
  totalUi: z.number().nonnegative().describe("Cumulative creator fees in quote token units"),
  canClaim: z.boolean().describe("True when unclaimed creator fees exceed zero"),
  status: z.enum(["view", "ready"]).describe("Fee balance display or unsigned claim tx ready status"),
});

export const limitOrdersListItemSchema = z.object({
  orderId: z.string().describe("Jupiter Trigger V2 order UUID"),
  orderType: z.enum(["single", "oco", "otoco"]).describe("Price order variant"),
  orderState: z.string().describe("Trigger order state (open, pending_withdraw, etc.)"),
  inputSymbol: z.string().describe("Sold token ticker"),
  inputMint: z.string().describe("Sold token mint"),
  outputSymbol: z.string().describe("Bought token ticker"),
  outputMint: z.string().describe("Bought token mint"),
  remainingInputRaw: z.string().describe("Remaining base-unit input amount"),
  triggerCondition: z.enum(["above", "below"]).nullable().describe("Trigger condition, or null"),
  triggerPriceUsd: z.number().nullable().describe("Target trigger USD price, or null"),
  expiresAtMs: z.number().nullable().describe("Expiry epoch ms, or null"),
  fillPercent: z.number().nullable().describe("Fill progress ratio 0-1, or null"),
});

export const limitOrdersListCardSchema = z.object({
  type: z.literal("limit_orders_list"),
  title: z.string().describe("Card heading, e.g. 'Open Limit Orders'"),
  walletAddress: z.string().describe("Authenticated wallet public key"),
  openCount: z.number().int().nonnegative().describe("Number of active orders"),
  requiresTriggerAuth: z.boolean().describe("True when user needs one-time Jupiter Trigger sign-in"),
  orders: z.array(limitOrdersListItemSchema).max(20).describe("Active Jupiter Trigger V2 price orders"),
});

export const dcaOrdersListItemSchema = z.object({
  orderId: z.string().describe("Jupiter Trigger V2 DCA UUID"),
  dcaMode: z.enum(["time_based", "price_conditional"]).describe("DCA schedule mode"),
  inputSymbol: z.string().describe("Sold token ticker"),
  inputMint: z.string().describe("Sold token mint"),
  outputSymbol: z.string().describe("Bought token ticker"),
  outputMint: z.string().describe("Bought token mint"),
  inputAmountInitialRaw: z.string().describe("Initial deposit in smallest units"),
  amountPerRoundRaw: z.string().describe("Input spent per round in smallest units"),
  frequencyLabel: z.string().describe("Formatted interval label"),
  roundsFilled: z.number().int().nonnegative().describe("Completed rounds"),
  totalRounds: z.number().int().positive().describe("Total planned rounds"),
  fillPercent: z.number().min(0).max(1).describe("Completion ratio 0-1"),
  nextFillAt: z.string().nullable().describe("ISO timestamp for next round, or null"),
  displayState: z.string().describe("DCA state label"),
});

export const dcaOrdersListCardSchema = z.object({
  type: z.literal("dca_orders_list"),
  title: z.string().describe("Card heading, e.g. 'Active DCA Schedules'"),
  walletAddress: z.string().describe("Authenticated wallet public key"),
  activeCount: z.number().int().nonnegative().describe("Number of active DCA schedules"),
  requiresTriggerAuth: z.boolean().describe("True when user needs one-time Jupiter Trigger sign-in"),
  orders: z.array(dcaOrdersListItemSchema).max(20).describe("Active Jupiter Trigger V2 DCA orders"),
});

export const yieldOpportunityCardItemSchema = z.object({
  id: z.string().describe("Yield.xyz opportunity identifier, e.g. 'solana-sol-native-multivalidator-staking'"),
  name: z.string().describe("Human-readable yield title"),
  providerId: z.string().describe("Protocol or provider identifier"),
  mechanicsType: z
    .enum(["staking", "restaking", "lending", "vault", "liquid-staking", "other"])
    .describe("Yield category"),
  apyPct: z.number().describe("Annualized yield percentage (e.g. 7.2 for 7.2%)"),
  rateType: z.string().describe("APY or APR label"),
  tvlUsd: z.number().nullable().describe("Total Value Locked in USD, or null"),
  tokenSymbol: z.string().describe("Deposit token symbol"),
  tokenAddress: z.string().describe("Deposit token mint address"),
  tokenLogoUri: z.string().nullable().describe("Deposit token HTTPS icon URL, or null"),
  logoUri: z.string().nullable().describe("Protocol HTTPS logo URL, or null"),
  canEnter: z.boolean().describe("Whether deposits are open"),
  requiresValidatorSelection: z.boolean().describe("Whether validator selection is required"),
  cooldownDays: z.number().nullable().describe("Unstaking cooldown days, or null"),
  defaultValidatorAddress: z.string().nullable().optional().describe("Pre-resolved preferred validator address if known"),
});

export const yieldOpportunitiesCardSchema = z.object({
  type: z.literal("yield_opportunities"),
  title: z.string().describe("Card heading, e.g. 'Solana Yield & Staking'"),
  subtitle: z.string().nullable().describe("Optional filter context subtitle, or null"),
  opportunities: z.array(yieldOpportunityCardItemSchema).max(12).describe("Top Solana staking and earn yields"),
});

export const yieldPositionPendingActionSchema = z.object({
  intent: z.string().describe("Pending action intent"),
  type: z.string().describe("Pending action identifier such as WITHDRAW or CLAIM_REWARDS"),
  passthrough: z.string().describe("Yield.xyz passthrough cursor for POST /v1/actions/manage"),
  amount: z.string().nullable().describe("Claimable or withdrawable token amount, or null"),
});

export const yieldPositionCardItemSchema = z.object({
  yieldId: z.string().describe("Yield.xyz opportunity ID"),
  yieldName: z.string().describe("Human-readable yield title"),
  providerId: z.string().describe("Protocol identifier"),
  balanceType: z.string().describe("Position state: active, entering, exiting, withdrawable, claimable, or locked"),
  amount: z.string().describe("Human-readable token balance amount"),
  amountUsd: z.number().nullable().describe("Current USD value, or null"),
  apyPct: z.number().nullable().describe("Estimated APY/APR percentage, or null"),
  isEarning: z.boolean().describe("True while actively earning rewards"),
  availableDate: z.string().nullable().describe("Estimated unlock ISO date when exiting, or null"),
  tokenSymbol: z.string().describe("Asset ticker symbol"),
  tokenLogoUri: z.string().nullable().describe("Asset HTTPS icon URL, or null"),
  validatorAddress: z.string().nullable().describe("Delegated validator address, or null"),
  validatorName: z.string().nullable().describe("Delegated validator display name, or null"),
  pendingActions: z.array(yieldPositionPendingActionSchema).max(6).describe("Executable claim/withdraw actions"),
});

export const yieldPositionsCardSchema = z.object({
  type: z.literal("yield_positions"),
  title: z.string().describe("Card heading, e.g. 'Your Solana Yield Positions'"),
  walletAddress: z.string().describe("Authenticated Solana wallet public key"),
  totalUsd: z.number().nonnegative().describe("Total USD value across active/exiting yield positions"),
  positions: z.array(yieldPositionCardItemSchema).max(25).describe("User staking and DeFi yield positions"),
});

export const txExecutedCardSchema = z.object({
  type: z.literal("tx_executed"),
  actionKind: z
    .enum(["swap", "transfer", "withdraw", "stake", "order"])
    .describe("Category of on-chain execution performed by the autonomous agent or user"),
  title: z.string().describe("Concise headline, e.g. 'Agent Swap Executed'"),
  txSignature: z.string().describe("Solana Base58 transaction signature"),
  status: z.enum(["confirmed", "submitted", "failed"]).describe("Transaction broadcast status"),
  inputSymbol: z.string().nullable().describe("Input token ticker, or null"),
  inputAmount: z.string().nullable().describe("Input human-readable amount, or null"),
  outputSymbol: z.string().nullable().describe("Output token ticker, or null"),
  outputAmount: z.string().nullable().describe("Output human-readable amount, or null"),
  valueUsd: z.number().nullable().describe("Approximate USD value transacted, or null"),
  slippageBps: z.number().int().nullable().describe("Applied slippage tolerance in bps, or null"),
  protocol: z.string().nullable().describe("Execution venue, e.g. 'Jupiter Swap v2' or 'Solana SPL'"),
  solscanUrl: z.string().nullable().describe("HTTPS Solscan link for this signature, or null"),
  executedAt: z.string().describe("ISO 8601 execution timestamp"),
});

export const agentResearchSourceSchema = z.object({
  label: z.string().describe("Source label, e.g. 'CoinGecko Onchain' or '@otaku_finance'"),
  url: z.string().nullable().describe("HTTPS reference URL, or null"),
});

export const agentResearchCardSchema = z.object({
  type: z.literal("agent_research"),
  title: z.string().describe("Research brief heading"),
  topic: z.string().describe("Subject analyzed, e.g. 'SOL Momentum & Whale Flows'"),
  sentiment: z.enum(["bullish", "bearish", "neutral", "caution"]).describe("Overall signal posture"),
  confidence: z.enum(["high", "medium", "low"]).describe("Evidence confidence level"),
  summary: z.string().describe("2-4 sentence executive thesis grounded in tool data"),
  keyFindings: z.array(z.string()).max(6).describe("Concrete data-backed observations"),
  risks: z.array(z.string()).max(5).describe("Key risks or invalidation conditions"),
  referencedMints: z.array(z.string()).max(6).describe("Referenced Solana token mints"),
  sources: z.array(agentResearchSourceSchema).max(5).describe("Data sources consulted"),
});

export const agentWalletInfoCardSchema = z.object({
  type: z.literal("agent_wallet_info"),
  agentName: z.string().describe("Deployed autonomous agent name"),
  walletAddress: z.string().describe("Agent's Coinbase CDP Solana public key"),
  status: z.enum(["deploying", "active", "stopped", "failed"]).describe("Agent lifecycle status"),
  totalValueUsd: z.number().nonnegative().describe("Total USD value held in the agent CDP wallet"),
  solBalance: z.number().nonnegative().describe("Native SOL balance in the agent CDP wallet"),
  holdings: z.array(walletHoldingSchema).max(12).describe("Top token balances held by this agent"),
  watchedWallets: z.array(z.string()).max(10).describe("Monitored Solana wallet addresses"),
  watchedTwitter: z.array(z.string()).max(10).describe("Monitored X handles"),
  lastActiveAt: z.string().nullable().describe("ISO timestamp of last agent evaluation, or null"),
});

export const agentAlertCardSchema = z.object({
  type: z.literal("agent_alert"),
  severity: z.enum(["info", "opportunity", "warning", "critical"]).describe("Alert urgency level"),
  title: z.string().describe("Alert headline"),
  summary: z.string().describe("Concise explanation of why the alert fired"),
  triggerSource: z
    .enum(["wallet_activity", "twitter_post", "market_move", "user_prompt", "boot"])
    .describe("Signal source that triggered this alert"),
  recommendedAction: z.string().nullable().describe("Suggested follow-up action, or null"),
  txSignature: z.string().nullable().describe("Related Solana transaction signature, or null"),
});

export const otakuCardSchema = z.union([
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
  transactionReceiptCardSchema,
  pnlOverviewCardSchema,
  tokenLaunchCardSchema,
  socialFeedCardSchema,
  tweetCardSchema,
  limitOrderCardSchema,
  dcaScheduleCardSchema,
  tokenCleanupCardSchema,
  predictionPositionsCardSchema,
  perpPositionsCardSchema,
  studioFeesCardSchema,
  limitOrdersListCardSchema,
  dcaOrdersListCardSchema,
  yieldOpportunitiesCardSchema,
  yieldPositionsCardSchema,
  txExecutedCardSchema,
  agentResearchCardSchema,
  agentWalletInfoCardSchema,
  agentAlertCardSchema,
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
  readonly audit: "pass" | "warn" | "fail" | null;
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

export type TokenListCardContract = z.infer<typeof tokenListCardSchema>;

export type TransactionReceiptCardContract = z.infer<typeof transactionReceiptCardSchema>;

export type PnlPositionItemContract = z.infer<typeof pnlPositionItemSchema>;

export type PnlOverviewCardContract = z.infer<typeof pnlOverviewCardSchema>;

export type TokenLaunchCardContract = z.infer<typeof tokenLaunchCardSchema>;

export type SocialFeedCardContract = z.infer<typeof socialFeedCardSchema>;

export type TweetCardContract = z.infer<typeof tweetCardSchema>;

export type LimitOrderCardContract = z.infer<typeof limitOrderCardSchema>;

export type DcaScheduleCardContract = z.infer<typeof dcaScheduleCardSchema>;

export type TokenCleanupCardContract = z.infer<typeof tokenCleanupCardSchema>;

export type PredictionPositionItemContract = z.infer<typeof predictionPositionItemSchema>;

export type PredictionPositionsCardContract = z.infer<typeof predictionPositionsCardSchema>;

export type PerpPositionItemContract = z.infer<typeof perpPositionItemSchema>;

export type PerpPositionsCardContract = z.infer<typeof perpPositionsCardSchema>;

export type StudioFeesCardContract = z.infer<typeof studioFeesCardSchema>;

export type LimitOrdersListCardContract = z.infer<typeof limitOrdersListCardSchema>;

export type DcaOrdersListCardContract = z.infer<typeof dcaOrdersListCardSchema>;

export type YieldOpportunityCardItemContract = z.infer<typeof yieldOpportunityCardItemSchema>;

export type YieldOpportunitiesCardContract = z.infer<typeof yieldOpportunitiesCardSchema>;

export type YieldPositionPendingActionContract = z.infer<typeof yieldPositionPendingActionSchema>;

export type YieldPositionCardItemContract = z.infer<typeof yieldPositionCardItemSchema>;

export type YieldPositionsCardContract = z.infer<typeof yieldPositionsCardSchema>;

export type TxExecutedCardContract = z.infer<typeof txExecutedCardSchema>;

export type AgentResearchCardContract = z.infer<typeof agentResearchCardSchema>;

export type AgentWalletInfoCardContract = z.infer<typeof agentWalletInfoCardSchema>;

export type AgentAlertCardContract = z.infer<typeof agentAlertCardSchema>;

export const incomingChatPartSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("text"),
    text: z.string().max(16_000),
  }),
  z.object({
    type: z.literal("file"),
    mediaType: z.string().min(3).max(120),
    filename: z.string().max(256).optional(),
    url: z.string().min(1).max(1_500_000),
  }),
]);

export const assistantTxProposalSchema = z.object({
  id: z.string().trim().min(1).max(128),
  kind: z.enum([
    "swap",
    "transfer",
    "perp_order",
    "perp_close",
    "predict_order",
    "predict_close",
    "predict_claim",
    "token_launch",
    "token_cleanup",
    "studio_claim_fee",
    "limit_order_create",
    "limit_order_cancel",
    "dca_order_create",
    "dca_order_cancel",
    "yield_enter",
    "yield_exit",
    "yield_manage",
    "transaction",
  ]),
  transactionBase64: z
    .string()
    .trim()
    .min(32)
    .max(16_384)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/u),
  advisoryTitle: z.string().trim().max(120).optional(),
  submitMode: z
    .enum([
      "rpc",
      "jupiter_studio",
      "jupiter_prediction",
      "jupiter_trigger_create_price",
      "jupiter_trigger_cancel_price",
      "jupiter_trigger_create_dca",
      "jupiter_trigger_cancel_dca",
      "yield_xyz_rpc",
    ])
    .optional(),
  studioMeta: z
    .object({
      mint: z.string().trim().min(32).max(44),
      content: z.string().trim().max(500).optional(),
    })
    .optional(),
  predictionMeta: z
    .object({
      executionContext: jsonObjectSchema,
    })
    .optional(),
  triggerMeta: z
    .object({
      requestId: z.string().trim().min(1).max(128),
      orderId: z.string().trim().min(1).max(128).optional(),
    })
    .optional(),
  yieldMeta: z
    .object({
      transactionId: z.string().trim().min(1).max(128),
      actionId: z.string().trim().min(1).max(128),
      yieldId: z.string().trim().min(1).max(128),
      stepIndex: z.number().int().min(0),
      totalSteps: z.number().int().min(1),
    })
    .optional(),
});

export type AssistantTxProposal = z.infer<typeof assistantTxProposalSchema>;

export const incomingChatMessageSchema = z.object({
  id: z.string().trim().min(1).max(128).optional(),
  role: z.enum(["user", "assistant", "system"]),
  content: z.string().max(16_000).optional(),
  parts: z.array(jsonValueSchema).max(32).optional(),
});

export type IncomingChatMessage = z.infer<typeof incomingChatMessageSchema>;
