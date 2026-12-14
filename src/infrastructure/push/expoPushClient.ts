import { z } from "zod";

import type { ExpoPushConfig } from "@/config/environment.ts";
import type {
  OutboundPushMessage,
  PushDeliveryGateway,
  PushDeliveryOutcome,
} from "@/domain/push/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const EXPO_TIMEOUT_MS = 10_000;

const expoTicketSchema = z.object({
  status: z.enum(["ok", "error"]),
  id: z.string().optional(),
  message: z.string().optional(),
  details: z
    .object({
      error: z.string().optional(),
    })
    .optional(),
});

const expoPushResponseSchema = z.object({
  data: z.array(expoTicketSchema),
});

export class HttpExpoPushDeliveryGateway implements PushDeliveryGateway {
  readonly #config: ExpoPushConfig;
  readonly #logger: Logger;

  constructor(config: ExpoPushConfig, logger: Logger) {
    this.#config = config;
    this.#logger = logger;
  }

  async sendBatch(
    messages: readonly OutboundPushMessage[],
  ): Promise<Result<PushDeliveryOutcome, AppError>> {
    if (messages.length === 0) {
      return ok({ deliveredCount: 0, invalidTokenHashes: [] });
    }

    const payload = messages.map((msg) => ({
      to: msg.to,
      sound: "default",
      title: msg.title,
      body: msg.body,
      data: msg.data,
    }));

    const headers = new Headers({
      Accept: "application/json",
      "Content-Type": "application/json",
    });

    if (this.#config.accessToken.length > 0) {
      headers.set("Authorization", `Bearer ${this.#config.accessToken}`);
    }

    try {
      const response = await fetch(this.#config.apiUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(EXPO_TIMEOUT_MS),
      });

      if (!response.ok) {
        this.#logger.error({
          event: "expo_push.http_error",
          statusCode: response.status,
          detail: `batchSize=${messages.length}`,
        });

        return err(AppError.upstream(`Expo Push API returned HTTP ${response.status}.`));
      }

      const parsed = expoPushResponseSchema.safeParse(await response.json());

      if (!parsed.success) {
        this.#logger.error({
          event: "expo_push.schema_mismatch",
          detail: parsed.error.issues.map((issue) => issue.message).join("; "),
        });

        return err(AppError.upstream("Unexpected Expo Push API response schema."));
      }

      let deliveredCount = 0;
      const invalidTokenHashes: string[] = [];

      for (let idx = 0; idx < parsed.data.data.length; idx += 1) {
        const ticket = parsed.data.data[idx];
        const msg = messages[idx];

        if (ticket === undefined || msg === undefined) {
          continue;
        }

        if (ticket.status === "ok") {
          deliveredCount += 1;
          continue;
        }

        const errorCode = ticket.details?.error ?? "unknown";

        this.#logger.warn({
          event: "expo_push.ticket_rejected",
          detail: `errorCode=${errorCode} tokenHash=${msg.tokenHash.slice(0, 12)}`,
        });

        if (errorCode === "DeviceNotRegistered") {
          invalidTokenHashes.push(msg.tokenHash);
        }
      }

      return ok({ deliveredCount, invalidTokenHashes });
    } catch (error) {
      this.#logger.error({
        event: "expo_push.network_error",
        detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      return err(AppError.upstream("Expo Push delivery timed out or failed."));
    }
  }
}
