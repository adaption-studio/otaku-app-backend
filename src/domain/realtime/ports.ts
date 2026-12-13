import type { JsonObject, JsonValue } from "@/shared/json.ts";

export type PhoenixStreamChannel =
  | "l2Book"
  | "fills"
  | "candles"
  | "allMids"
  | "marketStatsV2"
  | "traderState";

export interface PhoenixUpstreamSubscription {
  readonly channel: PhoenixStreamChannel;
  readonly topic: string;
  readonly payload: JsonObject;
}

export interface WalletRealtimeEventEnvelope {
  readonly id: string;
  readonly type: string;
  readonly eventType?: string | undefined;
  readonly status?: string | undefined;
  readonly signature?: string | undefined;
  readonly address?: string | undefined;
  readonly network?: string | undefined;
  readonly topic?: string | undefined;
  readonly data?: JsonValue | undefined;
  readonly timestamp: number;
}

export interface UpstreamMarketStreamRelay {
  retainSubscription(subscription: PhoenixUpstreamSubscription): void;
  releaseSubscription(topic: string): void;
  close(): void;
}
