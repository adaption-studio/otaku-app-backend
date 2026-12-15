# Otaku AI Structured Output & Tool Cards Specification (`tools-output.md`)

> **Authoritative Research & Implementation Blueprint** compiled from `otaku-web` (`C:\Users\NCC\Documents\otaku-web\src`), `otaku-mobile` (`C:\Users\NCC\Documents\otaku-mobile`), and `otaku-new-backend` (`C:\Users\NCC\Documents\otaku-new-backend\src`), tailored for **`otaku-serverless`** (Pure Bun) + **`otaku-mobile-seeker`** (React Native / Expo).

---

## 1. Executive Summary & Architectural Comparison

Across the legacy Otaku repositories, two structured-output patterns evolved:

| Dimension | Legacy `otaku-mobile` (Sensei v1) | Legacy `otaku-web` (Web AI v2) | Target `otaku-serverless` + `otaku-mobile-seeker` (Unified v3) |
| :--- | :--- | :--- | :--- |
| **Top-level Envelope** | `{ type: "chat" \| "token_info" \| "token_list", content, token?, tokens? }` | `{ content: string, card: WebCard }` (`z.discriminatedUnion("type", [...])`) | `{ content: string, card: OtakuCard }` (strict discriminated union, shared across `/api/v1/chat` & `/api/v1/ai/voice`) |
| **Card Variants** | 3 (`chat`, `token_info`, `token_list`) | 19 backend + 2 frontend-only = **21 total** | **16 active non-custodial cards** (including `token_overview`, `token_list`, `token_comparison`, `token_launch`, `swap_preview`, `prediction_market`, `perp_market`, `wallet_preview`, `portfolio_snapshot`, `wallet_tx_history`, `pnl_overview`, `nft_item`, `nft_collection`, `transaction_receipt`, `social_feed`, `tweet`, plus `conversation`) |
| **Streaming UX** | Character scanner `extractPartialContentField` + `TokenInfoCard`/`TokenListCard` on completion + synthetic tool fallback | `extractStreamingContent` (`readJsonString`) + live `data-*` card merge + `AiLoadingIndicator` | Live `readJsonString` partial-content streaming (zero raw JSON flash) + tool progress pills + synthetic fallback from tool outputs |
| **Non-Custodial Boundary** | Token "Get" opens `/swap` | Inline Swap/Limit Order APIs + Agent deploy approval | **100% Non-Custodial**: Cards prepare quotes/unsigned payloads or prefill native wallet screens (`/swap`, `/token/[mint]`, `/predict/[id]`, `/perp/[market]`) — all signing stays in hardware Seed Vault / TEE. Autonomous agent deployment (`agent_summary`, `task_alert`) is **excluded** per `AGENTS.md`. |

---

## 2. Unified Top-Level Structured Output Contract

Every AI response from `POST /api/v1/chat` (via Vercel AI SDK `streamText` + `Output.object()`) and structured tool responses in `GET /api/v1/ai/voice` emit:

```ts
export const otakuChatResponseSchema = z.object({
  content: z
    .string()
    .describe("Primary user-facing Markdown response (concise insight, explanation, or summary)."),
  card: otakuCardSchema.describe(
    "Structured UI card rendered alongside the Markdown narrative. Use { type: 'conversation' } when no visual card is needed.",
  ),
});
```

### Design Invariants
1. **Always include `content`**: Every turn has readable Markdown text so Voice TTS, screen readers, chat history previews, and fallback clients always work cleanly.
2. **Discriminated Union on `card.type`**: Zero `any`, zero `unknown`, zero open dictionaries (`Record<string, unknown>`). Every card variant has an explicit Zod schema.
3. **Never Trust Client-Supplied Wallet Ownership (OWASP A01)**: All wallet-scoped cards (`portfolio_snapshot`, `wallet_tx_history`, `pnl_overview`, `swap_preview`) derive the authenticated wallet from verified JWT claims unless the user explicitly asks to inspect an external public address (`wallet_preview`).
4. **Tool-Output Fallback Enrichment**: If the LLM completes a tool call (e.g., `getTokenDetails`, `searchTokens`, `getMarketData`, `analyzeWallet`, `getWalletTransactionHistory`, `getNftCollection`) but emits `card.type === "conversation"`, the client/backend synthesizes the matching structured card automatically from the tool output so rich UI is never lost.

---

## 3. Complete Inventory of All 21 Structured Card Types

Below is the **complete, field-by-field catalog** researched from `otaku-web`, `otaku-mobile`, and `otaku-new-backend`, plus mobile-native Solana Seeker extensions (`prediction_market`, `perp_market`).

### Summary Matrix

| # | `card.type` | Source Repo(s) | Status for `otaku-serverless` + `otaku-mobile-seeker` | Primary Tool(s) |
| :-: | :--- | :--- | :--- | :--- |
| 0 | `conversation` | Web + Mobile (`chat`) | **Include (Core)** | General chat / memory |
| 1 | `token_overview` | Web (`token_overview`) + Mobile (`token_info`) | **Include (Core)** | `getTokenDetails`, `checkTokenSafety` |
| 2 | `token_list` | Web + Mobile | **Include (Core)** | `getMarketData`, `searchTokens` |
| 3 | `token_comparison` | Web | **Include (Core)** | `getTokenDetails` (×2) |
| 4 | `token_launch` | Web (frontend-only) | **Include (Phase 2 — Non-Custodial Launch Preview)** | `previewTokenLaunch` / model-assembled |
| 5 | `swap_preview` | Web | **Include (Core — Non-Custodial Quote Card)** | `quoteSwap` (Jupiter v2) |
| 6 | `transaction_receipt` | Web | **Include (Core)** | Swap / Transfer / Predict / Perp confirmation |
| 7 | `wallet_preview` | Web | **Include (Core)** | `analyzeWallet` |
| 8 | `portfolio_snapshot` | Web | **Include (Core)** | `analyzeWallet` (authenticated user) |
| 9 | `wallet_tx_history` | Web | **Include (Core)** | `getWalletTransactionHistory` |
| 10 | `pnl_overview` | Web | **Include (Phase 2)** | `getTokenPnl` |
| 11 | `nft_collection` | Web | **Include (Core)** | `getNftCollection` |
| 12 | `nft_item` | Web | **Include (Core)** | `analyzeWallet` (NFT holdings) / `getNftCollection` |
| 13 | `prediction_market` | New (Seeker Native) | **Include (Core — Native Predict Tab)** | `searchPredictionMarkets` (Jupiter / Polymarket) |
| 14 | `perp_market` | New (Seeker Native) | **Include (Core — Native Perps Tab)** | `getPerpMarket` (Phoenix Trade) |
| 15 | `social_feed` | Web | **Include (Phase 2)** | `getLatestCryptoNews` / `getSolanaKolPosts` |
| 16 | `tweet` | Web | **Include (Phase 2)** | `searchTwitter` |
| 17 | `dca_schedule` | Web | **Optional / Phase 3** | Jupiter DCA (non-custodial unsigned tx) |
| 18 | `limit_order` | Web | **Optional / Phase 3** | Jupiter Trigger / Limit Order |
| 19 | `bags_token` | Web (frontend-only) | **Optional / Phase 3** | Bags.fm fee-claim metadata |
| 20 | `agent_summary` | Web | **Excluded** (`AGENTS.md` §1 excludes `/api/v1/agents*`) | — |
| 21 | `task_alert` | Web | **Excluded** (Autonomous tasks/alerts outside scope; use Push Alerts instead) | — |

---

## 4. Detailed Card-by-Card Schemas, Layouts & Interactions

### 4.1 `conversation`
```ts
z.object({ type: z.literal("conversation") })
```
- **Render**: No card; render `content` directly via `MarkdownRenderer` on bare background.

---

### 4.2 `token_overview` *(Merges Web `TokenOverviewCard` + Mobile `TokenInfoCard`)*

#### Schema
```ts
export const securityLevelSchema = z.enum([
  "verified", // Gold seal: Verified crypto token
  "healthy",  // Green: Healthy trust
  "fair",     // White/Neutral: Fair trust
  "low",      // Amber: Low trust
  "whale",    // Blue: Whale activity detected
  "rug",      // Red: High risk / possible rug
]);

export const chartPointSchema = z.object({
  time: z.number().describe("Unix timestamp in seconds"),
  value: z.number().describe("Price in USD"),
});

export const tokenOverviewCardSchema = z.object({
  type: z.literal("token_overview"),
  name: z.string(),
  ticker: z.string(),
  mintAddress: z.string(),
  logoUrl: z.string().nullable(),
  priceUsd: z.number().nullable(),
  priceChange24h: z.number().nullable(),
  isVerified: z.boolean().nullable(),
  securityLevel: securityLevelSchema.nullable(),
  securityLabel: z.string().nullable(),
  alert: z.string().nullable(),
  description: z.string().nullable(),
  aiReview: z.string().nullable(),
  stats: z.object({
    marketCapUsd: z.number().nullable(),
    liquidityUsd: z.number().nullable(),
    volume24hUsd: z.number().nullable(),
    dexPaid: z.string().nullable(),
    insidersPct: z.string().nullable(),
    devHoldingsPct: z.string().nullable(),
    top10HoldersPct: z.string().nullable(),
    holderCount: z.string().nullable(),
    audit: z.enum(["pass", "warn", "fail"]).nullable(),
  }),
  links: z.object({
    websiteUrl: z.string().nullable(),
    twitterUrl: z.string().nullable(),
    telegramUrl: z.string().nullable(),
  }),
  chartData: z.array(chartPointSchema).nullable(),
});
```

#### Mobile UI Layout (`otaku-mobile-seeker`)
1. **Header Row**:
   - 36×36 circular `expo-image` logo (`logoUrl` with gradient initial fallback), `name` + `$TICKER`, verified badge if `isVerified`.
   - Right: formatted price (currency-aware via `useCurrency()`) + green/red `priceChange24h` pill.
   - **SecurityBadge Pill**: color-coded (`verified` `#FFCC00`, `healthy` `#27C840`, `fair` `#E5E5EA`, `low` `#FEBC2F`, `whale` `#0088FF`, `rug` `#FF4245`).
2. **Inline Skia Sparkline / Chart**:
   - Renders `chartData` (or fetches via `tokenRepository.getChart(mintAddress)`) using our existing `@shopify/react-native-skia` chart with glowing tip dot.
3. **3×3 Stats Grid** (`#252525` `AppSquircle` pills, `"N/A"` fallback):
   - Row 1: `MCap` | `Liq` | `24h Vol`
   - Row 2: `Dex` | `Insiders` | `Dev`
   - Row 3: `Top 10` | `Holders` | `Audit` (`Pass` green / `Warn` amber / `Fail` red)
4. **Optional Description & Quick AI Review** (collapsible 3-line preview with "See more").
5. **Action Footer Row**:
   - Circular icon buttons: Solscan (`https://solscan.io/token/${mintAddress}`), Website, X, Telegram, Bookmark toggle (`tokenBookmarksService.toggleBookmark(mintAddress)`).
   - **Secondary CTA**: `"Details"` → `router.push('/(app)/token/' + mintAddress)`
   - **Primary Red CTA (`#FF4245`)**: `"Swap / Get"` → `router.push({ pathname: '/(app)/swap', params: { outputMint: mintAddress } })`

---

### 4.3 `token_list` *(Merges Web `TokenListCard` + Mobile `TokenListCard`)*

#### Schema
```ts
export const tokenListItemSchema = z.object({
  name: z.string(),
  ticker: z.string(),
  mintAddress: z.string(),
  logoUrl: z.string().nullable(),
  priceUsd: z.number().nullable(),
  priceChange24h: z.number().nullable(),
  marketCapUsd: z.number().nullable(),
  volume24hUsd: z.number().nullable(),
  timeframe: z.string().nullable(), // e.g. "24h", "1h"
  isVerified: z.boolean().nullable(),
});

export const tokenListCardSchema = z.object({
  type: z.literal("token_list"),
  title: z.string(), // e.g. "Trending Solana Tokens (24H)"
  category: z.string().nullable(),
  tokens: z.array(tokenListItemSchema).min(1).max(20),
});
```

#### Mobile UI Layout & Interactions
- Renders title header + vertical stack of our existing `DiscoverTokenListItem`-styled rows inside an `AppSquircle` container:
  - Left: 40×40 circular token logo, truncated name + `$TICKER`, MCap (`#FEBC2F`) & Vol pills.
  - Right: currency-formatted price + green/red 24h % change.
- **Tap Row**: Opens `router.push('/(app)/token/' + item.mintAddress)` (full token details).
- **Quick "Ask" Pill / Long-Press**: Attaches token as a context chip above `ChatInputBar` (`[CONTEXT:{"mint":...,"name":...,"ticker":...}]`) for immediate follow-up questions.

---

### 4.4 `token_comparison` *(From `otaku-web/src/components/chat-cards/TokenComparisonCard.tsx`)*

#### Schema
```ts
export const comparedTokenSchema = z.object({
  name: z.string(),
  ticker: z.string(),
  mintAddress: z.string(),
  logoUrl: z.string().nullable(),
  priceUsd: z.number().nullable(),
  priceChange24h: z.number().nullable(),
  marketCapUsd: z.number().nullable(),
  volume24hUsd: z.number().nullable(),
  liquidityUsd: z.number().nullable(),
  holderCount: z.string().nullable(),
  audit: z.enum(["pass", "warn", "fail"]).nullable(),
});

export const tokenComparisonCardSchema = z.object({
  type: z.literal("token_comparison"),
  tokenA: comparedTokenSchema,
  tokenB: comparedTokenSchema,
  winnerTicker: z.string().nullable(),
  verdict: z.string().describe("1-2 sentence head-to-head comparison verdict"),
});
```

#### Mobile UI Layout & Interactions
1. **Header**: `"Token Comparison"` + `$A vs $B` pill + green `Leader: $WINNER` pill (when `winnerTicker` is non-null).
2. **2-Column Side-by-Side Hero Cards**: Each shows circular logo, `$TICKER`, 24h change %, price, and MCap.
3. **Metrics Comparison Table**: Rows for `24h Volume`, `Liquidity`, `Holders`, and `Safety Audit` (highlighting the stronger value in green).
4. **Verdict Box**: Concise `verdict` narrative.
5. **Dual CTAs**:
   - `Trade $${tokenA.ticker}` (neutral `#28292E`) → opens `/swap` with `outputMint: tokenA.mintAddress`
   - `Trade $${tokenB.ticker}` (brand red `#FF4245`) → opens `/swap` with `outputMint: tokenB.mintAddress`
   - Tapping either token hero card opens `/(app)/token/[mintAddress]`.

---

### 4.5 `token_launch` *(From `otaku-web/src/components/chat-cards/TokenLaunchCard.tsx`)*

#### Schema
```ts
export const tokenLaunchCardSchema = z.object({
  type: z.literal("token_launch"),
  platform: z.enum(["pump", "bags", "bonk"]),
  tokenName: z.string(),
  ticker: z.string(),
  description: z.string(),
  imageUrl: z.string().nullable(),
  twitterUrl: z.string().nullable(),
  telegramUrl: z.string().nullable(),
  websiteUrl: z.string().nullable(),
  initialDevBuySol: z.number().nullable(),
  totalSupply: z.string().nullable(),      // e.g. "1,000,000,000"
  estimatedFeeSol: z.string().nullable(),  // e.g. "~0.02 SOL"
});
```

#### Mobile UI Layout & Interactions
1. **Header**: `"Launch Token on Solana"` + platform selector pills (`Pump.fun` / `Bags.fm` / `LetsBonk`).
2. **Summary / Metadata Toggle**:
   - **Summary View**: Token avatar/initials, Name + `$TICKER`, supply pill (`1B Supply`), curve badge (`Bonding Curve` / `Fee Share`), description, social status chips (`X`, `Telegram`, `Website`), and **Initial Dev Buy** preset pills (`0.1`, `0.5`, `1.0`, `2.0 SOL`).
   - **Edit Metadata View**: Inline editable fields for `tokenName`, `ticker`, `description`, `twitterUrl`, `telegramUrl`, `websiteUrl`.
3. **2×2 Specs Grid**: `Network Fee (~0.02 SOL)` | `Platform` | `Initial Buy` | `MEV Protection (Jito)`.
4. **Non-Custodial CTA**:
   - `Edit Metadata` toggle + red `Review & Deploy` button (routes to non-custodial unsigned transaction build + Seed Vault biometric confirmation, never server-side signing).

---

### 4.6 `swap_preview` *(From `otaku-web/src/components/chat-cards/SwapPreviewCard.tsx`)*

#### Schema
```ts
export const swapPreviewCardSchema = z.object({
  type: z.literal("swap_preview"),
  inputMint: z.string(),
  inputSymbol: z.string(),
  inputLogoUrl: z.string().nullable(),
  inputAmount: z.string(),
  outputMint: z.string(),
  outputSymbol: z.string(),
  outputLogoUrl: z.string().nullable(),
  estimatedOutputAmount: z.string(),
  rateLabel: z.string().nullable(),       // e.g. "1 SOL ≈ 184.20 USDC"
  slippageBps: z.number(),                // e.g. 50 (0.5%)
  priceImpactPct: z.string().nullable(),
  networkFeeLabel: z.string().nullable(), // e.g. "~0.00005 SOL"
  routeLabel: z.string().nullable(),      // e.g. "Jupiter Ultra v2"
});
```

#### Mobile UI Layout & Interactions
- Header `"Swap Preview"` + `$IN → $OUT` pill + green `"Best Route: Jupiter"` pill.
- Stacked `You Pay` / `You Receive` (`#27C840`) boxes with circular swap divider.
- 2×2 details grid: `Rate`, `Slippage`, `Network Fee`, `Price Impact`.
- **CTAs**:
  - `Edit in Swap` → navigates to `/(app)/swap` prefilled with `{ inputMint, outputMint, amount: inputAmount }`.
  - `Confirm Swap` (green `#27C840`) → refreshes live quote via `POST /api/v1/swap/quote`, builds unsigned tx via `POST /api/v1/swap/build`, prompts biometric Seed Vault signing, executes via `POST /api/v1/swap/execute`, and swaps the footer into an inline `transaction_receipt` banner with Solscan link.

---

### 4.7 `transaction_receipt` *(From `otaku-web/src/components/chat-cards/TransactionReceiptCard.tsx`)*

#### Schema
```ts
export const transactionReceiptCardSchema = z.object({
  type: z.literal("transaction_receipt"),
  action: z.string(), // e.g. "Swapped 1.5 SOL → 276.4 USDC"
  amountLabel: z.string(),
  status: z.enum(["confirmed", "pending", "failed"]),
  timestampIso: z.string(),
  signature: z.string(),
  explorerUrl: z.string(),
});
```

#### Mobile UI Layout
- Status dot pill (`confirmed` `#27C840`, `pending` `#FFCC00`, `failed` `#FF4245`) + relative timestamp.
- Action summary + bold colored amount + full-width `"View on Solscan"` external link button.

---

### 4.8 `portfolio_snapshot` & `wallet_preview` *(From `PortfolioSnapshotCard.tsx` & `WalletPreviewCard.tsx`)*

#### Schemas
```ts
export const portfolioAllocationSchema = z.object({
  symbol: z.string(),
  mintAddress: z.string(),
  percentage: z.number(),
  valueUsd: z.number(),
  color: z.string(),
});

export const portfolioSnapshotCardSchema = z.object({
  type: z.literal("portfolio_snapshot"),
  totalValueUsd: z.number(),
  change24hPct: z.number().nullable(),
  allocations: z.array(portfolioAllocationSchema),
  topMovers: z.array(z.object({
    symbol: z.string(),
    mintAddress: z.string(),
    change24hPct: z.number(),
  })),
});

export const walletPreviewCardSchema = z.object({
  type: z.literal("wallet_preview"),
  address: z.string(),
  domainName: z.string().nullable(), // e.g. "toly.sol"
  totalValueUsd: z.number(),
  solBalance: z.number(),
  holdings: z.array(z.object({
    symbol: z.string(),
    mintAddress: z.string(),
    logoUrl: z.string().nullable(),
    amount: z.string(),
    valueUsd: z.number(),
  })),
  recentActivity: z.array(z.object({
    type: z.enum(["buy", "sell", "transfer", "swap", "other"]),
    description: z.string(),
    timeAgo: z.string(),
    signature: z.string().nullable(),
  })),
});
```

#### Mobile UI Layout & Interactions
- **`portfolio_snapshot`**: Net worth hero (in user's selected currency), 24h change badge, multi-segment horizontal allocation bar + colored legend, and 2-column Top Movers strip. Tapping any token opens `/(app)/token/[mintAddress]`.
- **`wallet_preview`**: Truncated address / `.sol` domain pill with copy-to-clipboard button, Net Worth hero, Top Holdings rows, and Recent Activity rows (`↓` green buy, `↑` red sell, `↔` blue transfer). Tapping an activity row opens Solscan tx.

---

### 4.9 `wallet_tx_history` *(From `WalletTxHistoryCard.tsx`)*

#### Schema
```ts
export const walletTxHistoryCardSchema = z.object({
  type: z.literal("wallet_tx_history"),
  walletAddress: z.string(),
  transactions: z.array(z.object({
    signature: z.string(),
    txType: z.string(), // "SWAP", "TRANSFER", "NFT_SALE", etc.
    description: z.string(),
    timestamp: z.number(),
    inputSymbol: z.string().nullable(),
    inputAmount: z.string().nullable(),
    outputSymbol: z.string().nullable(),
    outputAmount: z.string().nullable(),
    status: z.enum(["confirmed", "failed"]),
  })),
});
```
- **Mobile UI**: Header `"Recent Transactions"` + short wallet pill + stacked clickable cards opening `https://solscan.io/tx/${signature}` with colored type badges (`SWAP` green, `TRANSFER` blue) and `-in` / `+out` amounts.

---

### 4.10 `pnl_overview` *(From `PnlOverviewCard.tsx`)*

#### Schema
```ts
export const pnlOverviewCardSchema = z.object({
  type: z.literal("pnl_overview"),
  walletAddress: z.string(),
  entries: z.array(z.object({
    symbol: z.string(),
    name: z.string(),
    mintAddress: z.string(),
    logoUrl: z.string().nullable(),
    valueUsd: z.number(),
    totalInvestedUsd: z.number().nullable(),
    entryPriceUsd: z.number().nullable(),
    totalPnlUsd: z.number(),
    totalPnlPct: z.number(),
  })),
});
```
- **Mobile UI**: Stacked token PnL cards showing icon, `$SYMBOL`, green/red PnL `$` and `%`, and 3-column `Value | Invested | Entry` footer. Tapping navigates to `/(app)/token/[mintAddress]`.

---

### 4.11 `nft_collection` & `nft_item` *(From `NftCollectionCard.tsx` & `NftItemCard.tsx`)*

#### Schemas
```ts
export const nftCollectionCardSchema = z.object({
  type: z.literal("nft_collection"),
  name: z.string(),
  collectionSlug: z.string().nullable(),
  bannerUrl: z.string().nullable(),
  iconUrl: z.string().nullable(),
  floorPriceSol: z.number().nullable(),
  floorPriceUsd: z.number().nullable(),
  floorChange24hPct: z.number().nullable(),
  volume24hUsd: z.number().nullable(),
  listedCount: z.number().nullable(),
  totalSupply: z.number().nullable(),
});

export const nftItemCardSchema = z.object({
  type: z.literal("nft_item"),
  name: z.string(),
  collectionName: z.string(),
  imageUrl: z.string().nullable(),
  collectionIconUrl: z.string().nullable(),
  mintAddress: z.string(),
  floorPriceSol: z.number().nullable(),
  floorPriceUsd: z.number().nullable(),
});
```
- **Mobile UI**:
  - `nft_collection`: Banner + overlapping 44px circular avatar, Floor Price pill (SOL + USD), 2×2 stats grid (`Supply`, `24h Vol`, `Listed`, `24h Floor Δ`), CTA `"View on Magic Eden"`.
  - `nft_item`: Square rounded artwork (`expo-image`), title + collection row, floor price, CTA `"View on Magic Eden"` (`https://magiceden.io/item-details/${mintAddress}`).

---

### 4.12 `prediction_market` & `perp_market` *(Seeker-Native Extensions)*

Since `otaku-mobile-seeker` has first-class **Prediction Markets** (Jupiter / Polymarket) and **Perpetuals** (Phoenix Trade), the AI should emit deep-linked cards for both:

```ts
export const predictionMarketCardSchema = z.object({
  type: z.literal("prediction_market"),
  eventId: z.string(),
  title: z.string(),
  imageUrl: z.string().nullable(),
  category: z.string(),
  volumeUsd: z.string(),
  isLive: z.boolean(),
  outcomes: z.array(z.object({
    marketId: z.string(),
    name: z.string(),
    probabilityPct: z.number(),
    yesCents: z.number(),
    noCents: z.number(),
  })).min(1).max(4),
});

export const perpMarketCardSchema = z.object({
  type: z.literal("perp_market"),
  marketSymbol: z.string(), // e.g. "SOL-PERP"
  baseSymbol: z.string(),
  logoUrl: z.string().nullable(),
  markPriceUsd: z.number(),
  change24hPct: z.number(),
  fundingRatePct: z.number().nullable(),
  openInterestUsd: z.number().nullable(),
  maxLeverage: z.number().nullable(),
});
```
- **Mobile CTAs**:
  - `prediction_market`: Tapping card or outcome opens `/(app)/predict/[eventId]`.
  - `perp_market`: `Long` / `Short` buttons navigate directly to `/(app)/perp/[marketSymbol]` with side preselected.

---

### 4.13 `social_feed` & `tweet` *(From `SocialFeedCard.tsx` & `TweetCard.tsx`)*

```ts
export const socialFeedCardSchema = z.object({
  type: z.literal("social_feed"),
  variant: z.enum(["news", "kol"]),
  title: z.string(),
  items: z.array(z.object({
    authorName: z.string(),
    handle: z.string().nullable(),
    text: z.string(),
    createdAtIso: z.string().nullable(),
    url: z.string().nullable(),
    badge: z.string().nullable(),
    likes: z.number().nullable(),
    retweets: z.number().nullable(),
    views: z.number().nullable(),
  })),
});

export const tweetCardSchema = z.object({
  type: z.literal("tweet"),
  handle: z.string(),
  displayName: z.string(),
  avatarUrl: z.string().nullable(),
  isVerified: z.boolean(),
  text: z.string(),
  timeLabel: z.string(),
  mediaUrls: z.array(z.string()),
  tweetUrl: z.string().nullable(),
  engagement: z.object({
    replies: z.number().nullable(),
    retweets: z.number().nullable(),
    likes: z.number().nullable(),
    views: z.number().nullable(),
  }),
});
```

---

## 5. Streaming, Partial-JSON Parsing & Voice Overlay Integration

### 5.1 Zero-Raw-JSON Streaming Invariant
Because `streamText` with `Output.object()` streams raw JSON tokens (`{"content":"Solana is trading at...","card":{...}}`), the mobile parser MUST:
1. **Never display raw `{` or ```` ```json ```` characters** while streaming.
2. Run a tolerant character-by-character `extractStreamingContent(rawText)` scanner (matching `otaku-web/src/utils/agentContent.ts` & `otaku-mobile/src/features/chat/domain/structuredChatDisplay.ts`) that:
   - Locates `"content"\s*:\s*"`
   - Decodes `\n`, `\t`, `\r`, `\"`, `\\`, `\uXXXX` live as chunks arrive
   - Returns `""` until the first narrative character arrives (keeping the Thinking / Tool status pill visible).
3. On stream completion (`!isStreaming`), parse full JSON through `otakuChatResponseSchema.safeParse(...)`:
   - Render `<ChatCardRenderer card={parsed.card} />` cleanly above or below `<MarkdownRenderer content={parsed.content} />`.
   - Persist **both** `content` and `card` inside `parts` in PostgreSQL (`POST /api/v1/chats/:chatId/sync`) so **re-opening chat history restores every rich card identically**!

### 5.2 Tool Progress Indicators (Inline Pills)
While tools execute before text streams, display compact animated status pills in `ChatAssistantMessage`:
- `searchTokens` → `"Searching Solana tokens..."`
- `getMarketData` → `"Fetching live market feeds..."`
- `getTokenDetails` → `"Analyzing token metrics..."`
- `checkTokenSafety` → `"Running on-chain safety audit..."`
- `analyzeWallet` → `"Inspecting wallet portfolio..."`
- `getWalletTransactionHistory` → `"Reading recent transactions..."`
- `resolveSolanaDomain` → `"Resolving .sol domain..."`
- `getNftCollection` → `"Checking NFT floor price..."`
- `quoteSwap` → `"Fetching best Jupiter swap route..."`
- `agentMemory` → `"Updating your preferences..."`

### 5.3 Live Voice Mode (`FluidOrb` Overlay) Integration
In `GET /api/v1/ai/voice` (`voiceAgentHub.ts`), when a shared tool completes during a live Zoom Speech-to-Speech conversation, the backend can also emit a `{ type: "card.emit", card: OtakuCard }` frame so the mobile `AssistantOverlay` floats a compact glass card preview above `FluidOrb` while Otaku speaks the summary — and saves that card into the shared PostgreSQL `chatId`!

---

## 6. Security & OWASP Top 10 (2025) Guardrails for Structured Output

1. **`A01:2025` Broken Access Control**: Never allow the LLM to execute trades or sign transactions directly. `swap_preview` and `token_launch` are strictly **previews** that require explicit user tap + biometric Seed Vault signing on device.
2. **`A05:2025` Injection & XSS / Open Redirect**: Validate every `url`, `websiteUrl`, `twitterUrl`, `telegramUrl`, `explorerUrl`, and `logoUrl` with a strict `https://` allowlist before passing to `Linking.openURL()` or `<Image source={{ uri }} />` (reject `javascript:`, `file:`, `intent:`, or arbitrary deep links).
3. **`A08:2025` Integrity Failures**: Every structured card JSON payload is validated at the boundary with strict Zod schemas (`otakuChatResponseSchema.safeParse`) before rendering; malformed cards degrade cleanly to `MarkdownRenderer` with structured `console.warn` logging (zero silent crashes).
4. **`A10:2025` Exceptional Conditions**: Bounded array caps (`tokens.max(20)`, `transactions.max(15)`, `chartData.max(200)`) prevent oversized LLM outputs from freezing the mobile JS thread or overflowing memory.

---

## 7. Phased Implementation Plan

### Phase 1 — Backend (`otaku-serverless`)
1. Upgrade `src/domain/ai/schemas.ts` from 3 variants to the unified `{ content, card: otakuCardSchema }` discriminated union (starting with Core cards: `conversation`, `token_overview`, `token_list`, `token_comparison`, `swap_preview`, `transaction_receipt`, `portfolio_snapshot`, `wallet_preview`, `wallet_tx_history`, `nft_collection`, `nft_item`, `prediction_market`, `perp_market`, `token_launch`).
2. Add `quoteSwap`, `searchPredictionMarkets`, and `getPerpMarket` to `createOtakuToolExecutors` (shared between Chat & Voice).
3. Update `buildOtakuSystemPrompt` in `src/application/ai/aiChatUseCases.ts` with clear card-selection rules and add backend fallback synthesis if the LLM omits `card` after calling a tool.
4. Emit `{ type: "card.emit", card }` in `src/transport/ws/voiceAgentHub.ts` when voice tools return rich data.
5. Add unit & E2E tests in `src/__tests__/aiChatAndMemory.test.ts` validating every card variant.

### Phase 2 — Mobile (`otaku-mobile-seeker`)
1. Add `src/features/chat/domain/structuredOutputSchema.ts` & `structuredStreamParser.ts` (Zod schemas + `extractStreamingContent` + URL sanitizer).
2. Build `src/features/chat/components/cards/ChatCardRenderer.tsx` + modular `AppSquircle` cards matching Otaku Seeker's dark `#202020` / `#1A1A1A` design system:
   - `TokenOverviewChatCard.tsx` (with Skia chart, 3×3 stats, security badge, Bookmark, Details & Swap CTAs)
   - `TokenListChatCard.tsx` (reusing `DiscoverTokenListItem`, tap → Details, long-press → Ask context chip)
   - `TokenComparisonChatCard.tsx` (side-by-side + metrics table + Leader badge + dual Trade CTAs)
   - `TokenLaunchChatCard.tsx` (platform selector, editable metadata, dev buy presets, non-custodial deploy handoff)
   - `SwapPreviewChatCard.tsx` (live quote, editable amount, route/slippage/fee grid, Swap CTA)
   - `PortfolioSnapshotChatCard.tsx`, `WalletPreviewChatCard.tsx`, `WalletTxHistoryChatCard.tsx`
   - `NftCollectionChatCard.tsx`, `NftItemChatCard.tsx`
   - `PredictionMarketChatCard.tsx`, `PerpMarketChatCard.tsx`
   - `TransactionReceiptChatCard.tsx`
3. Wire `ChatCardRenderer` into `ChatAssistantMessage.tsx` (main Chat tab) AND compact floating card preview into `AssistantOverlay.tsx` (Live Speak / Ask overlay).
4. Persist & restore `card` payloads through `chatHistorySync.ts` so historical chats render all cards seamlessly.
