import type { UserProfileRepository } from "@/domain/profile/ports.ts";
import type {
  OutboundPushMessage,
  PushDeliveryGateway,
  PushNotificationJob,
  PushPlatform,
  PushTokenRepository,
  RegisteredPushTokenRecord,
} from "@/domain/push/ports.ts";
import type { Clock } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const SAFE_PUSH_TOKEN_PATTERN = /^(?:ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]{8,128}\]$|^[A-Za-z0-9_.:-]{16,256}$/u;

export function hashPushToken(pushToken: string): string {
  const hasher = new Bun.CryptoHasher("sha256");

  hasher.update(pushToken);

  return hasher.digest("hex");
}

export interface PushServiceDependencies {
  readonly tokenRepository: PushTokenRepository;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly profileRepository?: UserProfileRepository | undefined;
  readonly deliveryGateway?: PushDeliveryGateway | undefined;
}

export class PushNotificationApplicationService {
  readonly #tokenRepository: PushTokenRepository;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #profileRepository: UserProfileRepository | undefined;
  readonly #deliveryGateway: PushDeliveryGateway | undefined;

  constructor(deps: PushServiceDependencies) {
    this.#tokenRepository = deps.tokenRepository;
    this.#clock = deps.clock;
    this.#logger = deps.logger;
    this.#profileRepository = deps.profileRepository;
    this.#deliveryGateway = deps.deliveryGateway;
  }

  async registerToken(input: {
    readonly walletId: string;
    readonly pushToken: string;
    readonly platform: PushPlatform;
  }): Promise<Result<RegisteredPushTokenRecord, AppError>> {
    const trimmedToken = input.pushToken.trim();

    if (!SAFE_PUSH_TOKEN_PATTERN.test(trimmedToken)) {
      return err(AppError.validation("Invalid Expo or device push token format."));
    }

    const tokenHash = hashPushToken(trimmedToken);

    try {
      const record = await this.#tokenRepository.upsertToken({
        id: Bun.randomUUIDv7(),
        walletId: input.walletId,
        pushToken: trimmedToken,
        tokenHash,
        platform: input.platform,
        now: this.#clock.nowDate(),
      });

      this.#logger.info({
        event: "push.token_registered",
        detail: `walletId=${input.walletId} platform=${input.platform}`,
      });

      return ok(record);
    } catch (error) {
      this.#logger.error({
        event: "push.register_db_error",
        detail: `walletId=${input.walletId} ${error instanceof Error ? error.message : String(error)}`,
      });

      return err(AppError.internal("Failed to persist push notification token."));
    }
  }

  async unregisterToken(input: {
    readonly walletId: string;
    readonly pushToken: string;
  }): Promise<Result<{ readonly removed: boolean }, AppError>> {
    const trimmedToken = input.pushToken.trim();

    if (trimmedToken.length === 0 || trimmedToken.length > 256) {
      return err(AppError.validation("Provide a valid pushToken to unregister."));
    }

    const tokenHash = hashPushToken(trimmedToken);

    try {
      const removed = await this.#tokenRepository.deleteToken(input.walletId, tokenHash);

      this.#logger.info({
        event: "push.token_unregistered",
        detail: `walletId=${input.walletId} removed=${String(removed)}`,
      });

      return ok({ removed });
    } catch (error) {
      this.#logger.error({
        event: "push.unregister_db_error",
        detail: `walletId=${input.walletId} ${error instanceof Error ? error.message : String(error)}`,
      });

      return err(AppError.internal("Failed to unregister push notification token."));
    }
  }

  async deliverNotificationJob(
    job: PushNotificationJob,
  ): Promise<Result<{ readonly deliveredCount: number; readonly prunedTokens: number }, AppError>> {
    if (this.#deliveryGateway === undefined) {
      return ok({ deliveredCount: 0, prunedTokens: 0 });
    }

    if (this.#profileRepository !== undefined) {
      const profile = await this.#profileRepository.findProfileByWalletId(job.walletId);

      if (profile.present && !profile.value.transactionAlerts) {
        this.#logger.info({
          event: "push.skipped_alerts_disabled",
          detail: `walletId=${job.walletId} eventType=${job.eventType}`,
        });

        return ok({ deliveredCount: 0, prunedTokens: 0 });
      }
    }

    const tokens = await this.#tokenRepository.listTokensForWallet(job.walletId);

    if (tokens.length === 0) {
      return ok({ deliveredCount: 0, prunedTokens: 0 });
    }

    const messages: OutboundPushMessage[] = [];

    for (const token of tokens) {
      messages.push({
        to: token.pushToken,
        tokenHash: token.tokenHash,
        title: job.title,
        body: job.body,
        data: {
          eventType: job.eventType,
          signature: job.signature,
        },
      });
    }

    const sendResult = await this.#deliveryGateway.sendBatch(messages);

    if (!sendResult.ok) {
      return sendResult;
    }

    for (const deadHash of sendResult.value.invalidTokenHashes) {
      await this.#tokenRepository.deleteByTokenHash(deadHash);
    }

    return ok({
      deliveredCount: sendResult.value.deliveredCount,
      prunedTokens: sendResult.value.invalidTokenHashes.length,
    });
  }
}
