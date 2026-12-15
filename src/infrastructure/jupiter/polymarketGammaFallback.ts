import { z } from "zod";

import type { PredictionMarketsQuery } from "@/domain/prediction/ports.ts";
import { jsonValueSchema, type JsonObject, type JsonValue } from "@/shared/json.ts";

const POLYMARKET_GAMMA_ORIGIN = "https://gamma-api.polymarket.com";

const POLYMARKET_TIMEOUT_MS = 8_000;

const gammaTagSchema = z.object({
  slug: z.string().nullish(),
  label: z.string().nullish(),
});

const gammaMarketSchema = z.object({
  id: z.union([z.string(), z.number()]).transform(String),
  question: z.string().nullish(),
  groupItemTitle: z.string().nullish(),
  slug: z.string().nullish(),
  description: z.string().nullish(),
  endDate: z.string().nullish(),
  image: z.string().nullish(),
  icon: z.string().nullish(),
  outcomePrices: z.union([z.string(), z.array(z.union([z.string(), z.number()]))]).nullish(),
  volume: z.union([z.string(), z.number()]).nullish(),
  volumeNum: z.number().nullish(),
  active: z.boolean().nullish(),
  closed: z.boolean().nullish(),
  events: z
    .array(
      z.object({
        id: z.union([z.string(), z.number()]).transform(String),
        slug: z.string().nullish(),
      }),
    )
    .nullish(),
});

const gammaEventSchema = z.object({
  id: z.union([z.string(), z.number()]).transform(String),
  slug: z.string().nullish(),
  title: z.string().nullish(),
  description: z.string().nullish(),
  endDate: z.string().nullish(),
  image: z.string().nullish(),
  icon: z.string().nullish(),
  active: z.boolean().nullish(),
  closed: z.boolean().nullish(),
  volume: z.union([z.string(), z.number()]).nullish(),
  volume24hr: z.union([z.string(), z.number()]).nullish(),
  tags: z.array(gammaTagSchema).nullish(),
  markets: z.array(gammaMarketSchema).nullish(),
});

const gammaEventListSchema = z.array(gammaEventSchema);

const priceArraySchema = z.array(z.union([z.string(), z.number()]));

type GammaMarket = z.infer<typeof gammaMarketSchema>;

type GammaEvent = z.infer<typeof gammaEventSchema>;

function toFiniteNumber(raw: string | number | null | undefined): number {
  if (raw === null || raw === undefined) {
    return 0;
  }

  const parsed = Number(raw);

  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function toMicroUsd(usd: number): number {
  return Math.round(Math.max(0, usd) * 1_000_000);
}

function parseOutcomePrices(raw: GammaMarket["outcomePrices"]): readonly [number, number] {
  if (raw === null || raw === undefined) {
    return [0.5, 0.5];
  }

  let parsedArray: ReadonlyArray<string | number> = [];

  if (Array.isArray(raw)) {
    parsedArray = raw;
  } else if (raw.trim().length > 0) {
    try {
      const decoded = priceArraySchema.safeParse(JSON.parse(raw));

      if (decoded.success) {
        parsedArray = decoded.data;
      }
    } catch {
      return [0.5, 0.5];
    }
  }

  const yes = Number(parsedArray[0]);
  const no = Number(parsedArray[1]);

  if (Number.isFinite(yes) && yes >= 0 && yes <= 1) {
    const resolvedNo = Number.isFinite(no) && no >= 0 && no <= 1 ? no : Math.max(0, 1 - yes);

    return [yes, resolvedNo];
  }

  return [0.5, 0.5];
}

function toUnixSeconds(isoDate: string | null | undefined): number | null {
  if (isoDate === null || isoDate === undefined || isoDate.length === 0) {
    return null;
  }

  const ms = Date.parse(isoDate);

  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function mapGammaMarketToJupiterChild(market: GammaMarket, fallbackImage: string | null): JsonObject {
  const [yesPrice, noPrice] = parseOutcomePrices(market.outcomePrices);
  const volumeUsd = market.volumeNum ?? toFiniteNumber(market.volume);
  const title = market.groupItemTitle?.trim() || market.question?.trim() || `POLY-${market.id}`;
  const closeTime = toUnixSeconds(market.endDate);
  const status = market.closed === true ? "closed" : "open";

  return {
    marketId: `POLY-${market.id}`,
    title,
    provider: "polymarket",
    status,
    result: market.closed === true ? (yesPrice >= 0.99 ? "yes" : "no") : null,
    closeTime,
    rulesPrimary: market.description ?? "",
    imageUrl: market.image ?? market.icon ?? fallbackImage,
    pricing: {
      buyYesPriceUsd: toMicroUsd(yesPrice),
      buyNoPriceUsd: toMicroUsd(noPrice),
      sellYesPriceUsd: toMicroUsd(Math.max(0, yesPrice - 0.005)),
      sellNoPriceUsd: toMicroUsd(Math.max(0, noPrice - 0.005)),
      volume: volumeUsd,
    },
  };
}

function mapGammaEventToJupiterEvent(event: GammaEvent): JsonObject {
  const eventImage = event.image ?? event.icon ?? null;
  const rawMarkets = event.markets ?? [];
  const openMarkets: GammaMarket[] = [];

  for (const child of rawMarkets) {
    if (child.closed !== true) {
      openMarkets.push(child);
    }
  }

  const selectedMarkets = openMarkets.length > 0 ? openMarkets : rawMarkets;
  const mappedMarkets: JsonValue[] = [];

  for (const child of selectedMarkets) {
    mappedMarkets.push(mapGammaMarketToJupiterChild(child, eventImage));
  }

  const category = event.tags?.[0]?.slug ?? event.tags?.[0]?.label?.toLowerCase() ?? "prediction";
  const volumeUsd = toFiniteNumber(event.volume);
  const volume24hr = toFiniteNumber(event.volume24hr);

  return {
    eventId: `POLY-${event.id}`,
    category,
    isActive: event.closed !== true && event.active !== false,
    isLive: event.active === true && event.closed !== true,
    volumeUsd: String(toMicroUsd(volumeUsd)),
    volume24hr: String(toMicroUsd(volume24hr)),
    closeCondition: event.description ?? "",
    metadata: {
      eventId: `POLY-${event.id}`,
      title: event.title ?? event.slug ?? `POLY-${event.id}`,
      imageUrl: eventImage,
      series: "Polymarket",
      isLive: event.active === true && event.closed !== true,
      closeTime: toUnixSeconds(event.endDate),
    },
    markets: mappedMarkets,
  };
}

function extractPolymarketNumericId(id: string): string | null {
  const trimmed = id.trim();

  if (/^POLY-(\d+)$/iu.test(trimmed)) {
    return trimmed.slice(5);
  }

  if (/^\d+$/u.test(trimmed)) {
    return trimmed;
  }

  return null;
}

async function fetchGammaJson(path: string, searchParams?: URLSearchParams): Promise<JsonValue | null> {
  const url = new URL(path, POLYMARKET_GAMMA_ORIGIN);

  if (searchParams !== undefined) {
    url.search = searchParams.toString();
  }

  try {
    const response = await fetch(url.toString(), {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(POLYMARKET_TIMEOUT_MS),
    });

    if (!response.ok) {
      return null;
    }

    const parsed = jsonValueSchema.safeParse(JSON.parse(await response.text()));

    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Resolves a Polymarket child market ID (`POLY-<marketId>` or numeric market ID) strictly
 * through `/markets/{numericId}` -> parent event ID -> `/events/{parentEventId}`, never
 * querying `/events/{numericId}` (because event IDs and market IDs have distinct sequences).
 */
export async function fetchPolymarketEventByMarketId(id: string): Promise<JsonObject | null> {
  const numericId = extractPolymarketNumericId(id);

  if (numericId === null) {
    return null;
  }

  const marketRaw = await fetchGammaJson(`/markets/${encodeURIComponent(numericId)}`);
  const parsedMarket = gammaMarketSchema.safeParse(marketRaw);

  if (!parsedMarket.success) {
    return null;
  }

  const parentEventId = parsedMarket.data.events?.[0]?.id;

  if (parentEventId !== undefined) {
    const parentRaw = await fetchGammaJson(`/events/${encodeURIComponent(parentEventId)}`);
    const parentEvent = gammaEventSchema.safeParse(parentRaw);

    if (parentEvent.success && (parentEvent.data.markets?.length ?? 0) > 0) {
      return mapGammaEventToJupiterEvent(parentEvent.data);
    }
  }

  return {
    eventId: `POLY-${parsedMarket.data.id}`,
    category: "prediction",
    isActive: parsedMarket.data.closed !== true && parsedMarket.data.active !== false,
    volumeUsd: String(
      toMicroUsd(parsedMarket.data.volumeNum ?? toFiniteNumber(parsedMarket.data.volume)),
    ),
    metadata: {
      eventId: `POLY-${parsedMarket.data.id}`,
      title:
        parsedMarket.data.question ??
        parsedMarket.data.groupItemTitle ??
        `POLY-${parsedMarket.data.id}`,
      imageUrl: parsedMarket.data.image ?? parsedMarket.data.icon ?? null,
      series: "Polymarket",
      closeTime: toUnixSeconds(parsedMarket.data.endDate),
    },
    markets: [mapGammaMarketToJupiterChild(parsedMarket.data, null)],
  };
}

/**
 * Fetches a full multi-outcome event from Polymarket's public Gamma API when
 * Jupiter returns a partial single-child market or 404/upstream failure.
 */
export async function fetchPolymarketFullEventById(id: string): Promise<JsonObject | null> {
  const numericId = extractPolymarketNumericId(id);

  if (numericId !== null) {
    // 1. Direct event lookup by numeric ID
    const directEventRaw = await fetchGammaJson(`/events/${encodeURIComponent(numericId)}`);
    const directEvent = gammaEventSchema.safeParse(directEventRaw);

    if (directEvent.success && (directEvent.data.markets?.length ?? 0) > 0) {
      return mapGammaEventToJupiterEvent(directEvent.data);
    }

    // 2. If ID is a child market ID, resolve its parent event ID and fetch the full parent event
    const marketRaw = await fetchGammaJson(`/markets/${encodeURIComponent(numericId)}`);
    const parsedMarket = gammaMarketSchema.safeParse(marketRaw);

    if (parsedMarket.success) {
      const parentEventId = parsedMarket.data.events?.[0]?.id;

      if (parentEventId !== undefined) {
        const parentRaw = await fetchGammaJson(`/events/${encodeURIComponent(parentEventId)}`);
        const parentEvent = gammaEventSchema.safeParse(parentRaw);

        if (parentEvent.success && (parentEvent.data.markets?.length ?? 0) > 0) {
          return mapGammaEventToJupiterEvent(parentEvent.data);
        }
      }

      // Standalone binary market without a multi-market parent event
      return {
        eventId: `POLY-${parsedMarket.data.id}`,
        category: "prediction",
        isActive: parsedMarket.data.closed !== true && parsedMarket.data.active !== false,
        volumeUsd: String(
          toMicroUsd(parsedMarket.data.volumeNum ?? toFiniteNumber(parsedMarket.data.volume)),
        ),
        metadata: {
          eventId: `POLY-${parsedMarket.data.id}`,
          title:
            parsedMarket.data.question ??
            parsedMarket.data.groupItemTitle ??
            `POLY-${parsedMarket.data.id}`,
          imageUrl: parsedMarket.data.image ?? parsedMarket.data.icon ?? null,
          series: "Polymarket",
          closeTime: toUnixSeconds(parsedMarket.data.endDate),
        },
        markets: [mapGammaMarketToJupiterChild(parsedMarket.data, null)],
      };
    }
  }

  // 3. Slug fallback (e.g. "what-price-will-bitcoin-hit-in-december")
  const slugParams = new URLSearchParams({ slug: id.trim() });
  const slugListRaw = await fetchGammaJson("/events", slugParams);
  const slugEvents = gammaEventListSchema.safeParse(slugListRaw);

  if (slugEvents.success && slugEvents.data[0] !== undefined) {
    return mapGammaEventToJupiterEvent(slugEvents.data[0]);
  }

  return null;
}

/**
 * Fallback event list from Polymarket Gamma API when Jupiter Prediction API is
 * unavailable or returns empty results.
 */
export async function listPolymarketFallbackEvents(
  query: PredictionMarketsQuery,
): Promise<JsonObject | null> {
  const params = new URLSearchParams({
    active: "true",
    closed: "false",
    order: "volume24hr",
    ascending: "false",
    limit: String(Math.min(50, Math.max(1, query.limit))),
  });

  if (query.category !== undefined && query.category.length > 0 && query.category !== "all") {
    params.set("tag_slug", query.category.toLowerCase());
  }

  const raw = await fetchGammaJson("/events", params);
  const parsed = gammaEventListSchema.safeParse(raw);

  if (!parsed.success || parsed.data.length === 0) {
    return null;
  }

  const mapped: JsonValue[] = [];

  for (const event of parsed.data) {
    if ((event.markets?.length ?? 0) > 0) {
      mapped.push(mapGammaEventToJupiterEvent(event));
    }
  }

  return {
    data: mapped,
    pagination: {
      hasNext: false,
      nextCursor: null,
    },
  };
}
