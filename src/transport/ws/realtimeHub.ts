import { z } from "zod";

import type {
  AccessTokenRevocationStore,
  AccessTokenService,
} from "@/domain/auth/ports.ts";
import type {
  PhoenixUpstreamSubscription,
  UpstreamMarketStreamRelay,
  WalletRealtimeEventEnvelope,
} from "@/domain/realtime/ports.ts";
import type { Clock } from "@/domain/shared/ports.ts";
import type { WalletEventPublisher } from "@/domain/swap/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { AppError } from "@/shared/errors.ts";
import { jsonObjectSchema, type JsonObject } from "@/shared/json.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const AUTH_PROTOCOL_PREFIX = "otaku.";

const MAX_REPLAY_BUFFER_PER_WALLET = 50;

const MAX_DYNAMIC_TOPICS_PER_SOCKET = 16;

const MAX_INCOMING_FRAME_BYTES = 4 * 1024;

const MAX_CACHED_TOPIC_SNAPSHOTS = 256;

const MAX_CACHED_FILL_TOPICS = 128;

const MAX_RECENT_FILLS_PER_TOPIC = 40;

const SAFE_SYMBOL_PATTERN = /^[A-Z0-9-]{2,24}$/u;

const SAFE_MARKET_ID_PATTERN = /^[\w.:-]{1,128}$/u;

const ALLOWED_TIMEFRAMES = new Set(["1m", "5m", "15m", "30m", "1h", "4h", "1d"]);

const clientWsCommandSchema = z.object({
  type: z.enum(["subscribe", "unsubscribe"]),
  channel: z.enum([
    "l2Book",
    "fills",
    "candles",
    "allMids",
    "marketStatsV2",
    "traderState",
    "prediction",
  ]),
  symbol: z.string().trim().max(24).optional(),
  timeframe: z.string().trim().max(8).optional(),
  marketId: z.string().trim().max(128).optional(),
});

export interface RealtimeSocketData {
  readonly kind: "realtime";
  readonly walletId: string;
  readonly walletPublicKey: string;
  readonly lastEventId: string | undefined;
  readonly dynamicTopics: Set<string>;
}

export interface RealtimeClientSocket {
  subscribe(topic: string): void;
  unsubscribe(topic: string): void;
  send(data: string): number;
}

export interface TopicPublisher {
  publish(topic: string, data: string): number;
}

export interface RealtimeHubDependencies {
  readonly accessTokenService: AccessTokenService;
  readonly revocationStore: AccessTokenRevocationStore;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly phoenixRelay?: UpstreamMarketStreamRelay | undefined;
}

export interface AuthenticatedWsUpgrade {
  readonly data: RealtimeSocketData;
  readonly negotiatedProtocol: string | undefined;
}

interface ExtractedUpgradeToken {
  readonly token: string | undefined;
  readonly negotiatedProtocol: string | undefined;
}

function extractUpgradeToken(request: Request): ExtractedUpgradeToken {
  const protocolHeader = request.headers.get("sec-websocket-protocol");

  if (protocolHeader !== null) {
    for (const candidate of protocolHeader.split(",")) {
      const trimmed = candidate.trim();

      if (trimmed.startsWith(AUTH_PROTOCOL_PREFIX) && trimmed.length > AUTH_PROTOCOL_PREFIX.length) {
        return {
          token: trimmed.slice(AUTH_PROTOCOL_PREFIX.length),
          negotiatedProtocol: trimmed,
        };
      }
    }
  }

  const authHeader = request.headers.get("authorization");

  if (authHeader !== null) {
    const match = /^Bearer\s+(\S+)$/iu.exec(authHeader.trim());

    if (match?.[1] !== undefined) {
      return { token: match[1], negotiatedProtocol: undefined };
    }
  }

  return { token: undefined, negotiatedProtocol: undefined };
}

function buildChannelDescriptor(
  command: z.infer<typeof clientWsCommandSchema>,
  walletPublicKey: string,
): Result<
  {
    readonly topic: string;
    readonly phoenixSubscription: PhoenixUpstreamSubscription | undefined;
  },
  AppError
> {
  if (command.channel === "prediction") {
    const marketId = command.marketId?.trim();

    if (marketId === undefined || !SAFE_MARKET_ID_PATTERN.test(marketId)) {
      return err(AppError.validation("prediction channel requires a valid marketId."));
    }

    return ok({ topic: `prediction:${marketId}`, phoenixSubscription: undefined });
  }

  if (command.channel === "allMids") {
    const topic = "phoenix:allMids";

    return ok({
      topic,
      phoenixSubscription: {
        channel: "allMids",
        topic,
        payload: { channel: "allMids" },
      },
    });
  }

  if (command.channel === "marketStatsV2") {
    const topic = "phoenix:marketStatsV2";

    return ok({
      topic,
      phoenixSubscription: {
        channel: "marketStatsV2",
        topic,
        payload: { channel: "marketStatsV2" },
      },
    });
  }

  if (command.channel === "traderState") {
    // OWASP A01: always bind traderState to the authenticated wallet public key.
    const topic = `phoenix:traderState:${walletPublicKey}`;

    return ok({
      topic,
      phoenixSubscription: {
        channel: "traderState",
        topic,
        payload: {
          channel: "traderState",
          authority: walletPublicKey,
          traderPdaIndex: 0,
        },
      },
    });
  }

  const symbol = command.symbol?.trim().toUpperCase();

  if (symbol === undefined || !SAFE_SYMBOL_PATTERN.test(symbol)) {
    return err(AppError.validation(`${command.channel} channel requires a valid symbol.`));
  }

  const coin = symbol.replace(/-USD$/u, "").replace(/-PERP$/u, "");

  if (coin.length < 2) {
    return err(AppError.validation(`${command.channel} channel requires a valid symbol.`));
  }

  if (command.channel === "l2Book") {
    const topic = `phoenix:l2Book:${coin}`;

    return ok({
      topic,
      phoenixSubscription: {
        channel: "l2Book",
        topic,
        payload: { channel: "l2Book", coin, bypassExecutionBand: true },
      },
    });
  }

  if (command.channel === "fills") {
    const topic = `phoenix:fills:${coin}`;

    return ok({
      topic,
      phoenixSubscription: {
        channel: "fills",
        topic,
        payload: { channel: "fills", marketSymbol: coin },
      },
    });
  }

  const timeframe = command.timeframe?.trim() ?? "15m";

  if (!ALLOWED_TIMEFRAMES.has(timeframe)) {
    return err(AppError.validation("candles channel requires a supported timeframe."));
  }

  const topic = `phoenix:candles:${coin}:${timeframe}`;

  return ok({
    topic,
    phoenixSubscription: {
      channel: "candles",
      topic,
      payload: { channel: "candles", symbol: coin, timeframe },
    },
  });
}

const fillsArraySchema = z.array(jsonObjectSchema);

function buildFillDedupKey(fill: JsonObject): string {
  const sig = z.string().safeParse(fill["transactionSignature"]);
  const price = z.union([z.string(), z.number()]).safeParse(fill["price"]);
  const baseQty = z.union([z.string(), z.number()]).safeParse(fill["baseQty"]);
  const ts = z.union([z.string(), z.number()]).safeParse(fill["timestamp"]);

  return [
    sig.success ? sig.data : "",
    price.success ? String(price.data) : "",
    baseQty.success ? String(baseQty.data) : "",
    ts.success ? String(ts.data) : "",
  ].join("|");
}

function setBoundedMapEntry<V>(map: Map<string, V>, key: string, value: V, maxSize: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxSize) {
    const oldestKey = map.keys().next().value;

    if (oldestKey !== undefined) {
      map.delete(oldestKey);
    }
  }

  map.set(key, value);
}

export class RealtimeStreamHub implements WalletEventPublisher {
  readonly #accessTokenService: AccessTokenService;
  readonly #revocationStore: AccessTokenRevocationStore;
  readonly #clock: Clock;
  readonly #logger: Logger;
  #phoenixRelay: UpstreamMarketStreamRelay | undefined;
  #publisher: TopicPublisher | undefined = undefined;
  readonly #walletHistory = new Map<string, WalletRealtimeEventEnvelope[]>();
  readonly #latestTopicSnapshots = new Map<string, WalletRealtimeEventEnvelope>();
  readonly #recentFillsByTopic = new Map<string, JsonObject[]>();

  constructor(deps: RealtimeHubDependencies) {
    this.#accessTokenService = deps.accessTokenService;
    this.#revocationStore = deps.revocationStore;
    this.#clock = deps.clock;
    this.#logger = deps.logger;
    this.#phoenixRelay = deps.phoenixRelay;
  }

  attachServer(publisher: TopicPublisher): void {
    this.#publisher = publisher;
  }

  attachPhoenixRelay(relay: UpstreamMarketStreamRelay): void {
    this.#phoenixRelay = relay;
  }

  async authenticateUpgrade(
    request: Request,
    requestId: string,
  ): Promise<Result<AuthenticatedWsUpgrade, AppError>> {
    const { token, negotiatedProtocol } = extractUpgradeToken(request);

    if (token === undefined) {
      this.#logger.warn({
        event: "security.access_denied",
        requestId,
        statusCode: 401,
        detail: "ws_missing_auth_token",
      });

      return err(AppError.unauthorized("Missing WebSocket authentication token."));
    }

    const claimsResult = this.#accessTokenService.verifyAccessToken(token);

    if (!claimsResult.ok) {
      this.#logger.warn({
        event: "security.access_denied",
        requestId,
        statusCode: 401,
        detail: "ws_invalid_or_expired_jwt",
      });

      return claimsResult;
    }

    const isRevoked = await this.#revocationStore.isTokenRevoked(claimsResult.value.tokenId);

    if (isRevoked) {
      this.#logger.warn({
        event: "security.access_denied",
        requestId,
        statusCode: 401,
        detail: `ws_revoked_jti:${claimsResult.value.tokenId}`,
      });

      return err(AppError.unauthorized("Access token has been revoked."));
    }

    const url = new URL(request.url);
    const rawLastEventId = url.searchParams.get("lastEventId")?.trim();

    return ok({
      negotiatedProtocol,
      data: {
        kind: "realtime",
        walletId: claimsResult.value.walletId,
        walletPublicKey: claimsResult.value.publicKey,
        lastEventId: rawLastEventId !== undefined && rawLastEventId.length > 0 ? rawLastEventId : undefined,
        dynamicTopics: new Set<string>(),
      },
    });
  }

  handleOpen(ws: RealtimeClientSocket, data: RealtimeSocketData): void {
    const walletTopic = `wallet:${data.walletId}`;

    ws.subscribe(walletTopic);

    const missedEvents = this.#collectMissedEvents(data.walletId, data.lastEventId);

    for (const event of missedEvents) {
      ws.send(JSON.stringify(event));
    }
  }

  handleMessage(
    ws: RealtimeClientSocket,
    data: RealtimeSocketData,
    rawMessage: string | Buffer,
  ): void {
    const text = Buffer.isBuffer(rawMessage) ? rawMessage.toString("utf-8") : rawMessage;

    if (Buffer.byteLength(text, "utf-8") > MAX_INCOMING_FRAME_BYTES) {
      ws.send(
        JSON.stringify({
          type: "error",
          code: "PAYLOAD_TOO_LARGE",
          message: "WebSocket message exceeds maximum allowed frame size.",
        }),
      );

      return;
    }

    if (text === "ping") {
      ws.send("pong");

      return;
    }

    try {
      const parsed = clientWsCommandSchema.safeParse(JSON.parse(text));

      if (!parsed.success) {
        ws.send(
          JSON.stringify({
            type: "error",
            code: "VALIDATION_ERROR",
            message: "Unsupported WebSocket subscription frame.",
          }),
        );

        return;
      }

      const descriptorResult = buildChannelDescriptor(parsed.data, data.walletPublicKey);

      if (!descriptorResult.ok) {
        ws.send(
          JSON.stringify({
            type: "error",
            code: descriptorResult.error.code,
            message: descriptorResult.error.message,
          }),
        );

        return;
      }

      const { topic, phoenixSubscription } = descriptorResult.value;

      if (parsed.data.type === "subscribe") {
        if (
          !data.dynamicTopics.has(topic) &&
          data.dynamicTopics.size >= MAX_DYNAMIC_TOPICS_PER_SOCKET
        ) {
          ws.send(
            JSON.stringify({
              type: "error",
              code: "RATE_LIMITED",
              message: "Maximum active stream subscriptions reached for this socket.",
            }),
          );

          return;
        }

        if (!data.dynamicTopics.has(topic)) {
          data.dynamicTopics.add(topic);
          ws.subscribe(topic);

          if (phoenixSubscription !== undefined) {
            this.#phoenixRelay?.retainSubscription(phoenixSubscription);
          }
        }

        ws.send(JSON.stringify({ type: "subscribed", topic, channel: parsed.data.channel }));
        this.#sendCachedTopicHydration(ws, topic);

        return;
      }

      if (data.dynamicTopics.delete(topic)) {
        ws.unsubscribe(topic);

        if (phoenixSubscription !== undefined) {
          this.#phoenixRelay?.releaseSubscription(topic);
        }

        if (topic.startsWith("phoenix:traderState:")) {
          this.#latestTopicSnapshots.delete(topic);
        }
      }

      ws.send(JSON.stringify({ type: "unsubscribed", topic, channel: parsed.data.channel }));
    } catch {
      ws.send(
        JSON.stringify({
          type: "error",
          code: "VALIDATION_ERROR",
          message: "Malformed JSON WebSocket message.",
        }),
      );
    }
  }

  handleClose(_ws: RealtimeClientSocket, data: RealtimeSocketData): void {
    for (const topic of data.dynamicTopics) {
      if (topic.startsWith("phoenix:")) {
        this.#phoenixRelay?.releaseSubscription(topic);
      }

      if (topic.startsWith("phoenix:traderState:")) {
        this.#latestTopicSnapshots.delete(topic);
      }
    }

    data.dynamicTopics.clear();
  }

  publishPortfolioInvalidation(walletId: string, signature: string, eventType: string): void {
    const event: WalletRealtimeEventEnvelope = {
      id: Bun.randomUUIDv7(),
      type: "wallet.portfolio.invalidate",
      eventType,
      status: "confirmed",
      signature,
      network: "solana",
      timestamp: this.#clock.nowMs(),
    };

    const buffer = this.#walletHistory.get(walletId) ?? [];

    buffer.push(event);

    if (buffer.length > MAX_REPLAY_BUFFER_PER_WALLET) {
      buffer.shift();
    }

    this.#walletHistory.set(walletId, buffer);
    this.#publisher?.publish(`wallet:${walletId}`, JSON.stringify(event));
  }

  publishMarketChannelUpdate(topic: string, data: JsonObject): void {
    const envelope: WalletRealtimeEventEnvelope = {
      id: Bun.randomUUIDv7(),
      type: "market.stream.update",
      topic,
      data,
      timestamp: this.#clock.nowMs(),
    };

    if (topic.startsWith("phoenix:fills:")) {
      this.#recordRecentFills(topic, data);
    } else {
      setBoundedMapEntry(this.#latestTopicSnapshots, topic, envelope, MAX_CACHED_TOPIC_SNAPSHOTS);
    }

    this.#publisher?.publish(topic, JSON.stringify(envelope));
  }

  #recordRecentFills(topic: string, data: JsonObject): void {
    const parsedFills = fillsArraySchema.safeParse(data["fills"]);

    if (!parsedFills.success || parsedFills.data.length === 0) {
      return;
    }

    const existing = this.#recentFillsByTopic.get(topic) ?? [];
    const seen = new Set<string>();
    const merged: JsonObject[] = [];

    for (const fill of parsedFills.data) {
      const key = buildFillDedupKey(fill);

      if (seen.has(key)) {
        continue;
      }

      seen.add(key);
      merged.push(fill);
    }

    for (const fill of existing) {
      if (merged.length >= MAX_RECENT_FILLS_PER_TOPIC) {
        break;
      }

      const key = buildFillDedupKey(fill);

      if (seen.has(key)) {
        continue;
      }

      seen.add(key);
      merged.push(fill);
    }

    setBoundedMapEntry(this.#recentFillsByTopic, topic, merged, MAX_CACHED_FILL_TOPICS);
  }

  #sendCachedTopicHydration(ws: RealtimeClientSocket, topic: string): void {
    if (topic.startsWith("phoenix:fills:")) {
      const fills = this.#recentFillsByTopic.get(topic);

      if (fills === undefined || fills.length === 0) {
        return;
      }

      const symbol = topic.slice("phoenix:fills:".length);

      const hydrationEnvelope: WalletRealtimeEventEnvelope = {
        id: Bun.randomUUIDv7(),
        type: "market.stream.update",
        topic,
        data: {
          channel: "fills",
          symbol,
          fills,
        },
        timestamp: this.#clock.nowMs(),
      };

      ws.send(JSON.stringify(hydrationEnvelope));

      return;
    }

    const cachedSnapshot = this.#latestTopicSnapshots.get(topic);

    if (cachedSnapshot !== undefined) {
      ws.send(JSON.stringify(cachedSnapshot));
    }
  }

  #collectMissedEvents(
    walletId: string,
    lastEventId: string | undefined,
  ): readonly WalletRealtimeEventEnvelope[] {
    if (lastEventId === undefined) {
      return [];
    }

    const buffer = this.#walletHistory.get(walletId);

    if (buffer === undefined || buffer.length === 0) {
      return [];
    }

    const lastIndex = buffer.findIndex((item) => item.id === lastEventId);

    if (lastIndex === -1) {
      return buffer;
    }

    return buffer.slice(lastIndex + 1);
  }
}
