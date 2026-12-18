import { z } from "zod";

import type { DeepSeekConfig } from "@/config/environment.ts";
import type {
  WebFetchResponse,
  WebResearchGateway,
  WebSearchResponse,
  WebSearchResultItem,
} from "@/domain/ai/ports.ts";
import type { KeyValueCache } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const UPSTREAM_TIMEOUT_MS = 12_000;

const SEARCH_CACHE_TTL_SEC = 300;

const FETCH_CACHE_TTL_SEC = 900;

const MAX_SEARCH_COUNT = 20;

const MAX_QUERY_CHARS = 1_000;

const MAX_URL_CHARS = 2_048;

const MAX_FETCH_CONTENT_CHARS = 12_000;

const MAX_SEARCH_ITEM_CONTENT_CHARS = 2_000;

const searchResultItemSchema = z.object({
  rerank_score: z.number().default(0),
  title: z.string().default(""),
  url: z.string().default(""),
  snippet: z.string().default(""),
  summary: z.string().default(""),
  content: z.string().default(""),
  site_name: z.string().nullable().default(null),
  site_icon: z.string().nullable().optional(),
  date: z.string().nullable().default(null),
  authority: z.number().int().default(-1),
});

const searchReplySchema = z.object({
  results: z.array(searchResultItemSchema),
});

const fetchReplySchema = z.object({
  title: z.string().default(""),
  content: z.string().default(""),
});

const cachedSearchSchema = z.object({
  query: z.string(),
  results: z.array(
    z.object({
      title: z.string(),
      url: z.string(),
      snippet: z.string(),
      summary: z.string(),
      content: z.string(),
      siteName: z.string().nullable(),
      date: z.string().nullable(),
      authority: z.number(),
      rerankScore: z.number(),
    }),
  ),
});

const cachedFetchSchema = z.object({
  url: z.string(),
  title: z.string(),
  content: z.string(),
});

const deepSeekErrorEnvelopeSchema = z.object({
  error: z
    .object({
      message: z.string().optional(),
      code: z.string().optional(),
    })
    .optional(),
});

function sha256Hex(value: string): string {
  const hasher = new Bun.CryptoHasher("sha256");

  hasher.update(value);

  return hasher.digest("hex");
}

function validatePublicFetchUrl(rawUrl: string): Result<string, AppError> {
  const trimmed = rawUrl.trim();

  if (trimmed.length === 0 || trimmed.length > MAX_URL_CHARS) {
    return err(AppError.validation("URL must be a non-empty HTTP/HTTPS URL (max 2048 chars)."));
  }

  let parsed: URL;

  try {
    parsed = new URL(trimmed);
  } catch {
    return err(AppError.validation("Invalid URL syntax for web page fetch."));
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return err(AppError.validation("Only http:// and https:// URLs are allowed."));
  }

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return err(AppError.validation("URLs containing embedded credentials are not allowed."));
  }

  if (parsed.hostname.trim().length === 0) {
    return err(AppError.validation("URL must specify a valid host."));
  }

  return ok(parsed.toString());
}

export class HttpDeepSeekWebResearchClient implements WebResearchGateway {
  readonly #baseUrl: string;
  readonly #apiKey: string;
  readonly #enabled: boolean;
  readonly #cache: KeyValueCache | undefined;
  readonly #logger: Logger;

  constructor(config: DeepSeekConfig, logger: Logger, cache?: KeyValueCache) {
    this.#baseUrl = config.apiBaseUrl.replace(/\/+$/u, "");
    this.#apiKey = config.apiKey.trim();
    this.#enabled = config.enabled;
    this.#cache = cache;
    this.#logger = logger;
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  async searchWeb(input: {
    readonly query: string;
    readonly count?: number | undefined;
    readonly needContent?: boolean | undefined;
    readonly originalQuestion?: string | undefined;
  }): Promise<Result<WebSearchResponse, AppError>> {
    if (!this.#enabled) {
      return err(
        AppError.upstream("DeepSeek Search API is not configured (DEEPSEEK_API_KEY missing)."),
      );
    }

    const cleanQuery = input.query.trim().slice(0, MAX_QUERY_CHARS);

    if (cleanQuery.length === 0) {
      return err(AppError.validation("Search query must not be empty."));
    }

    const boundedCount = Math.max(1, Math.min(MAX_SEARCH_COUNT, Math.trunc(input.count ?? 6)));
    const needContent = input.needContent ?? false;
    const cacheKey = `web:search:v1:${sha256Hex(`${cleanQuery}|${String(boundedCount)}|${String(needContent)}`)}`;

    if (this.#cache !== undefined) {
      const cached = await this.#cache.readString(cacheKey);

      if (cached.present) {
        try {
          const parsed = cachedSearchSchema.safeParse(JSON.parse(cached.value));

          if (parsed.success) {
            return ok(parsed.data);
          }
        } catch {
          // Ignore malformed cache payload and fetch fresh.
        }
      }
    }

    const cleanOriginal = input.originalQuestion?.trim().slice(0, MAX_QUERY_CHARS);

    const bodyPayload: {
      readonly query: string;
      readonly count: number;
      readonly need_content: boolean;
      readonly ori_question?: string | undefined;
    } =
      cleanOriginal !== undefined && cleanOriginal.length > 0
        ? {
            query: cleanQuery,
            count: boundedCount,
            need_content: needContent,
            ori_question: cleanOriginal,
          }
        : {
            query: cleanQuery,
            count: boundedCount,
            need_content: needContent,
          };

    try {
      const response = await fetch(`${this.#baseUrl}/v1/tools/search`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.#apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(bodyPayload),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      if (!response.ok) {
        const errBody = await this.#extractErrorDetail(response);

        this.#logger.warn({
          event: "deepseek.search_http_error",
          statusCode: response.status,
          detail: errBody,
        });

        return err(AppError.upstream(`DeepSeek Search API failed (HTTP ${String(response.status)}).`));
      }

      const parsed = searchReplySchema.safeParse(await response.json());

      if (!parsed.success) {
        this.#logger.warn({
          event: "deepseek.search_schema_mismatch",
          detail: parsed.error.issues.map((issue) => issue.message).join("; "),
        });

        return err(AppError.upstream("Unexpected DeepSeek Search API response format."));
      }

      const mapped: WebSearchResultItem[] = [];

      for (const item of parsed.data.results) {
        mapped.push({
          title: item.title,
          url: item.url,
          snippet: item.snippet,
          summary: item.summary,
          content: item.content.slice(0, MAX_SEARCH_ITEM_CONTENT_CHARS),
          siteName: item.site_name,
          date: item.date,
          authority: item.authority,
          rerankScore: item.rerank_score,
        });
      }

      const result: WebSearchResponse = {
        query: cleanQuery,
        results: mapped,
      };

      if (this.#cache !== undefined && mapped.length > 0) {
        await this.#cache.writeString({
          key: cacheKey,
          value: JSON.stringify(result),
          ttlSeconds: SEARCH_CACHE_TTL_SEC,
        });
      }

      return ok(result);
    } catch (error) {
      this.#logger.warn({
        event: "deepseek.search_network_error",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("DeepSeek Search API request timed out or failed."));
    }
  }

  async fetchWebPage(input: { readonly url: string }): Promise<Result<WebFetchResponse, AppError>> {
    if (!this.#enabled) {
      return err(
        AppError.upstream("DeepSeek Fetch API is not configured (DEEPSEEK_API_KEY missing)."),
      );
    }

    const validUrl = validatePublicFetchUrl(input.url);

    if (!validUrl.ok) {
      return validUrl;
    }

    const cacheKey = `web:fetch:v1:${sha256Hex(validUrl.value)}`;

    if (this.#cache !== undefined) {
      const cached = await this.#cache.readString(cacheKey);

      if (cached.present) {
        try {
          const parsed = cachedFetchSchema.safeParse(JSON.parse(cached.value));

          if (parsed.success) {
            return ok(parsed.data);
          }
        } catch {
          // Ignore malformed cache payload and fetch fresh.
        }
      }
    }

    try {
      const response = await fetch(`${this.#baseUrl}/v1/tools/fetch`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.#apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ url: validUrl.value }),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      if (!response.ok) {
        const errBody = await this.#extractErrorDetail(response);

        this.#logger.warn({
          event: "deepseek.fetch_http_error",
          statusCode: response.status,
          detail: errBody,
        });

        return err(AppError.upstream(`DeepSeek Fetch API failed (HTTP ${String(response.status)}).`));
      }

      const parsed = fetchReplySchema.safeParse(await response.json());

      if (!parsed.success) {
        this.#logger.warn({
          event: "deepseek.fetch_schema_mismatch",
          detail: parsed.error.issues.map((issue) => issue.message).join("; "),
        });

        return err(AppError.upstream("Unexpected DeepSeek Fetch API response format."));
      }

      const result: WebFetchResponse = {
        url: validUrl.value,
        title: parsed.data.title,
        content: parsed.data.content.slice(0, MAX_FETCH_CONTENT_CHARS),
      };

      if (this.#cache !== undefined && result.content.length > 0) {
        await this.#cache.writeString({
          key: cacheKey,
          value: JSON.stringify(result),
          ttlSeconds: FETCH_CACHE_TTL_SEC,
        });
      }

      return ok(result);
    } catch (error) {
      this.#logger.warn({
        event: "deepseek.fetch_network_error",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("DeepSeek Fetch API request timed out or failed."));
    }
  }

  async #extractErrorDetail(response: Response): Promise<string> {
    try {
      const parsed = deepSeekErrorEnvelopeSchema.safeParse(await response.json());

      if (parsed.success && parsed.data.error?.message !== undefined) {
        return parsed.data.error.message.slice(0, 200);
      }
    } catch {
      // Ignore non-JSON error bodies.
    }

    return `http_${String(response.status)}`;
  }
}
