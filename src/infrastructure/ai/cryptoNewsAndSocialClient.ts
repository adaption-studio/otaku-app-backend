import { z } from "zod";

import type { SocialFeedConfig } from "@/config/environment.ts";
import type {
  CryptoNewsAndSocialGateway,
  CryptoNewsArticleRecord,
  SocialPostRecord,
} from "@/domain/ai/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const UPSTREAM_TIMEOUT_MS = 8_000;

const CRYPTOCOMPARE_NEWS_URL =
  "https://min-api.cryptocompare.com/data/v2/news/?lang=EN&categories=SOL,Blockchain,Trading";

const cryptoCompareNewsItemSchema = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  title: z.string().optional(),
  body: z.string().optional(),
  url: z.string().nullable().optional(),
  imageurl: z.string().nullable().optional(),
  published_on: z.number().optional(),
  source_info: z
    .object({
      name: z.string().optional(),
    })
    .optional(),
  source: z.string().optional(),
});

const cryptoCompareNewsReplySchema = z.object({
  Data: z.array(cryptoCompareNewsItemSchema).optional(),
});

const proxyTweetSchema = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  id_str: z.string().optional(),
  text: z.string().optional(),
  full_text: z.string().optional(),
  created_at: z.string().optional(),
  favorite_count: z.number().nullable().optional(),
  retweet_count: z.number().nullable().optional(),
  reply_count: z.number().nullable().optional(),
  user: z
    .object({
      name: z.string().optional(),
      screen_name: z.string().optional(),
      profile_image_url_https: z.string().nullable().optional(),
      verified: z.boolean().optional(),
      is_blue_verified: z.boolean().optional(),
    })
    .optional(),
});

const proxyTwitterReplySchema = z.union([
  z.array(proxyTweetSchema),
  z.object({
    tweets: z.array(proxyTweetSchema).optional(),
    results: z.array(proxyTweetSchema).optional(),
    data: z.array(proxyTweetSchema).optional(),
  }),
]);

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

function mapProxyTweetToPost(item: z.infer<typeof proxyTweetSchema>): SocialPostRecord | undefined {
  const text = (item.full_text ?? item.text ?? "").trim();

  if (text.length === 0) {
    return undefined;
  }

  const handle = (item.user?.screen_name ?? "solana").replace(/^@+/u, "").trim() || "solana";
  const postId = String(item.id_str ?? item.id ?? Bun.randomUUIDv7());

  return {
    id: postId,
    authorName: item.user?.name?.trim() || handle,
    authorHandle: handle,
    authorAvatarUrl: safeHttpsUrlOrNull(item.user?.profile_image_url_https),
    verified: Boolean(item.user?.verified || item.user?.is_blue_verified),
    text: text.slice(0, 500),
    createdAt: item.created_at ?? new Date().toISOString(),
    likes: item.favorite_count ?? null,
    retweets: item.retweet_count ?? null,
    replies: item.reply_count ?? null,
    tweetUrl: `https://x.com/${encodeURIComponent(handle)}/status/${encodeURIComponent(postId)}`,
  };
}

export class HttpCryptoNewsAndSocialClient implements CryptoNewsAndSocialGateway {
  readonly #config: SocialFeedConfig;
  readonly #logger: Logger;

  constructor(config: SocialFeedConfig, logger: Logger) {
    this.#config = config;
    this.#logger = logger;
  }

  async fetchLatestCryptoNews(input: {
    readonly query?: string | undefined;
    readonly limit: number;
  }): Promise<Result<readonly CryptoNewsArticleRecord[], AppError>> {
    const boundedLimit = Math.max(1, Math.min(8, Math.trunc(input.limit)));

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

      const needle = input.query?.trim().toLowerCase() ?? "";
      const articles: CryptoNewsArticleRecord[] = [];

      for (const item of parsed.data.Data) {
        const title = item.title?.trim() ?? "";

        if (title.length === 0) {
          continue;
        }

        const summary = (item.body ?? "").trim().replace(/\s+/gu, " ").slice(0, 240);

        if (
          needle.length > 0 &&
          !title.toLowerCase().includes(needle) &&
          !summary.toLowerCase().includes(needle)
        ) {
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
          summary,
          author: sourceName,
          source: sourceName,
          url: safeHttpsUrlOrNull(item.url),
          publishedAt: publishedIso,
          imageUrl: safeHttpsUrlOrNull(item.imageurl),
          sentiment: null,
        });

        if (articles.length >= boundedLimit) {
          break;
        }
      }

      return ok(articles);
    } catch (error) {
      this.#logger.warn({
        event: "news.cryptocompare_network_error",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("Unable to reach live crypto news feed right now."));
    }
  }

  async fetchSolanaKolPosts(input: {
    readonly handle?: string | undefined;
    readonly limit: number;
  }): Promise<Result<readonly SocialPostRecord[], AppError>> {
    const cleanHandle = (input.handle ?? "solana").replace(/^@+/u, "").trim();
    const query = cleanHandle.length > 0 ? `from:${cleanHandle}` : "Solana";

    return await this.searchTwitter({
      query,
      sortType: "Latest",
      limit: input.limit,
    });
  }

  async searchTwitter(input: {
    readonly query: string;
    readonly sortType: "Top" | "Latest";
    readonly limit: number;
  }): Promise<Result<readonly SocialPostRecord[], AppError>> {
    if (this.#config.twitterProxyUrl.length === 0) {
      return err(
        AppError.upstream(
          "Live X/Twitter search requires TWITTER_PROXY_URL to be configured on this server.",
        ),
      );
    }

    const boundedLimit = Math.max(1, Math.min(10, Math.trunc(input.limit)));

    const endpoint = new URL(
      `${this.#config.twitterProxyUrl}${this.#config.twitterProxyPathPrefix}/search`,
    );

    endpoint.searchParams.set("query", input.query.trim());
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

      const parsed = proxyTwitterReplySchema.safeParse(await response.json());

      if (!parsed.success) {
        return err(AppError.upstream("Unexpected X/Twitter search response payload."));
      }

      const rawItems = Array.isArray(parsed.data)
        ? parsed.data
        : (parsed.data.tweets ?? parsed.data.results ?? parsed.data.data ?? []);

      const posts: SocialPostRecord[] = [];

      for (const raw of rawItems) {
        const post = mapProxyTweetToPost(raw);

        if (post !== undefined) {
          posts.push(post);
        }

        if (posts.length >= boundedLimit) {
          break;
        }
      }

      return ok(posts);
    } catch (error) {
      this.#logger.warn({
        event: "social.twitter_proxy_network_error",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("X/Twitter proxy request timed out or failed."));
    }
  }
}
