import { z } from "zod";

import type { SocialFeedConfig } from "@/config/environment.ts";
import {
  ALL_CURATED_NEWS_ACCOUNTS,
  type KolTier,
  type KolTierFilter,
  type NewsCategory,
  SOLANA_KOL_ACCOUNTS,
} from "@/domain/ai/curatedSocialAccounts.ts";
import type {
  CryptoNewsAndSocialGateway,
  CryptoNewsArticleRecord,
  SocialPostRecord,
} from "@/domain/ai/ports.ts";
import type { Clock, KeyValueCache } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const UPSTREAM_TIMEOUT_MS = 10_000;

const USER_ID_TTL_SEC = 7 * 24 * 60 * 60;

const CURATED_NEWS_TTL_SEC = 3 * 24 * 60 * 60;

const CURATED_NEWS_FRESH_SEC = 25 * 60;

const CURATED_NEWS_MAX_ITEMS = 180;

const CURATED_KOL_TTL_SEC = 12 * 60 * 60;

const CURATED_KOL_FRESH_SEC = 90 * 60;

const CURATED_KOL_MAX_ITEMS = 240;

const FALLBACK_NEWS_TTL_SEC = 300;

const HANDLE_POSTS_TTL_SEC = 300;

const SEARCH_CACHE_TTL_SEC = 60;

const REFRESH_CONCURRENCY = 2;

const MAX_CACHED_TEXT_CHARS = 320;

const VALID_X_HANDLE_PATTERN = /^[A-Za-z0-9_]{1,15}$/u;

const CRYPTOCOMPARE_NEWS_URL =
  "https://min-api.cryptocompare.com/data/v2/news/?lang=EN&categories=SOL,Blockchain,Trading";

const CACHE_KEYS = {
  curatedNews: "social:curated_news:v1",
  curatedNewsMeta: "social:curated_news:meta",
  curatedKol: "social:curated_kol:v1",
  curatedKolMeta: "social:curated_kol:meta",
  fallbackNews: "social:news_fallback:v1",
  userIdPrefix: "social:x_uid:",
  handlePostsPrefix: "social:x_handle:v1:",
  searchPrefix: "social:x_search:v1:",
};

const cryptoCompareNewsItemSchema = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  title: z.string().optional(),
  body: z.string().optional(),
  url: z.string().nullable().optional(),
  imageurl: z.string().nullable().optional(),
  published_on: z.number().optional(),
  source_info: z.object({ name: z.string().optional() }).optional(),
  source: z.string().optional(),
});

const cryptoCompareNewsReplySchema = z.object({
  Data: z.array(cryptoCompareNewsItemSchema).optional(),
});

const authorInfoSchema = z.object({
  name: z.string().optional(),
  username: z.string().optional(),
  screen_name: z.string().optional(),
  profile_image_url_https: z.string().nullable().optional(),
  avatar: z.string().nullable().optional(),
  verified: z.boolean().optional(),
  is_blue_verified: z.boolean().optional(),
});

const metricsSchema = z.object({
  likes: z.number().nullable().optional(),
  like_count: z.number().nullable().optional(),
  favorites: z.number().nullable().optional(),
  favorite_count: z.number().nullable().optional(),
  retweets: z.number().nullable().optional(),
  retweet_count: z.number().nullable().optional(),
  replies: z.number().nullable().optional(),
  reply_count: z.number().nullable().optional(),
});

const legacyTweetCoreUserSchema = z.object({
  result: z
    .object({
      is_blue_verified: z.boolean().optional(),
      legacy: z
        .object({
          name: z.string().optional(),
          screen_name: z.string().optional(),
          profile_image_url_https: z.string().nullable().optional(),
          verified: z.boolean().optional(),
        })
        .optional(),
    })
    .optional(),
});

const legacyLeafTweetSchema = z.object({
  rest_id: z.union([z.string(), z.number()]).optional(),
  core: z.object({ user_results: legacyTweetCoreUserSchema.optional() }).optional(),
  legacy: z
    .object({
      full_text: z.string().optional(),
      created_at: z.string().optional(),
      favorite_count: z.number().nullable().optional(),
      retweet_count: z.number().nullable().optional(),
      reply_count: z.number().nullable().optional(),
    })
    .optional(),
});

const legacyResultTweetSchema = z.object({
  rest_id: z.union([z.string(), z.number()]).optional(),
  core: z.object({ user_results: legacyTweetCoreUserSchema.optional() }).optional(),
  legacy: z
    .object({
      full_text: z.string().optional(),
      created_at: z.string().optional(),
      favorite_count: z.number().nullable().optional(),
      retweet_count: z.number().nullable().optional(),
      reply_count: z.number().nullable().optional(),
      retweeted_status_result: z
        .object({
          result: legacyLeafTweetSchema.optional(),
        })
        .optional(),
    })
    .optional(),
});

const proxyFlatTweetSchema = z.object({
  type: z.string().optional(),
  id: z.union([z.string(), z.number()]).optional(),
  tweet_id: z.union([z.string(), z.number()]).optional(),
  rest_id: z.union([z.string(), z.number()]).optional(),
  id_str: z.string().optional(),
  text: z.string().optional(),
  full_text: z.string().optional(),
  created_at: z.string().optional(),
  favorite_count: z.number().nullable().optional(),
  retweet_count: z.number().nullable().optional(),
  reply_count: z.number().nullable().optional(),
  author: authorInfoSchema.optional(),
  user: authorInfoSchema.optional(),
  metrics: metricsSchema.optional(),
});

const legacyTimelineItemContentSchema = z.object({
  itemType: z.string().optional(),
  tweet_results: z
    .object({
      result: legacyResultTweetSchema.optional(),
    })
    .optional(),
});

const legacyTimelineInstructionSchema = z.object({
  type: z.string().optional(),
  entries: z
    .array(
      z.object({
        content: z
          .object({
            itemContent: legacyTimelineItemContentSchema.optional(),
            items: z
              .array(
                z.object({
                  item: z
                    .object({
                      itemContent: legacyTimelineItemContentSchema.optional(),
                    })
                    .optional(),
                }),
              )
              .optional(),
          })
          .optional(),
      }),
    )
    .optional(),
});

const proxyTweetsContainerSchema = z.union([
  z.array(z.union([proxyFlatTweetSchema, legacyResultTweetSchema])),
  z.object({
    tweets: z.array(z.union([proxyFlatTweetSchema, legacyResultTweetSchema])).optional(),
    results: z.array(z.union([proxyFlatTweetSchema, legacyResultTweetSchema])).optional(),
    data: z.array(z.union([proxyFlatTweetSchema, legacyResultTweetSchema])).optional(),
    timeline: z.array(z.union([proxyFlatTweetSchema, legacyResultTweetSchema])).optional(),
    result: z
      .object({
        timeline: z
          .object({
            instructions: z.array(legacyTimelineInstructionSchema).optional(),
          })
          .optional(),
      })
      .optional(),
  }),
]);

const proxyUserInfoSchema = z.object({
  rest_id: z.union([z.string(), z.number()]).optional(),
  id: z.union([z.string(), z.number()]).optional(),
  id_str: z.string().optional(),
  user: z
    .object({
      rest_id: z.union([z.string(), z.number()]).optional(),
      id: z.union([z.string(), z.number()]).optional(),
      id_str: z.string().optional(),
    })
    .optional(),
  result: z
    .object({
      rest_id: z.union([z.string(), z.number()]).optional(),
      id: z.union([z.string(), z.number()]).optional(),
      data: z
        .object({
          user: z
            .object({
              result: z
                .object({
                  rest_id: z.union([z.string(), z.number()]).optional(),
                })
                .optional(),
            })
            .optional(),
        })
        .optional(),
    })
    .optional(),
  data: z
    .object({
      user: z
        .object({
          result: z
            .object({
              rest_id: z.union([z.string(), z.number()]).optional(),
            })
            .optional(),
        })
        .optional(),
    })
    .optional(),
});

const cachedNewsArticleSchema = z.object({
  id: z.string(),
  title: z.string(),
  summary: z.string(),
  author: z.string(),
  source: z.string(),
  category: z.enum(["crypto", "business", "world"]).optional(),
  url: z.string().nullable(),
  publishedAt: z.string(),
  imageUrl: z.string().nullable(),
  sentiment: z.enum(["bullish", "bearish", "neutral"]).nullable(),
});

const cachedSocialPostSchema = z.object({
  id: z.string(),
  authorName: z.string(),
  authorHandle: z.string(),
  authorAvatarUrl: z.string().nullable(),
  verified: z.boolean(),
  text: z.string(),
  createdAt: z.string(),
  likes: z.number().nullable(),
  retweets: z.number().nullable(),
  replies: z.number().nullable(),
  tweetUrl: z.string().nullable(),
  tier: z.enum(["tier1", "tier2", "tier3"]).optional(),
  kolCategory: z.string().optional(),
});

const refreshMetaSchema = z.object({
  refreshedAtMs: z.number(),
});

export interface HttpCryptoNewsAndSocialOptions {
  readonly cache?: KeyValueCache | undefined;
  readonly clock?: Clock | undefined;
  readonly paceDelayMs?: number | undefined;
}

function safeHttpsUrlOrNull(raw: string | null | undefined): string | null {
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

function parseTimestampMs(raw: string): number {
  const ms = new Date(raw).getTime();

  return Number.isFinite(ms) ? ms : 0;
}

function normalizeIsoTimestamp(raw: string | undefined): string {
  if (raw === undefined || raw.trim().length === 0) {
    return new Date().toISOString();
  }

  const parsed = new Date(raw);

  return Number.isNaN(parsed.getTime()) ? raw : parsed.toISOString();
}

function truncateExcerpt(raw: string, maxChars = MAX_CACHED_TEXT_CHARS): string {
  return raw.trim().replace(/\s+/gu, " ").slice(0, maxChars);
}

function extractRestIdFromUserInfo(payload: z.infer<typeof proxyUserInfoSchema>): string | undefined {
  const candidates = [
    payload.rest_id,
    payload.id_str,
    payload.id,
    payload.user?.rest_id,
    payload.user?.id_str,
    payload.user?.id,
    payload.result?.rest_id,
    payload.result?.id,
    payload.result?.data?.user?.result?.rest_id,
    payload.data?.user?.result?.rest_id,
  ];

  for (const candidate of candidates) {
    if (candidate !== undefined) {
      const clean = String(candidate).trim();

      if (clean.length > 0) {
        return clean;
      }
    }
  }

  return undefined;
}

function mapLegacyTweetToPost(
  tweet: z.infer<typeof legacyResultTweetSchema>,
  fallbackHandle?: string,
): SocialPostRecord | undefined {
  const source = tweet.legacy?.retweeted_status_result?.result ?? tweet;
  const fullText = source.legacy?.full_text;

  if (fullText === undefined || fullText.trim().length === 0) {
    return undefined;
  }

  const userLegacy = source.core?.user_results?.result?.legacy;

  const handle =
    (userLegacy?.screen_name ?? fallbackHandle ?? "solana").replace(/^@+/u, "").trim() || "solana";

  const postId = String(source.rest_id ?? tweet.rest_id ?? Bun.randomUUIDv7());

  return {
    id: postId,
    authorName: userLegacy?.name?.trim() || handle,
    authorHandle: handle,
    authorAvatarUrl: safeHttpsUrlOrNull(userLegacy?.profile_image_url_https),
    verified: Boolean(userLegacy?.verified || source.core?.user_results?.result?.is_blue_verified),
    text: truncateExcerpt(fullText),
    createdAt: normalizeIsoTimestamp(source.legacy?.created_at),
    likes: source.legacy?.favorite_count ?? null,
    retweets: source.legacy?.retweet_count ?? null,
    replies: source.legacy?.reply_count ?? null,
    tweetUrl: `https://x.com/${encodeURIComponent(handle)}/status/${encodeURIComponent(postId)}`,
  };
}

function mapFlatTweetToPost(
  item: z.infer<typeof proxyFlatTweetSchema>,
  fallbackHandle?: string,
): SocialPostRecord | undefined {
  const text = (item.full_text ?? item.text ?? "").trim();

  if (text.length === 0) {
    return undefined;
  }

  const author = item.author ?? item.user;
  const rawHandle = author?.screen_name ?? author?.username ?? fallbackHandle ?? "solana";
  const handle = rawHandle.replace(/^@+/u, "").trim() || "solana";
  const postId = String(item.id_str ?? item.tweet_id ?? item.rest_id ?? item.id ?? Bun.randomUUIDv7());

  return {
    id: postId,
    authorName: author?.name?.trim() || handle,
    authorHandle: handle,
    authorAvatarUrl: safeHttpsUrlOrNull(author?.profile_image_url_https ?? author?.avatar),
    verified: Boolean(author?.verified || author?.is_blue_verified),
    text: truncateExcerpt(text),
    createdAt: normalizeIsoTimestamp(item.created_at),
    likes:
      item.favorite_count ??
      item.metrics?.likes ??
      item.metrics?.like_count ??
      item.metrics?.favorites ??
      item.metrics?.favorite_count ??
      null,
    retweets: item.retweet_count ?? item.metrics?.retweets ?? item.metrics?.retweet_count ?? null,
    replies: item.reply_count ?? item.metrics?.replies ?? item.metrics?.reply_count ?? null,
    tweetUrl: `https://x.com/${encodeURIComponent(handle)}/status/${encodeURIComponent(postId)}`,
  };
}

function parseProxyTweets(
  rawJson: z.infer<typeof proxyTweetsContainerSchema>,
  fallbackHandle?: string,
): SocialPostRecord[] {
  const posts: SocialPostRecord[] = [];
  const seenIds = new Set<string>();

  const pushPost = (post: SocialPostRecord | undefined): void => {
    if (post === undefined || seenIds.has(post.id)) {
      return;
    }

    seenIds.add(post.id);
    posts.push(post);
  };

  if (Array.isArray(rawJson)) {
    for (const item of rawJson) {
      const legacyCheck = legacyResultTweetSchema.safeParse(item);

      if (legacyCheck.success && legacyCheck.data.legacy !== undefined) {
        pushPost(mapLegacyTweetToPost(legacyCheck.data, fallbackHandle));
        continue;
      }

      const flatCheck = proxyFlatTweetSchema.safeParse(item);

      if (flatCheck.success) {
        pushPost(mapFlatTweetToPost(flatCheck.data, fallbackHandle));
      }
    }

    return posts;
  }

  const flatCandidates = [
    ...(rawJson.tweets ?? []),
    ...(rawJson.results ?? []),
    ...(rawJson.data ?? []),
    ...(rawJson.timeline ?? []),
  ];

  for (const item of flatCandidates) {
    const legacyCheck = legacyResultTweetSchema.safeParse(item);

    if (legacyCheck.success && legacyCheck.data.legacy !== undefined) {
      pushPost(mapLegacyTweetToPost(legacyCheck.data, fallbackHandle));
      continue;
    }

    const flatCheck = proxyFlatTweetSchema.safeParse(item);

    if (flatCheck.success) {
      pushPost(mapFlatTweetToPost(flatCheck.data, fallbackHandle));
    }
  }

  for (const instruction of rawJson.result?.timeline?.instructions ?? []) {
    for (const entry of instruction.entries ?? []) {
      const directTweet = entry.content?.itemContent?.tweet_results?.result;

      if (directTweet !== undefined) {
        pushPost(mapLegacyTweetToPost(directTweet, fallbackHandle));
      }

      for (const moduleItem of entry.content?.items ?? []) {
        const nestedTweet = moduleItem.item?.itemContent?.tweet_results?.result;

        if (nestedTweet !== undefined) {
          pushPost(mapLegacyTweetToPost(nestedTweet, fallbackHandle));
        }
      }
    }
  }

  return posts;
}

function buildHeadlineFromPostText(authorLabel: string, postText: string): string {
  const firstLine = postText.split(/[\r\n]/u)[0]?.trim() ?? postText.trim();

  if (firstLine.length <= 96) {
    return firstLine;
  }

  return `${authorLabel}: ${firstLine.slice(0, 88)}…`;
}

export class HttpCryptoNewsAndSocialClient implements CryptoNewsAndSocialGateway {
  readonly #config: SocialFeedConfig;
  readonly #logger: Logger;
  readonly #cache: KeyValueCache | undefined;
  readonly #clock: Clock | undefined;
  readonly #paceDelayMs: number;
  readonly #newsInFlight = new Map<string, Promise<Result<readonly CryptoNewsArticleRecord[], AppError>>>();
  readonly #postsInFlight = new Map<string, Promise<Result<readonly SocialPostRecord[], AppError>>>();
  readonly #refreshInFlight = new Map<string, Promise<number>>();

  constructor(
    config: SocialFeedConfig,
    logger: Logger,
    options?: HttpCryptoNewsAndSocialOptions,
  ) {
    this.#config = config;
    this.#logger = logger;
    this.#cache = options?.cache;
    this.#clock = options?.clock;
    this.#paceDelayMs = options?.paceDelayMs ?? 200;
  }

  #nowMs(): number {
    return this.#clock !== undefined ? this.#clock.nowMs() : Date.now();
  }

  #hasTwitterProxy(): boolean {
    return this.#config.twitterProxyUrl.length > 0;
  }

  #buildProxyUrl(suffixPath: string): URL {
    const cleanSuffix = suffixPath.startsWith("/") ? suffixPath : `/${suffixPath}`;

    return new URL(`${this.#config.twitterProxyUrl}${this.#config.twitterProxyPathPrefix}${cleanSuffix}`);
  }

  async fetchLatestCryptoNews(input: {
    readonly category?: NewsCategory | undefined;
    readonly query?: string | undefined;
    readonly limit: number;
  }): Promise<Result<readonly CryptoNewsArticleRecord[], AppError>> {
    const boundedLimit = Math.max(1, Math.min(8, Math.trunc(input.limit)));
    const category: NewsCategory = input.category ?? "all";
    const needle = input.query?.trim().toLowerCase() ?? "";

    const feedResult = this.#hasTwitterProxy()
      ? await this.#getOrWarmCuratedNews()
      : await this.#getCachedFallbackNews();

    if (!feedResult.ok) {
      return feedResult;
    }

    const filtered: CryptoNewsArticleRecord[] = [];

    for (const article of feedResult.value) {
      if (category !== "all" && article.category !== category) {
        continue;
      }

      if (
        needle.length > 0 &&
        !article.title.toLowerCase().includes(needle) &&
        !article.summary.toLowerCase().includes(needle) &&
        !article.author.toLowerCase().includes(needle)
      ) {
        continue;
      }

      filtered.push(article);

      if (filtered.length >= boundedLimit) {
        break;
      }
    }

    return ok(filtered);
  }

  async fetchSolanaKolPosts(input: {
    readonly tier?: KolTierFilter | undefined;
    readonly handle?: string | undefined;
    readonly limit: number;
  }): Promise<Result<readonly SocialPostRecord[], AppError>> {
    if (!this.#hasTwitterProxy()) {
      return err(
        AppError.upstream(
          "Solana KOL feed requires TWITTER_PROXY_URL to be configured on this server.",
        ),
      );
    }

    const boundedLimit = Math.max(1, Math.min(8, Math.trunc(input.limit)));

    if (input.handle !== undefined && input.handle.trim().length > 0) {
      const cleanHandle = input.handle.trim().replace(/^@+/u, "");

      if (!VALID_X_HANDLE_PATTERN.test(cleanHandle)) {
        return err(
          AppError.validation("Invalid X/Twitter handle format (expected 1-15 alphanumeric characters)."),
        );
      }

      const handlePosts = await this.#fetchSingleHandleTimeline(cleanHandle, boundedLimit);

      if (!handlePosts.ok) {
        return handlePosts;
      }

      return ok(handlePosts.value.slice(0, boundedLimit));
    }

    const tierFilter: KolTierFilter = input.tier ?? "all";
    const feedResult = await this.#getOrWarmCuratedKols();

    if (!feedResult.ok) {
      return feedResult;
    }

    const filtered: SocialPostRecord[] = [];

    for (const post of feedResult.value) {
      if (tierFilter !== "all" && post.tier !== tierFilter) {
        continue;
      }

      filtered.push(post);

      if (filtered.length >= boundedLimit) {
        break;
      }
    }

    return ok(filtered);
  }

  async searchTwitter(input: {
    readonly query: string;
    readonly sortType: "Top" | "Latest";
    readonly limit: number;
  }): Promise<Result<readonly SocialPostRecord[], AppError>> {
    if (!this.#hasTwitterProxy()) {
      return err(
        AppError.upstream(
          "Live X/Twitter search requires TWITTER_PROXY_URL to be configured on this server.",
        ),
      );
    }

    const cleanQuery = input.query.trim();

    if (cleanQuery.length === 0) {
      return ok([]);
    }

    const boundedLimit = Math.max(1, Math.min(10, Math.trunc(input.limit)));

    const hash = new Bun.CryptoHasher("sha256")
      .update(`${input.sortType}:${cleanQuery.toLowerCase()}`)
      .digest("hex")
      .slice(0, 24);

    const cacheKey = `${CACHE_KEYS.searchPrefix}${hash}`;

    const cached = await this.#readCachedPosts(cacheKey);

    if (cached !== undefined) {
      return ok(cached.slice(0, boundedLimit));
    }

    return await this.#coalescePosts(`search:${cacheKey}`, async () => {
      const endpoint = this.#buildProxyUrl("/search");

      endpoint.searchParams.set("q", cleanQuery);
      endpoint.searchParams.set("type", input.sortType);
      endpoint.searchParams.set("count", String(boundedLimit));

      try {
        const response = await fetch(endpoint.toString(), {
          method: "GET",
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        });

        if (!response.ok) {
          this.#logger.warn({
            event: "social.twitter_proxy_http_error",
            statusCode: response.status,
          });

          return err(AppError.upstream(`X/Twitter search returned HTTP ${response.status}.`));
        }

        const parsed = proxyTweetsContainerSchema.safeParse(await response.json());

        if (!parsed.success) {
          return err(AppError.upstream("Unexpected X/Twitter search response payload."));
        }

        let posts = parseProxyTweets(parsed.data);

        if (posts.length === 0 && cleanQuery.startsWith("@")) {
          const maybeHandle = cleanQuery.slice(1).trim();

          if (VALID_X_HANDLE_PATTERN.test(maybeHandle)) {
            const timelineRes = await this.#fetchSingleHandleTimeline(maybeHandle, boundedLimit);

            if (timelineRes.ok) {
              posts = [...timelineRes.value];
            }
          }
        }

        if (posts.length > 0) {
          await this.#writeCachedPosts(cacheKey, posts.slice(0, 10), SEARCH_CACHE_TTL_SEC);
        }

        return ok(posts.slice(0, boundedLimit));
      } catch (error) {
        this.#logger.warn({
          event: "social.twitter_proxy_network_error",
          detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        });

        return err(AppError.upstream("X/Twitter proxy request timed out or failed."));
      }
    });
  }

  async refreshCuratedNewsCache(): Promise<number> {
    if (!this.#hasTwitterProxy()) {
      return 0;
    }

    const fresh = await this.#isMetaFresh(CACHE_KEYS.curatedNewsMeta, CURATED_NEWS_FRESH_SEC);

    if (fresh) {
      return 0;
    }

    return await this.#coalesceRefresh("news", async () => {
      const existing = (await this.#readCachedNews(CACHE_KEYS.curatedNews)) ?? [];
      const seenIds = new Set<string>();
      const collected: CryptoNewsArticleRecord[] = [];

      for (const item of existing) {
        seenIds.add(item.id);
        collected.push(item);
      }

      const fetched = await this.#runConcurrentPool(
        ALL_CURATED_NEWS_ACCOUNTS,
        async (account) => {
          const res = await this.#fetchHandleTweetsFromProxy(account.handle, 8);

          if (!res.ok) {
            return [];
          }

          const mapped: CryptoNewsArticleRecord[] = [];

          for (const post of res.value) {
            const sourceLabel = `@${post.authorHandle}`;

            const categoryLabel =
              account.category === "crypto"
                ? "Crypto"
                : account.category === "business"
                  ? "Business"
                  : "World";

            mapped.push({
              id: post.id,
              title: buildHeadlineFromPostText(sourceLabel, post.text),
              summary: post.text,
              author: post.authorName,
              source: `${categoryLabel} • @${account.handle}`,
              category: account.category,
              url: post.tweetUrl,
              publishedAt: post.createdAt,
              imageUrl: post.authorAvatarUrl,
              sentiment: null,
            });
          }

          return mapped;
        },
      );

      let appendedCount = 0;

      for (const batch of fetched) {
        for (const item of batch) {
          if (!seenIds.has(item.id)) {
            seenIds.add(item.id);
            collected.push(item);
            appendedCount += 1;
          }
        }
      }

      collected.sort((a, b) => parseTimestampMs(b.publishedAt) - parseTimestampMs(a.publishedAt));
      const trimmed = collected.slice(0, CURATED_NEWS_MAX_ITEMS);

      await this.#writeCachedNews(CACHE_KEYS.curatedNews, trimmed, CURATED_NEWS_TTL_SEC);
      await this.#writeRefreshMeta(CACHE_KEYS.curatedNewsMeta, CURATED_NEWS_TTL_SEC);

      this.#logger.info({
        event: "social.curated_news_refreshed",
        detail: `appended=${appendedCount} total=${trimmed.length}`,
      });

      return trimmed.length;
    });
  }

  async refreshCuratedKolCache(): Promise<number> {
    if (!this.#hasTwitterProxy()) {
      return 0;
    }

    const fresh = await this.#isMetaFresh(CACHE_KEYS.curatedKolMeta, CURATED_KOL_FRESH_SEC);

    if (fresh) {
      return 0;
    }

    return await this.#coalesceRefresh("kol", async () => {
      const existing = (await this.#readCachedPosts(CACHE_KEYS.curatedKol)) ?? [];
      const seenIds = new Set<string>();
      const collected: SocialPostRecord[] = [];

      for (const item of existing) {
        seenIds.add(item.id);
        collected.push(item);
      }

      const fetched = await this.#runConcurrentPool(
        SOLANA_KOL_ACCOUNTS,
        async (kol) => {
          const res = await this.#fetchHandleTweetsFromProxy(kol.handle, 6);

          if (!res.ok) {
            return [];
          }

          const enriched: SocialPostRecord[] = [];
          const kolTier: KolTier = kol.tier;

          for (const post of res.value) {
            enriched.push({
              ...post,
              authorName: kol.name,
              tier: kolTier,
              kolCategory: kol.category,
            });
          }

          return enriched;
        },
      );

      let appendedCount = 0;

      for (const batch of fetched) {
        for (const post of batch) {
          if (!seenIds.has(post.id)) {
            seenIds.add(post.id);
            collected.push(post);
            appendedCount += 1;
          }
        }
      }

      collected.sort((a, b) => parseTimestampMs(b.createdAt) - parseTimestampMs(a.createdAt));
      const trimmed = collected.slice(0, CURATED_KOL_MAX_ITEMS);

      await this.#writeCachedPosts(CACHE_KEYS.curatedKol, trimmed, CURATED_KOL_TTL_SEC);
      await this.#writeRefreshMeta(CACHE_KEYS.curatedKolMeta, CURATED_KOL_TTL_SEC);

      this.#logger.info({
        event: "social.curated_kol_refreshed",
        detail: `appended=${appendedCount} total=${trimmed.length}`,
      });

      return trimmed.length;
    });
  }

  async #getOrWarmCuratedNews(): Promise<Result<readonly CryptoNewsArticleRecord[], AppError>> {
    const cached = await this.#readCachedNews(CACHE_KEYS.curatedNews);

    if (cached !== undefined && cached.length > 0) {
      return ok(cached);
    }

    return await this.#coalesceNews("curated-news-warm", async () => {
      await this.refreshCuratedNewsCache();
      const warmed = await this.#readCachedNews(CACHE_KEYS.curatedNews);

      if (warmed !== undefined && warmed.length > 0) {
        return ok(warmed);
      }

      return await this.#getCachedFallbackNews();
    });
  }

  async #getOrWarmCuratedKols(): Promise<Result<readonly SocialPostRecord[], AppError>> {
    const cached = await this.#readCachedPosts(CACHE_KEYS.curatedKol);

    if (cached !== undefined && cached.length > 0) {
      return ok(cached);
    }

    return await this.#coalescePosts("curated-kol-warm", async () => {
      await this.refreshCuratedKolCache();
      const warmed = await this.#readCachedPosts(CACHE_KEYS.curatedKol);

      if (warmed !== undefined && warmed.length > 0) {
        return ok(warmed);
      }

      return err(AppError.upstream("Unable to fetch Solana KOL timeline posts right now."));
    });
  }

  async #getCachedFallbackNews(): Promise<Result<readonly CryptoNewsArticleRecord[], AppError>> {
    const cached = await this.#readCachedNews(CACHE_KEYS.fallbackNews);

    if (cached !== undefined && cached.length > 0) {
      return ok(cached);
    }

    return await this.#coalesceNews("cryptocompare-fallback", async () => {
      try {
        const response = await fetch(CRYPTOCOMPARE_NEWS_URL, {
          method: "GET",
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        });

        if (!response.ok) {
          this.#logger.warn({
            event: "news.cryptocompare_http_error",
            statusCode: response.status,
          });

          return err(AppError.upstream("Crypto news upstream returned an HTTP error."));
        }

        const parsed = cryptoCompareNewsReplySchema.safeParse(await response.json());

        if (!parsed.success || parsed.data.Data === undefined) {
          return err(AppError.upstream("Unexpected response format from crypto news feed."));
        }

        const articles: CryptoNewsArticleRecord[] = [];

        for (const item of parsed.data.Data.slice(0, 30)) {
          const title = item.title?.trim() ?? "";

          if (title.length === 0) {
            continue;
          }

          const sourceName = item.source_info?.name ?? item.source ?? "Crypto News";

          const publishedIso =
            item.published_on !== undefined && item.published_on > 0
              ? new Date(item.published_on * 1000).toISOString()
              : new Date().toISOString();

          articles.push({
            id: String(item.id ?? articles.length + 1),
            title,
            summary: truncateExcerpt(item.body ?? "", 220),
            author: sourceName,
            source: sourceName,
            category: "crypto",
            url: safeHttpsUrlOrNull(item.url),
            publishedAt: publishedIso,
            imageUrl: safeHttpsUrlOrNull(item.imageurl),
            sentiment: null,
          });
        }

        if (articles.length > 0) {
          await this.#writeCachedNews(CACHE_KEYS.fallbackNews, articles, FALLBACK_NEWS_TTL_SEC);
        }

        return ok(articles);
      } catch (error) {
        this.#logger.warn({
          event: "news.cryptocompare_network_error",
          detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        });

        return err(AppError.upstream("Unable to reach live crypto news feed right now."));
      }
    });
  }

  async #fetchSingleHandleTimeline(
    cleanHandle: string,
    limit: number,
  ): Promise<Result<readonly SocialPostRecord[], AppError>> {
    const cacheKey = `${CACHE_KEYS.handlePostsPrefix}${cleanHandle.toLowerCase()}`;
    const cached = await this.#readCachedPosts(cacheKey);

    if (cached !== undefined) {
      return ok(cached.slice(0, limit));
    }

    return await this.#coalescePosts(`handle:${cleanHandle.toLowerCase()}`, async () => {
      const result = await this.#fetchHandleTweetsFromProxy(cleanHandle, Math.max(limit, 8));

      if (result.ok && result.value.length > 0) {
        await this.#writeCachedPosts(cacheKey, result.value, HANDLE_POSTS_TTL_SEC);
      }

      return result;
    });
  }

  async #fetchHandleTweetsFromProxy(
    rawHandle: string,
    count: number,
  ): Promise<Result<readonly SocialPostRecord[], AppError>> {
    const cleanHandle = rawHandle.trim().replace(/^@+/u, "");

    if (!VALID_X_HANDLE_PATTERN.test(cleanHandle)) {
      return err(AppError.validation("Invalid X/Twitter handle format."));
    }

    const userIdResult = await this.#resolveTwitterUserId(cleanHandle);

    if (!userIdResult.ok) {
      return userIdResult;
    }

    const endpoint = this.#buildProxyUrl("/user/tweets");

    endpoint.searchParams.set("user_id", userIdResult.value);
    endpoint.searchParams.set("count", String(count));

    try {
      const response = await fetch(endpoint.toString(), {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      if (!response.ok) {
        this.#logger.warn({
          event: "social.twitter_user_tweets_http_error",
          statusCode: response.status,
          detail: `handle=${cleanHandle}`,
        });

        return err(AppError.upstream(`X/Twitter timeline for @${cleanHandle} failed.`));
      }

      const parsed = proxyTweetsContainerSchema.safeParse(await response.json());

      if (!parsed.success) {
        return err(AppError.upstream("Unexpected X/Twitter timeline response format."));
      }

      return ok(parseProxyTweets(parsed.data, cleanHandle).slice(0, count));
    } catch (error) {
      this.#logger.warn({
        event: "social.twitter_user_tweets_network_error",
        detail: `${cleanHandle}: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
      });

      return err(AppError.upstream("X/Twitter timeline request timed out or failed."));
    }
  }

  async #resolveTwitterUserId(cleanHandle: string): Promise<Result<string, AppError>> {
    const uidCacheKey = `${CACHE_KEYS.userIdPrefix}${cleanHandle.toLowerCase()}`;

    if (this.#cache !== undefined) {
      const cached = await this.#cache.readString(uidCacheKey);

      if (cached.present && cached.value.trim().length > 0) {
        return ok(cached.value.trim());
      }
    }

    const endpoint = this.#buildProxyUrl("/user/info");

    endpoint.searchParams.set("username", cleanHandle);

    try {
      const response = await fetch(endpoint.toString(), {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      if (!response.ok) {
        return err(AppError.upstream(`Failed to resolve @${cleanHandle} on X/Twitter.`));
      }

      const parsed = proxyUserInfoSchema.safeParse(await response.json());

      if (!parsed.success) {
        return err(AppError.upstream(`Unexpected /user/info payload for @${cleanHandle}.`));
      }

      const restId = extractRestIdFromUserInfo(parsed.data);

      if (restId === undefined) {
        return err(AppError.notFound(`X/Twitter account @${cleanHandle} was not found.`));
      }

      if (this.#cache !== undefined) {
        await this.#cache.writeString({
          key: uidCacheKey,
          value: restId,
          ttlSeconds: USER_ID_TTL_SEC,
        });
      }

      return ok(restId);
    } catch (error) {
      this.#logger.warn({
        event: "social.twitter_user_info_error",
        detail: `${cleanHandle}: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
      });

      return err(AppError.upstream("X/Twitter user lookup timed out or failed."));
    }
  }

  async #runConcurrentPool<TInput, TOutput>(
    items: readonly TInput[],
    worker: (item: TInput) => Promise<TOutput>,
  ): Promise<TOutput[]> {
    const results: TOutput[] = [];
    let nextIndex = 0;

    const runWorker = async (): Promise<void> => {
      while (nextIndex < items.length) {
        const currentIndex = nextIndex;
        nextIndex += 1;

        const currentItem = items[currentIndex];

        if (currentItem === undefined) {
          continue;
        }

        const out = await worker(currentItem);
        results.push(out);

        if (this.#paceDelayMs > 0 && nextIndex < items.length) {
          await Bun.sleep(this.#paceDelayMs);
        }
      }
    };

    const workers: Promise<void>[] = [];
    const workerCount = Math.min(REFRESH_CONCURRENCY, items.length);

    for (let i = 0; i < workerCount; i += 1) {
      workers.push(runWorker());
    }

    await Promise.all(workers);

    return results;
  }

  async #coalesceNews(
    key: string,
    producer: () => Promise<Result<readonly CryptoNewsArticleRecord[], AppError>>,
  ): Promise<Result<readonly CryptoNewsArticleRecord[], AppError>> {
    const active = this.#newsInFlight.get(key);

    if (active !== undefined) {
      return await active;
    }

    const promise = producer().finally(() => {
      this.#newsInFlight.delete(key);
    });

    this.#newsInFlight.set(key, promise);

    return await promise;
  }

  async #coalescePosts(
    key: string,
    producer: () => Promise<Result<readonly SocialPostRecord[], AppError>>,
  ): Promise<Result<readonly SocialPostRecord[], AppError>> {
    const active = this.#postsInFlight.get(key);

    if (active !== undefined) {
      return await active;
    }

    const promise = producer().finally(() => {
      this.#postsInFlight.delete(key);
    });

    this.#postsInFlight.set(key, promise);

    return await promise;
  }

  async #coalesceRefresh(key: string, producer: () => Promise<number>): Promise<number> {
    const active = this.#refreshInFlight.get(key);

    if (active !== undefined) {
      return await active;
    }

    const promise = producer().finally(() => {
      this.#refreshInFlight.delete(key);
    });

    this.#refreshInFlight.set(key, promise);

    return await promise;
  }

  async #isMetaFresh(metaKey: string, maxAgeSec: number): Promise<boolean> {
    if (this.#cache === undefined) {
      return false;
    }

    const cached = await this.#cache.readString(metaKey);

    if (!cached.present) {
      return false;
    }

    try {
      const parsed = refreshMetaSchema.safeParse(JSON.parse(cached.value));

      if (!parsed.success) {
        return false;
      }

      const ageSec = (this.#nowMs() - parsed.data.refreshedAtMs) / 1000;

      return ageSec >= 0 && ageSec < maxAgeSec;
    } catch {
      return false;
    }
  }

  async #writeRefreshMeta(metaKey: string, ttlSeconds: number): Promise<void> {
    if (this.#cache === undefined) {
      return;
    }

    await this.#cache.writeString({
      key: metaKey,
      value: JSON.stringify({ refreshedAtMs: this.#nowMs() }),
      ttlSeconds,
    });
  }

  async #readCachedNews(key: string): Promise<readonly CryptoNewsArticleRecord[] | undefined> {
    if (this.#cache === undefined) {
      return undefined;
    }

    const raw = await this.#cache.readString(key);

    if (!raw.present) {
      return undefined;
    }

    try {
      const parsed = z.array(cachedNewsArticleSchema).safeParse(JSON.parse(raw.value));

      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  async #writeCachedNews(
    key: string,
    items: readonly CryptoNewsArticleRecord[],
    ttlSeconds: number,
  ): Promise<void> {
    if (this.#cache === undefined) {
      return;
    }

    await this.#cache.writeString({
      key,
      value: JSON.stringify(items),
      ttlSeconds,
    });
  }

  async #readCachedPosts(key: string): Promise<readonly SocialPostRecord[] | undefined> {
    if (this.#cache === undefined) {
      return undefined;
    }

    const raw = await this.#cache.readString(key);

    if (!raw.present) {
      return undefined;
    }

    try {
      const parsed = z.array(cachedSocialPostSchema).safeParse(JSON.parse(raw.value));

      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  async #writeCachedPosts(
    key: string,
    items: readonly SocialPostRecord[],
    ttlSeconds: number,
  ): Promise<void> {
    if (this.#cache === undefined) {
      return;
    }

    await this.#cache.writeString({
      key,
      value: JSON.stringify(items),
      ttlSeconds,
    });
  }
}
