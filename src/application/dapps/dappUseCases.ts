import { z } from "zod";

import { CURATED_SOLANA_DAPPS } from "@/domain/dapps/curatedSolanaDapps.ts";
import type {
  CuratedDappRecord,
  DappCategorySummary,
  DappExploreSection,
  DappVisitRepository,
  RankedDappView,
} from "@/domain/dapps/ports.ts";
import type { KeyValueCache } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const VISIT_COUNTS_CACHE_KEY = "dapps:visit_counts";

const VISIT_COUNTS_CACHE_TTL_SECONDS = 60;

const FEATURED_SECTION_LIMIT = 10;

export interface DappServiceDependencies {
  readonly visitRepository: DappVisitRepository;
  readonly cache: KeyValueCache;
  readonly logger: Logger;
  readonly catalog?: readonly CuratedDappRecord[] | undefined;
}

export interface DappListQuery {
  readonly category?: string | undefined;
  readonly search?: string | undefined;
  readonly limit: number;
  readonly offset: number;
}

export interface RecordDappVisitInput {
  readonly dappId?: string | undefined;
  readonly url?: string | undefined;
}

function normalizeCategoryId(category: string): string {
  return category.trim().toLowerCase().replace(/\s+/gu, "-");
}

function matchesCategoryFilter(dappCategory: string, rawFilter?: string): boolean {
  if (rawFilter === undefined) {
    return true;
  }

  const normalized = rawFilter.trim().toLowerCase();

  if (normalized.length === 0 || normalized === "all") {
    return true;
  }

  return (
    dappCategory.toLowerCase() === normalized ||
    normalizeCategoryId(dappCategory) === normalized
  );
}

export class DappDirectoryApplicationService {
  readonly #visitRepository: DappVisitRepository;
  readonly #cache: KeyValueCache;
  readonly #logger: Logger;
  readonly #catalog: readonly CuratedDappRecord[];
  readonly #bySlug: ReadonlyMap<string, CuratedDappRecord>;
  readonly #byDomain: ReadonlyMap<string, CuratedDappRecord>;

  constructor(deps: DappServiceDependencies) {
    this.#visitRepository = deps.visitRepository;
    this.#cache = deps.cache;
    this.#logger = deps.logger;
    this.#catalog = deps.catalog ?? CURATED_SOLANA_DAPPS;

    const slugMap = new Map<string, CuratedDappRecord>();
    const domainMap = new Map<string, CuratedDappRecord>();

    for (const item of this.#catalog) {
      slugMap.set(item.slug.toLowerCase(), item);
      slugMap.set(item.id.toLowerCase(), item);
      domainMap.set(item.domain.toLowerCase(), item);
    }

    this.#bySlug = slugMap;
    this.#byDomain = domainMap;
  }

  async getExploreFeed(
    rawCategory?: string,
  ): Promise<{ readonly country: string; readonly sections: readonly DappExploreSection[] }> {
    const ranked = await this.#buildRankedCatalog(rawCategory);

    if (ranked.length === 0) {
      return { country: "GLOBAL", sections: [] };
    }

    const featured = ranked.slice(0, FEATURED_SECTION_LIMIT);
    const remaining = ranked.slice(FEATURED_SECTION_LIMIT);

    const sections: DappExploreSection[] = [
      {
        type: "preferred",
        label: "Featured on Solana",
        dapps: featured,
      },
    ];

    if (remaining.length > 0) {
      sections.push({
        type: "global",
        label: "Popular Solana dApps",
        dapps: remaining,
      });
    }

    return { country: "GLOBAL", sections };
  }

  async listDapps(
    query: DappListQuery,
  ): Promise<{ readonly items: readonly RankedDappView[]; readonly total: number }> {
    const ranked = await this.#buildRankedCatalog(query.category);
    const searchTerm = query.search?.trim().toLowerCase() ?? "";

    const filtered: RankedDappView[] = [];

    for (const dapp of ranked) {
      if (searchTerm.length > 0) {
        const haystack =
          `${dapp.name} ${dapp.domain} ${dapp.slug} ${dapp.category} ${dapp.description}`.toLowerCase();

        if (!haystack.includes(searchTerm)) {
          continue;
        }
      }

      filtered.push(dapp);
    }

    const boundedLimit = Math.max(1, Math.min(100, Math.trunc(query.limit)));
    const boundedOffset = Math.max(0, Math.trunc(query.offset));

    return {
      items: filtered.slice(boundedOffset, boundedOffset + boundedLimit),
      total: filtered.length,
    };
  }

  listCategories(): readonly DappCategorySummary[] {
    const counts = new Map<string, number>();

    for (const item of this.#catalog) {
      counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
    }

    const summaries: DappCategorySummary[] = [];

    for (const [name, count] of counts.entries()) {
      summaries.push({
        id: normalizeCategoryId(name),
        name,
        count,
      });
    }

    summaries.sort((left, right) => right.count - left.count || left.name.localeCompare(right.name));

    return summaries;
  }

  async recordVisit(
    input: RecordDappVisitInput,
  ): Promise<Result<{ readonly recorded: boolean; readonly slug?: string | undefined }, AppError>> {
    const matched = this.#resolveCatalogEntry(input);

    if (matched === undefined) {
      return err(
        AppError.validation("Provide a valid catalog dapp_id or https URL belonging to a listed dApp."),
      );
    }

    try {
      await this.#visitRepository.recordVisit(matched.slug);
      await this.#cache.remove(VISIT_COUNTS_CACHE_KEY);

      return ok({ recorded: true, slug: matched.slug });
    } catch (error) {
      this.#logger.error({
        event: "dapps.record_visit_failed",
        detail: `slug=${matched.slug} ${error instanceof Error ? error.message : String(error)}`,
      });

      return err(AppError.internal("Unable to record dApp visit at this time."));
    }
  }

  #resolveCatalogEntry(input: RecordDappVisitInput): CuratedDappRecord | undefined {
    const rawId = input.dappId?.trim().toLowerCase() ?? "";

    if (rawId.length > 0) {
      const byId = this.#bySlug.get(rawId);

      if (byId !== undefined) {
        return byId;
      }
    }

    const rawUrl = input.url?.trim() ?? "";

    if (rawUrl.length > 0) {
      try {
        const parsed = new URL(rawUrl);

        if (parsed.protocol !== "https:") {
          return undefined;
        }

        const host = parsed.hostname.toLowerCase().replace(/^www\./u, "");

        return this.#byDomain.get(host);
      } catch (error) {
        this.#logger.warn({
          event: "dapps.invalid_visit_url",
          detail: error instanceof Error ? error.message : String(error),
        });

        return undefined;
      }
    }

    return undefined;
  }

  async #buildRankedCatalog(rawCategory?: string): Promise<readonly RankedDappView[]> {
    const visitsBySlug = await this.#loadVisitCounts();

    const candidates: {
      readonly record: CuratedDappRecord;
      readonly visits: number;
    }[] = [];

    for (const record of this.#catalog) {
      if (!matchesCategoryFilter(record.category, rawCategory)) {
        continue;
      }

      candidates.push({
        record,
        visits: visitsBySlug.get(record.slug) ?? 0,
      });
    }

    candidates.sort((left, right) => {
      if (right.visits !== left.visits) {
        return right.visits - left.visits;
      }

      return left.record.baseRank - right.record.baseRank;
    });

    const ranked: RankedDappView[] = [];

    for (let idx = 0; idx < candidates.length; idx += 1) {
      const entry = candidates[idx];

      if (entry === undefined) {
        continue;
      }

      ranked.push({
        id: entry.record.id,
        slug: entry.record.slug,
        domain: entry.record.domain,
        url: entry.record.url,
        name: entry.record.name,
        category: entry.record.category,
        description: entry.record.description,
        imageUrl: entry.record.imageUrl,
        icon: entry.record.icon,
        tags: entry.record.tags,
        isVerified: entry.record.isVerified,
        rank: idx + 1,
        visits: entry.visits,
      });
    }

    return ranked;
  }

  async #loadVisitCounts(): Promise<ReadonlyMap<string, number>> {
    const cached = await this.#cache.readString(VISIT_COUNTS_CACHE_KEY);

    if (cached.present) {
      try {
        const parsed = z.record(z.string(), z.number().nonnegative()).safeParse(
          JSON.parse(cached.value),
        );

        if (parsed.success) {
          return new Map(Object.entries(parsed.data));
        }

        this.#logger.warn({
          event: "dapps.visit_cache_schema_evicted",
          detail: VISIT_COUNTS_CACHE_KEY,
        });
        await this.#cache.remove(VISIT_COUNTS_CACHE_KEY);
      } catch (error) {
        this.#logger.warn({
          event: "dapps.visit_cache_corrupt_evicted",
          detail: error instanceof Error ? error.message : String(error),
        });
        await this.#cache.remove(VISIT_COUNTS_CACHE_KEY);
      }
    }

    try {
      const counts = await this.#visitRepository.listVisitCounts();

      await this.#cache.writeString({
        key: VISIT_COUNTS_CACHE_KEY,
        value: JSON.stringify(Object.fromEntries(counts)),
        ttlSeconds: VISIT_COUNTS_CACHE_TTL_SECONDS,
      });

      return counts;
    } catch (error) {
      this.#logger.error({
        event: "dapps.visit_counts_db_error",
        detail: error instanceof Error ? error.message : String(error),
      });

      return new Map();
    }
  }
}
