import { z } from "zod";

import type {
  PhoenixUpstreamSubscription,
  UpstreamMarketStreamRelay,
} from "@/domain/realtime/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { jsonObjectSchema, type JsonObject } from "@/shared/json.ts";

const RECONNECT_BASE_MS = 1_000;

const RECONNECT_MAX_MS = 30_000;

export interface RefCountedSubscription {
  readonly subscription: PhoenixUpstreamSubscription;
  refCount: number;
}

export interface PhoenixWsRelayDependencies {
  readonly wsUrl: string;
  readonly logger: Logger;
  readonly onChannelPayload: (topic: string, payload: JsonObject) => void;
}

function normalizeIncomingChannel(rawChannel: string): string {
  // Phoenix Trade WS subscribes with "candles" (plural) but emits frames with "candle" (singular).
  if (rawChannel === "candle") {
    return "candles";
  }

  return rawChannel;
}

function normalizeMarketCoin(raw: string): string {
  return raw.trim().toUpperCase().replace(/-USD$/u, "").replace(/-PERP$/u, "");
}

export function resolveIncomingTopics(
  message: JsonObject,
  active: ReadonlyMap<string, RefCountedSubscription>,
): readonly string[] {
  const channelParse = z.string().safeParse(message["channel"] ?? message["type"]);

  if (!channelParse.success) {
    return [];
  }

  const channel = normalizeIncomingChannel(channelParse.data);
  const matched: string[] = [];

  for (const [topic, entry] of active.entries()) {
    if (entry.subscription.channel !== channel) {
      continue;
    }

    if (channel === "traderState") {
      // OWASP A01: strictly isolate traderState frames to the matching wallet authority.
      const msgAuthority = z.string().safeParse(message["authority"]);
      const subAuthority = z.string().safeParse(entry.subscription.payload["authority"]);

      if (!msgAuthority.success || !subAuthority.success || msgAuthority.data !== subAuthority.data) {
        continue;
      }

      matched.push(topic);
      continue;
    }

    if (channel === "allMids" || channel === "marketStatsV2") {
      matched.push(topic);
      continue;
    }

    if (channel === "candles") {
      const msgSymbol = z.string().safeParse(message["symbol"] ?? message["coin"]);
      const subSymbol = z.string().safeParse(entry.subscription.payload["symbol"]);
      const msgTimeframe = z.string().safeParse(message["timeframe"]);
      const subTimeframe = z.string().safeParse(entry.subscription.payload["timeframe"]);

      if (
        !msgSymbol.success ||
        !subSymbol.success ||
        normalizeMarketCoin(msgSymbol.data) !== normalizeMarketCoin(subSymbol.data)
      ) {
        continue;
      }

      if (!msgTimeframe.success || !subTimeframe.success || msgTimeframe.data !== subTimeframe.data) {
        continue;
      }

      matched.push(topic);
      continue;
    }

    const msgCoin = z
      .string()
      .safeParse(message["coin"] ?? message["symbol"] ?? message["marketSymbol"]);

    const subCoin = z.string().safeParse(
      entry.subscription.payload["coin"] ??
        entry.subscription.payload["symbol"] ??
        entry.subscription.payload["marketSymbol"],
    );

    if (
      !msgCoin.success ||
      !subCoin.success ||
      normalizeMarketCoin(msgCoin.data) !== normalizeMarketCoin(subCoin.data)
    ) {
      continue;
    }

    matched.push(topic);
  }

  return matched;
}

export class PhoenixWebSocketRelay implements UpstreamMarketStreamRelay {
  readonly #wsUrl: string;
  readonly #logger: Logger;
  readonly #onChannelPayload: (topic: string, payload: JsonObject) => void;
  readonly #subscriptions = new Map<string, RefCountedSubscription>();
  #socket: WebSocket | undefined = undefined;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  #attempt = 0;
  #closed = false;

  constructor(deps: PhoenixWsRelayDependencies) {
    this.#wsUrl = deps.wsUrl;
    this.#logger = deps.logger;
    this.#onChannelPayload = deps.onChannelPayload;
  }

  retainSubscription(subscription: PhoenixUpstreamSubscription): void {
    if (this.#closed) {
      return;
    }

    const existing = this.#subscriptions.get(subscription.topic);

    if (existing !== undefined) {
      existing.refCount += 1;

      return;
    }

    this.#subscriptions.set(subscription.topic, { subscription, refCount: 1 });
    this.#ensureConnected();
    this.#sendFrame("subscribe", subscription.payload);
  }

  releaseSubscription(topic: string): void {
    const existing = this.#subscriptions.get(topic);

    if (existing === undefined) {
      return;
    }

    existing.refCount -= 1;

    if (existing.refCount > 0) {
      return;
    }

    this.#subscriptions.delete(topic);
    this.#sendFrame("unsubscribe", existing.subscription.payload);

    if (this.#subscriptions.size === 0) {
      this.#closeSocketOnly();
    }
  }

  close(): void {
    this.#closed = true;
    this.#subscriptions.clear();

    if (this.#reconnectTimer !== undefined) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = undefined;
    }

    this.#closeSocketOnly();
  }

  #ensureConnected(): void {
    if (this.#socket !== undefined || this.#closed) {
      return;
    }

    try {
      const ws = new WebSocket(this.#wsUrl);

      this.#socket = ws;

      ws.addEventListener("open", () => {
        this.#attempt = 0;

        for (const entry of this.#subscriptions.values()) {
          this.#sendFrame("subscribe", entry.subscription.payload);
        }
      });

      ws.addEventListener("message", (event) => {
        const raw = String(event.data);

        try {
          const parsed = jsonObjectSchema.safeParse(JSON.parse(raw));

          if (!parsed.success) {
            return;
          }

          const frameChannel = z.string().safeParse(parsed.data["channel"] ?? parsed.data["type"]);

          if (
            frameChannel.success &&
            (frameChannel.data === "error" || frameChannel.data === "subscriptionError")
          ) {
            const errorDetail = z.string().safeParse(parsed.data["error"] ?? parsed.data["message"]);

            this.#logger.warn({
              event: "phoenix.ws_upstream_error",
              detail: errorDetail.success ? errorDetail.data.slice(0, 240) : frameChannel.data,
            });

            return;
          }

          const topics = resolveIncomingTopics(parsed.data, this.#subscriptions);

          for (const topic of topics) {
            this.#onChannelPayload(topic, parsed.data);
          }
        } catch (error) {
          this.#logger.warn({
            event: "phoenix.ws_malformed_frame",
            detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
          });
        }
      });

      ws.addEventListener("close", () => {
        this.#socket = undefined;

        if (!this.#closed && this.#subscriptions.size > 0) {
          this.#scheduleReconnect();
        }
      });

      ws.addEventListener("error", () => {
        this.#logger.warn({
          event: "phoenix.ws_error",
          detail: `attempt=${this.#attempt}`,
        });
      });
    } catch (error) {
      this.#logger.warn({
        event: "phoenix.ws_connect_failed",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });
      this.#scheduleReconnect();
    }
  }

  #sendFrame(type: "subscribe" | "unsubscribe", subscriptionPayload: JsonObject): void {
    if (this.#socket === undefined || this.#socket.readyState !== WebSocket.OPEN) {
      return;
    }

    this.#socket.send(
      JSON.stringify({
        type,
        subscription: subscriptionPayload,
      }),
    );
  }

  #scheduleReconnect(): void {
    if (this.#closed || this.#reconnectTimer !== undefined) {
      return;
    }

    const backoffMs = Math.min(RECONNECT_BASE_MS * 2 ** this.#attempt, RECONNECT_MAX_MS);

    this.#attempt += 1;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      this.#ensureConnected();
    }, backoffMs);
  }

  #closeSocketOnly(): void {
    if (this.#socket !== undefined) {
      const active = this.#socket;

      this.#socket = undefined;
      active.close();
    }
  }
}
