import type { AppError } from "@/shared/errors.ts";
import type { Result } from "@/shared/result.ts";

export type PushPlatform = "expo" | "ios" | "android";

export interface RegisteredPushTokenRecord {
  readonly id: string;
  readonly walletId: string;
  readonly pushToken: string;
  readonly tokenHash: string;
  readonly platform: PushPlatform;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface UpsertPushTokenInput {
  readonly id: string;
  readonly walletId: string;
  readonly pushToken: string;
  readonly tokenHash: string;
  readonly platform: PushPlatform;
  readonly now: Date;
}

export interface PushTokenRepository {
  upsertToken(input: UpsertPushTokenInput): Promise<RegisteredPushTokenRecord>;
  deleteToken(walletId: string, tokenHash: string): Promise<boolean>;
  deleteByTokenHash(tokenHash: string): Promise<void>;
  listTokensForWallet(walletId: string): Promise<readonly RegisteredPushTokenRecord[]>;
}

export interface PushNotificationJob {
  readonly walletId: string;
  readonly title: string;
  readonly body: string;
  readonly eventType: string;
  readonly signature?: string | undefined;
}

export interface PushNotificationQueue {
  enqueue(job: PushNotificationJob): Promise<void>;
}

export interface OutboundPushMessage {
  readonly to: string;
  readonly tokenHash: string;
  readonly title: string;
  readonly body: string;
  readonly data: {
    readonly eventType: string;
    readonly signature?: string | undefined;
  };
}

export interface PushDeliveryOutcome {
  readonly deliveredCount: number;
  readonly invalidTokenHashes: readonly string[];
}

export interface PushDeliveryGateway {
  sendBatch(messages: readonly OutboundPushMessage[]): Promise<Result<PushDeliveryOutcome, AppError>>;
}
