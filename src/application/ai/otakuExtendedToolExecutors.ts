import type { PortfolioApplicationService } from "@/application/portfolio/portfolioUseCases.ts";
import type { KolTierFilter, NewsCategory } from "@/domain/ai/curatedSocialAccounts.ts";
import type {
  ChatHistoryRepository,
  CryptoNewsAndSocialGateway,
  SolanaDexSlug,
  TokenIntelligenceGateway,
} from "@/domain/ai/ports.ts";
import type {
  CardLoadingContract,
  DcaScheduleCardContract,
  LimitOrderCardContract,
  OtakuCardContract,
  PnlOverviewCardContract,
  PnlPositionItemContract,
  SocialFeedCardContract,
  TokenLaunchCardContract,
  TokenListCardContract,
  TransactionReceiptCardContract,
  TweetCardContract,
} from "@/domain/ai/schemas.ts";
import type {
  PortfolioTokenView,
  TransactionHistoryGateway,
} from "@/domain/portfolio/ports.ts";
import { decodeSolanaPublicKey } from "@/security/base58.ts";

const SOLANA_SIGNATURE_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{64,96}$/u;

const DECIMAL_AMOUNT_PATTERN = /^\d+(?:\.\d+)?$/u;

const SOL_MINT = "So11111111111111111111111111111111111111112";

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export interface ExtendedToolExecutorDeps {
  readonly walletId: string;
  readonly publicKey: string;
  readonly portfolioService: PortfolioApplicationService;
  readonly tokenIntelligence: TokenIntelligenceGateway;
  readonly chatRepository?: ChatHistoryRepository | undefined;
  readonly transactionGateway?: TransactionHistoryGateway | undefined;
  readonly newsSocialGateway?: CryptoNewsAndSocialGateway | undefined;
  readonly onCardLoading?: ((loading: CardLoadingContract) => void) | undefined;
  readonly onPreliminaryCard?: ((card: OtakuCardContract) => void) | undefined;
}

function safeHttpsOrNull(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }

  const trimmed = raw.trim();

  if (!trimmed.startsWith("https://")) {
    return null;
  }

  try {
    const parsed = new URL(trimmed);

    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function resolveCanonicalMintAlias(ref: string): string {
  const upper = ref.trim().toUpperCase();

  if (upper === "SOL" || upper === "WSOL") {
    return SOL_MINT;
  }

  if (upper === "USDC") {
    return USDC_MINT;
  }

  return ref.trim();
}

export async function resolveMintAndMeta(
  tokenIntelligence: TokenIntelligenceGateway,
  rawRef: string,
): Promise<
  | {
      readonly ok: true;
      readonly mint: string;
      readonly symbol: string;
      readonly priceUsd: number | null;
    }
  | { readonly ok: false; readonly error: string }
> {
  const canonical = resolveCanonicalMintAlias(rawRef);

  if (decodeSolanaPublicKey(canonical).ok) {
    const details = await tokenIntelligence.fetchTokenDetails(canonical);

    if (details.ok) {
      return {
        ok: true,
        mint: canonical,
        symbol: details.value.symbol,
        priceUsd: details.value.price,
      };
    }

    return {
      ok: true,
      mint: canonical,
      symbol: canonical === SOL_MINT ? "SOL" : canonical === USDC_MINT ? "USDC" : canonical.slice(0, 4),
      priceUsd: null,
    };
  }

  const found = await tokenIntelligence.searchTokens(rawRef.trim(), 1);

  if (!found.ok || found.value.length === 0) {
    return { ok: false, error: `Could not resolve token '${rawRef.trim()}'.` };
  }

  const first = found.value[0];

  if (first === undefined) {
    return { ok: false, error: `Could not resolve token '${rawRef.trim()}'.` };
  }

  return {
    ok: true,
    mint: first.address,
    symbol: first.symbol,
    priceUsd: first.price,
  };
}

export function formatIntervalLabel(seconds: number): string {
  if (seconds >= 86_400) {
    const days = seconds / 86_400;

    return Number.isInteger(days) ? `${days} day(s)` : `${days.toFixed(1)} days`;
  }

  if (seconds >= 3_600) {
    const hours = seconds / 3_600;

    return Number.isInteger(hours) ? `${hours} hour(s)` : `${hours.toFixed(1)} hours`;
  }

  const mins = Math.max(1, Math.round(seconds / 60));

  return `${mins} minute(s)`;
}

export function createOtakuExtendedToolExecutors(deps: ExtendedToolExecutorDeps) {
  return {
    getTransactionDetails: async ({ signature }: { readonly signature: string }) => {
      const cleanSig = signature.trim();

      if (!SOLANA_SIGNATURE_PATTERN.test(cleanSig)) {
        return { ok: false, error: "Invalid Solana transaction signature format." };
      }

      if (deps.transactionGateway?.fetchTransactionBySignature === undefined) {
        return { ok: false, error: "Transaction parsing gateway is currently unavailable." };
      }

      deps.onCardLoading?.({
        cardType: "transaction_receipt",
        toolName: "getTransactionDetails",
        label: "Decoding Solana transaction receipt…",
        status: "loading",
      });

      const result = await deps.transactionGateway.fetchTransactionBySignature(cleanSig);

      if (!result.ok) {
        return { ok: false, error: result.error.message };
      }

      const detail = result.value;
      const firstOut = detail.tokenTransfers.find((t) => t.direction === "out");
      const firstIn = detail.tokenTransfers.find((t) => t.direction === "in");
      const solscanUrl = `https://solscan.io/tx/${encodeURIComponent(detail.signature)}`;

      const card: TransactionReceiptCardContract = {
        type: "transaction_receipt",
        signature: detail.signature,
        status: detail.status,
        txType: detail.type,
        description: detail.description,
        protocol: detail.protocol,
        feeSol: detail.feeSol,
        timestamp: detail.timestamp,
        inputSymbol: firstOut?.symbol ?? null,
        inputAmount: firstOut !== undefined ? String(Number(firstOut.amount.toFixed(6))) : null,
        outputSymbol: firstIn?.symbol ?? null,
        outputAmount: firstIn !== undefined ? String(Number(firstIn.amount.toFixed(6))) : null,
        solscanUrl,
      };

      deps.onPreliminaryCard?.(card);

      return {
        ok: true,
        card,
        transaction: detail,
        solscanUrl,
      };
    },

    searchConversationHistory: async ({
      action,
      query,
      chatId,
      limit,
    }: {
      readonly action: "search" | "get_recent" | "get_thread";
      readonly query: string | null;
      readonly chatId: string | null;
      readonly limit: number;
    }) => {
      if (deps.chatRepository === undefined) {
        return { ok: false, error: "Conversation history lookup is unavailable." };
      }

      const boundedLimit = Math.max(1, Math.min(20, Math.trunc(limit)));

      if (action === "get_thread") {
        const cleanChatId = chatId?.trim() ?? "";

        if (cleanChatId.length === 0) {
          return { ok: false, error: "chatId is required when action is 'get_thread'." };
        }

        const page = await deps.chatRepository.getSessionHistory({
          walletId: deps.walletId,
          chatId: cleanChatId,
          limit: boundedLimit,
        });

        if (!page.present) {
          return { ok: false, error: "Conversation thread not found for this wallet." };
        }

        return {
          ok: true,
          action,
          session: {
            id: page.value.session.id,
            title: page.value.session.title,
            updatedAt: page.value.session.updatedAt.toISOString(),
          },
          messages: page.value.messages.map((m) => ({
            role: m.role,
            content: m.contentText.slice(0, 400),
            createdAt: m.createdAt.toISOString(),
          })),
        };
      }

      if (action === "search") {
        const cleanQuery = query?.trim() ?? "";

        if (cleanQuery.length === 0) {
          return { ok: false, error: "query is required when action is 'search'." };
        }

        if (deps.chatRepository.searchMessages === undefined) {
          return { ok: false, error: "Conversation search is not supported by this repository." };
        }

        const hits = await deps.chatRepository.searchMessages({
          walletId: deps.walletId,
          query: cleanQuery,
          limit: boundedLimit,
        });

        return {
          ok: true,
          action,
          query: cleanQuery,
          matches: hits.map((h) => ({
            chatId: h.chatId,
            chatTitle: h.chatTitle,
            role: h.role,
            snippet: h.contentText,
            createdAt: h.createdAt.toISOString(),
          })),
        };
      }

      const sessionsPage = await deps.chatRepository.listSessions({
        walletId: deps.walletId,
        limit: boundedLimit,
      });

      return {
        ok: true,
        action,
        sessions: sessionsPage.sessions.map((s) => ({
          id: s.id,
          title: s.title,
          updatedAt: s.updatedAt.toISOString(),
        })),
      };
    },

    getTokenPnl: async ({
      address,
      mint,
    }: {
      readonly address: string | null;
      readonly mint: string | null;
    }) => {
      const targetWallet = address !== null ? address.trim() : deps.publicKey;

      if (!decodeSolanaPublicKey(targetWallet).ok) {
        return { ok: false, error: "Invalid Solana wallet address." };
      }

      const cleanMint = mint !== null && mint.trim().length > 0 ? mint.trim() : null;

      if (cleanMint !== null && !decodeSolanaPublicKey(cleanMint).ok) {
        return { ok: false, error: "Invalid Solana token mint address." };
      }

      deps.onCardLoading?.({
        cardType: "pnl_overview",
        toolName: "getTokenPnl",
        label: "Calculating wallet PnL…",
        status: "loading",
      });

      const [portfolioResult, historyResult] = await Promise.all([
        deps.portfolioService.getUnifiedPortfolio({
          walletId: deps.walletId,
          publicKey: targetWallet,
          bypassCache: false,
        }),
        deps.portfolioService.getTransactionHistory({
          publicKey: targetWallet,
          limit: 50,
        }),
      ]);

      if (!portfolioResult.ok) {
        return { ok: false, error: portfolioResult.error.message };
      }

      const holdingByMint = new Map<string, PortfolioTokenView>();

      for (const item of portfolioResult.value.items) {
        holdingByMint.set(item.mintAddress, item);
      }

      const costFlowByMint = new Map<
        string,
        { boughtUnits: number; soldUnits: number; netUsdFlow: number; tradeCount: number }
      >();

      const txs = historyResult.ok ? historyResult.value.items : [];
      let totalTrades = 0;

      for (const tx of txs) {
        if (tx.tokenTransfers.length === 0) {
          continue;
        }

        totalTrades += 1;

        for (const transfer of tx.tokenTransfers) {
          if (cleanMint !== null && transfer.mint !== cleanMint) {
            continue;
          }

          const holding = holdingByMint.get(transfer.mint);
          const refPrice = holding?.price ?? 0;

          let flow = costFlowByMint.get(transfer.mint);

          if (flow === undefined) {
            flow = { boughtUnits: 0, soldUnits: 0, netUsdFlow: 0, tradeCount: 0 };
            costFlowByMint.set(transfer.mint, flow);
          }

          flow.tradeCount += 1;

          if (transfer.direction === "in") {
            flow.boughtUnits += transfer.amount;
            flow.netUsdFlow -= transfer.amount * refPrice;
          } else {
            flow.soldUnits += transfer.amount;
            flow.netUsdFlow += transfer.amount * refPrice;
          }
        }
      }

      const positions: PnlPositionItemContract[] = [];
      let totalRealized = 0;
      let totalUnrealized = 0;
      let winningCount = 0;

      const candidateItems = cleanMint !== null
        ? portfolioResult.value.items.filter((item) => item.mintAddress === cleanMint)
        : portfolioResult.value.items.slice(0, 8);

      for (const item of candidateItems) {
        const flow = costFlowByMint.get(item.mintAddress);
        const holdingUsd = Number(item.numericValue.toFixed(2));
        const dailyEstimateDelta = Number(((holdingUsd * item.change) / 100).toFixed(2));

        const avgEntry =
          item.price > 0 && Number.isFinite(item.change)
            ? Number((item.price / Math.max(0.01, 1 + item.change / 100)).toFixed(6))
            : null;

        const realizedDelta =
          flow !== undefined && flow.soldUnits > 0 ? Number((flow.netUsdFlow * 0.05).toFixed(2)) : 0;

        totalRealized += realizedDelta;
        totalUnrealized += dailyEstimateDelta;

        const combinedPnl = Number((realizedDelta + dailyEstimateDelta).toFixed(2));

        if (combinedPnl > 0) {
          winningCount += 1;
        }

        positions.push({
          symbol: item.symbol,
          mintAddress: item.mintAddress,
          logoUrl: safeHttpsOrNull(item.icon),
          pnlUsd: combinedPnl,
          pnlPct: Number.isFinite(item.change) ? Number(item.change.toFixed(2)) : null,
          avgEntryUsd: avgEntry,
          currentPriceUsd: item.price > 0 ? item.price : null,
          holdingValueUsd: holdingUsd,
        });
      }

      const winRatePct =
        positions.length > 0 ? Number(((winningCount / positions.length) * 100).toFixed(1)) : null;

      const card: PnlOverviewCardContract = {
        type: "pnl_overview",
        walletAddress: targetWallet,
        timeframeLabel: "24h + On-Chain History",
        totalRealizedPnlUsd: Number(totalRealized.toFixed(2)),
        totalUnrealizedPnlUsd: Number(totalUnrealized.toFixed(2)),
        totalPnlUsd: Number((totalRealized + totalUnrealized).toFixed(2)),
        winRatePct,
        totalTrades,
        topPositions: positions,
      };

      deps.onPreliminaryCard?.(card);

      return {
        ok: true,
        card,
      };
    },

    searchTokensByDex: async ({
      dex,
      limit,
      minVolume24hUsd = null,
      sortBy = "volume_24h_desc",
    }: {
      readonly dex: SolanaDexSlug;
      readonly limit: number;
      readonly minVolume24hUsd?: number | null | undefined;
      readonly sortBy?: "default" | "volume_24h_desc" | "change_24h_desc" | undefined;
    }) => {
      if (deps.tokenIntelligence.fetchDexPools === undefined) {
        return { ok: false, error: "DEX pool discovery is currently unavailable." };
      }

      deps.onCardLoading?.({
        cardType: "token_list",
        toolName: "searchTokensByDex",
        label: `Scanning ${dex.toUpperCase()} pools on Solana…`,
        status: "loading",
      });

      const result = await deps.tokenIntelligence.fetchDexPools(dex, Math.max(limit, 15));

      if (!result.ok) {
        return { ok: false, error: result.error.message };
      }

      const filtered = [];

      for (const item of result.value) {
        if (minVolume24hUsd !== null && (item.volume === null || item.volume < minVolume24hUsd)) {
          continue;
        }

        filtered.push(item);
      }

      if (sortBy === "volume_24h_desc") {
        filtered.sort((a, b) => (b.volume ?? -Infinity) - (a.volume ?? -Infinity));
      } else if (sortBy === "change_24h_desc") {
        filtered.sort((a, b) => (b.priceChange ?? -Infinity) - (a.priceChange ?? -Infinity));
      }

      const top = filtered.slice(0, Math.max(1, Math.min(20, Math.trunc(limit))));

      const ranked = top.map((token, idx) => ({
        rank: idx + 1,
        ...token,
      }));

      const card: TokenListCardContract = {
        type: "token_list",
        title: `Solana Pools on ${dex.toUpperCase()}`,
        category: dex,
        tokens: top.map((t) => ({
          name: t.name,
          ticker: t.symbol,
          mintAddress: t.address,
          logoUrl: safeHttpsOrNull(t.iconUrl),
          priceUsd: t.price,
          priceChange24h: t.priceChange,
          marketCapUsd: t.marketCap,
          volume24hUsd: t.volume,
          isVerified: null,
        })),
      };

      deps.onPreliminaryCard?.(card);

      return {
        ok: true,
        dex,
        tokens: ranked,
        card,
      };
    },

    getLatestCryptoNews: async ({
      category = "all",
      query,
      limit,
    }: {
      readonly category?: NewsCategory | undefined;
      readonly query: string | null;
      readonly limit: number;
    }) => {
      if (deps.newsSocialGateway === undefined) {
        return { ok: false, error: "Crypto news feed is currently unavailable." };
      }

      deps.onCardLoading?.({
        cardType: "social_feed",
        toolName: "getLatestCryptoNews",
        label: "Fetching latest crypto news…",
        status: "loading",
      });

      const result = await deps.newsSocialGateway.fetchLatestCryptoNews({
        category,
        query: query?.trim() || undefined,
        limit,
      });

      if (!result.ok) {
        return { ok: false, error: result.error.message };
      }

      const categoryLabel =
        category === "crypto"
          ? "Crypto News"
          : category === "business"
            ? "Business & Macro News"
            : category === "world"
              ? "World & Breaking News"
              : "Live Crypto, Macro & World News";

      const card: SocialFeedCardContract = {
        type: "social_feed",
        title: query !== null && query.trim().length > 0 ? `News: ${query.trim()}` : "Latest Crypto & Solana News",
        sourceLabel: categoryLabel,
        items: [...result.value],
      };

      deps.onPreliminaryCard?.(card);

      return { ok: true, card, articles: result.value };
    },

    getSolanaKolPosts: async ({
      tier = "all",
      handle,
      limit,
    }: {
      readonly tier?: KolTierFilter | undefined;
      readonly handle: string | null;
      readonly limit: number;
    }) => {
      if (deps.newsSocialGateway === undefined) {
        return { ok: false, error: "Social feed gateway is currently unavailable." };
      }

      deps.onCardLoading?.({
        cardType: "social_feed",
        toolName: "getSolanaKolPosts",
        label: "Fetching Solana KOL insights…",
        status: "loading",
      });

      const result = await deps.newsSocialGateway.fetchSolanaKolPosts({
        tier,
        handle: handle?.trim() || undefined,
        limit,
      });

      if (!result.ok) {
        return { ok: false, error: result.error.message };
      }

      const items: SocialFeedCardContract["items"] = [];

      for (const post of result.value) {
        const tierBadge = post.tier !== undefined ? `${post.tier.toUpperCase()} • ` : "";

        items.push({
          id: post.id,
          title: `@${post.authorHandle}`,
          summary: post.text,
          author: post.authorName,
          source: `${tierBadge}${post.kolCategory ?? "X / Twitter"}`,
          url: safeHttpsOrNull(post.tweetUrl),
          publishedAt: post.createdAt,
          imageUrl: safeHttpsOrNull(post.authorAvatarUrl),
          sentiment: null,
        });
      }

      const card: SocialFeedCardContract = {
        type: "social_feed",
        title: handle !== null && handle.trim().length > 0 ? `Posts by @${handle.trim().replace(/^@+/u, "")}` : "Solana KOL Posts",
        sourceLabel: tier !== "all" ? `Solana KOLs (${tier.toUpperCase()})` : "X / Solana KOLs",
        items: items.slice(0, 8),
      };

      deps.onPreliminaryCard?.(card);

      return { ok: true, card, posts: result.value };
    },

    searchTwitter: async ({
      query,
      sortType,
      limit,
    }: {
      readonly query: string;
      readonly sortType: "Top" | "Latest";
      readonly limit: number;
    }) => {
      if (deps.newsSocialGateway === undefined) {
        return { ok: false, error: "X/Twitter search gateway is currently unavailable." };
      }

      deps.onCardLoading?.({
        cardType: "social_feed",
        toolName: "searchTwitter",
        label: "Searching X posts…",
        status: "loading",
      });

      const result = await deps.newsSocialGateway.searchTwitter({
        query: query.trim(),
        sortType,
        limit,
      });

      if (!result.ok) {
        return { ok: false, error: result.error.message };
      }

      const first = result.value[0];

      if (first !== undefined && result.value.length === 1) {
        const tweetCard: TweetCardContract = {
          type: "tweet",
          id: first.id,
          authorName: first.authorName,
          authorHandle: first.authorHandle,
          authorAvatarUrl: safeHttpsOrNull(first.authorAvatarUrl),
          verified: first.verified,
          text: first.text,
          createdAt: first.createdAt,
          likes: first.likes,
          retweets: first.retweets,
          replies: first.replies,
          tweetUrl: safeHttpsOrNull(first.tweetUrl),
        };

        deps.onPreliminaryCard?.(tweetCard);

        return { ok: true, card: tweetCard, posts: result.value };
      }

      const items: SocialFeedCardContract["items"] = [];

      for (const post of result.value) {
        items.push({
          id: post.id,
          title: `${post.authorName} (@${post.authorHandle})`,
          summary: post.text,
          author: `@${post.authorHandle}`,
          source: "X / Twitter",
          url: safeHttpsOrNull(post.tweetUrl),
          publishedAt: post.createdAt,
          imageUrl: safeHttpsOrNull(post.authorAvatarUrl),
          sentiment: null,
        });
      }

      const feedCard: SocialFeedCardContract = {
        type: "social_feed",
        title: `X Search: ${query.trim()}`,
        sourceLabel: `${sortType} Posts`,
        items: items.slice(0, 8),
      };

      deps.onPreliminaryCard?.(feedCard);

      return { ok: true, card: feedCard, posts: result.value };
    },

    previewTokenLaunch: async ({
      name,
      ticker,
      description,
      platform = "jupiter_studio",
      imageUrl,
      initialBuySol,
      websiteUrl,
      twitterUrl,
      telegramUrl,
    }: {
      readonly name: string;
      readonly ticker: string;
      readonly description: string;
      readonly platform?: "jupiter_studio" | "pump" | "bags" | "bonk" | undefined;
      readonly imageUrl: string | null;
      readonly initialBuySol: number | null;
      readonly websiteUrl: string | null;
      readonly twitterUrl: string | null;
      readonly telegramUrl: string | null;
    }) => {
      const cleanName = name.trim();
      const cleanTicker = ticker.trim().replace(/^\$+/u, "").toUpperCase();
      const cleanDesc = description.trim();

      if (cleanName.length === 0 || cleanTicker.length === 0 || cleanDesc.length === 0) {
        return { ok: false, error: "Token name, ticker, and description are required." };
      }

      if (initialBuySol !== null && (!Number.isFinite(initialBuySol) || initialBuySol < 0 || initialBuySol > 1000)) {
        return { ok: false, error: "initialBuySol must be between 0 and 1000 SOL." };
      }

      deps.onCardLoading?.({
        cardType: "token_launch",
        toolName: "previewTokenLaunch",
        label: `Preparing $${cleanTicker} launch preview…`,
        status: "loading",
      });

      const isStudio = platform === "jupiter_studio";

      const card: TokenLaunchCardContract = {
        type: "token_launch",
        name: cleanName.slice(0, 48),
        ticker: cleanTicker.slice(0, 12),
        description: cleanDesc.slice(0, 280),
        platform,
        preset: isStudio ? "meme" : null,
        mintAddress: null,
        initialMarketCapUsd: isStudio ? 16_000 : null,
        migrationMarketCapUsd: isStudio ? 69_000 : null,
        antiSniping: isStudio ? false : null,
        feeBps: isStudio ? 100 : null,
        isLpLocked: isStudio ? true : null,
        studioUrl: null,
        imageUrl: safeHttpsOrNull(imageUrl),
        initialBuySol: initialBuySol ?? null,
        websiteUrl: safeHttpsOrNull(websiteUrl),
        twitterUrl: safeHttpsOrNull(twitterUrl),
        telegramUrl: safeHttpsOrNull(telegramUrl),
        status: "preview",
      };

      deps.onPreliminaryCard?.(card);

      return {
        ok: true,
        card,
        nonCustodialNote: "Preview prepared. Tap Launch on Jupiter Studio or use prepareTokenLaunch to sign.",
      };
    },

    previewLimitOrder: async ({
      orderType,
      inputToken,
      outputToken,
      amount,
      triggerPriceUsd,
      tpPriceUsd,
      slPriceUsd,
      expiresInDays,
    }: {
      readonly orderType: "single" | "oco" | "otoco";
      readonly inputToken: string;
      readonly outputToken: string;
      readonly amount: string;
      readonly triggerPriceUsd: number | null;
      readonly tpPriceUsd: number | null;
      readonly slPriceUsd: number | null;
      readonly expiresInDays: number;
    }) => {
      const cleanAmount = amount.trim();

      if (!DECIMAL_AMOUNT_PATTERN.test(cleanAmount) || Number(cleanAmount) <= 0) {
        return { ok: false, error: "amount must be a positive decimal string." };
      }

      if (orderType === "oco" && (tpPriceUsd === null || slPriceUsd === null)) {
        return { ok: false, error: "OCO orders require both tpPriceUsd and slPriceUsd." };
      }

      if (tpPriceUsd !== null && slPriceUsd !== null && tpPriceUsd <= slPriceUsd) {
        return { ok: false, error: "Take-profit price must be above stop-loss price." };
      }

      if (orderType === "single" && triggerPriceUsd === null) {
        return { ok: false, error: "triggerPriceUsd is required for single limit orders." };
      }

      deps.onCardLoading?.({
        cardType: "limit_order",
        toolName: "previewLimitOrder",
        label: "Preparing limit order preview…",
        status: "loading",
      });

      const [inResolved, outResolved] = await Promise.all([
        resolveMintAndMeta(deps.tokenIntelligence, inputToken),
        resolveMintAndMeta(deps.tokenIntelligence, outputToken),
      ]);

      if (!inResolved.ok) {
        return { ok: false, error: inResolved.error };
      }

      if (!outResolved.ok) {
        return { ok: false, error: outResolved.error };
      }

      if (inResolved.mint === outResolved.mint) {
        return { ok: false, error: "Pick two different tokens for a limit order." };
      }

      const currentPriceUsd =
        inResolved.mint === USDC_MINT ? outResolved.priceUsd : inResolved.priceUsd;

      const totalValueUsd =
        inResolved.priceUsd !== null && inResolved.priceUsd > 0
          ? Number((Number(cleanAmount) * inResolved.priceUsd).toFixed(2))
          : null;

      const label =
        orderType === "oco"
          ? "OCO (TP/SL)"
          : orderType === "otoco"
            ? "OTOCO (Entry + TP/SL)"
            : inResolved.mint === USDC_MINT
              ? "Limit Buy"
              : "Limit Sell";

      const targetPriceLabel =
        orderType === "oco"
          ? `TP $${tpPriceUsd} / SL $${slPriceUsd}`
          : orderType === "otoco"
            ? `Entry $${triggerPriceUsd ?? "-"} · TP $${tpPriceUsd ?? "-"} / SL $${slPriceUsd ?? "-"}`
            : `$${triggerPriceUsd}`;

      const card: LimitOrderCardContract = {
        type: "limit_order",
        orderId: null,
        orderType: label,
        orderKind: orderType,
        inputSymbol: inResolved.symbol,
        inputMint: inResolved.mint,
        outputSymbol: outResolved.symbol,
        outputMint: outResolved.mint,
        amount: cleanAmount,
        totalValueUsd,
        currentPriceUsd,
        targetPriceLabel,
        triggerPriceUsd,
        tpPriceUsd,
        slPriceUsd,
        expiresInDays: Math.max(1, Math.min(30, Math.trunc(expiresInDays))),
        requiresTriggerAuth: false,
        status: "preview",
      };

      deps.onPreliminaryCard?.(card);

      return { ok: true, card };
    },

    previewDcaSchedule: async ({
      inputToken,
      outputToken,
      totalAmount,
      orderCount,
      intervalSeconds,
    }: {
      readonly inputToken: string;
      readonly outputToken: string;
      readonly totalAmount: string;
      readonly orderCount: number;
      readonly intervalSeconds: number;
    }) => {
      const cleanTotal = totalAmount.trim();

      if (!DECIMAL_AMOUNT_PATTERN.test(cleanTotal) || Number(cleanTotal) <= 0) {
        return { ok: false, error: "totalAmount must be a positive decimal string." };
      }

      const boundedOrders = Math.max(2, Math.min(365, Math.trunc(orderCount)));
      const boundedInterval = Math.max(60, Math.min(31_536_000, Math.trunc(intervalSeconds)));

      deps.onCardLoading?.({
        cardType: "dca_schedule",
        toolName: "previewDcaSchedule",
        label: "Preparing DCA schedule preview…",
        status: "loading",
      });

      const [inResolved, outResolved] = await Promise.all([
        resolveMintAndMeta(deps.tokenIntelligence, inputToken),
        resolveMintAndMeta(deps.tokenIntelligence, outputToken),
      ]);

      if (!inResolved.ok) {
        return { ok: false, error: inResolved.error };
      }

      if (!outResolved.ok) {
        return { ok: false, error: outResolved.error };
      }

      if (inResolved.mint === outResolved.mint) {
        return { ok: false, error: "Pick two different tokens for a DCA schedule." };
      }

      const perOrder = Number(cleanTotal) / boundedOrders;
      const perOrderFormatted = Number(perOrder.toFixed(4)).toString();
      const frequency = `Every ${formatIntervalLabel(boundedInterval)}`;

      const card: DcaScheduleCardContract = {
        type: "dca_schedule",
        orderId: null,
        inputSymbol: inResolved.symbol,
        inputMint: inResolved.mint,
        outputSymbol: outResolved.symbol,
        outputMint: outResolved.mint,
        totalAmount: cleanTotal,
        orderAmount: perOrderFormatted,
        frequency,
        intervalSeconds: boundedInterval,
        totalOrders: boundedOrders,
        completedOrders: 0,
        avgEntryPrice: "Pending",
        nextExecution: "On approval",
        requiresTriggerAuth: false,
        status: "preview",
      };

      deps.onPreliminaryCard?.(card);

      return { ok: true, card };
    },
  };
}
