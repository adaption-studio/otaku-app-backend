import { z } from "zod";

import type { PushNotificationApplicationService } from "@/application/push/pushUseCases.ts";
import type {
  AccessTokenRevocationStore,
  AccessTokenService,
} from "@/domain/auth/ports.ts";
import type { RateLimiter } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import type { SecurityHeaderPolicy } from "@/security/securityHeaders.ts";
import { createAppErrorResponse, createSecuredJsonResponse } from "@/transport/http/envelope.ts";
import {
  authenticateBearerRequest,
  enforceRateLimit,
  parseJsonBody,
} from "@/transport/http/requestGuards.ts";

const MAX_PUSH_BODY_BYTES = 4 * 1024;

const registerPushBodySchema = z.object({
  pushToken: z.string().trim().min(10).max(256),
  platform: z.enum(["expo", "ios", "android"]).default("expo"),
});

const unregisterPushBodySchema = z.object({
  pushToken: z.string().trim().min(1).max(256),
});

export interface PushRoutesDependencies {
  readonly pushService: PushNotificationApplicationService;
  readonly accessTokenService: AccessTokenService;
  readonly revocationStore: AccessTokenRevocationStore;
  readonly rateLimiter: RateLimiter;
  readonly logger: Logger;
  readonly buildHeaderPolicy: (request: Request) => SecurityHeaderPolicy;
}

export function buildPushRoutes(deps: PushRoutesDependencies) {
  return {
    "/api/v1/push/register": {
      POST: async (request: Request): Promise<Response> => {
        const headerPolicy = deps.buildHeaderPolicy(request);

        const authResult = await authenticateBearerRequest({
          request,
          requestId: headerPolicy.requestId,
          accessTokenService: deps.accessTokenService,
          revocationStore: deps.revocationStore,
          logger: deps.logger,
        });

        if (!authResult.ok) {
          return createAppErrorResponse(authResult.error, headerPolicy);
        }

        const blocked = await enforceRateLimit({
          rateLimiter: deps.rateLimiter,
          policy: {
            scopeKey: `push:register:${authResult.value.walletId}`,
            maxRequests: 30,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const parsedBody = await parseJsonBody(
          request,
          registerPushBodySchema,
          MAX_PUSH_BODY_BYTES,
        );

        if (!parsedBody.ok) {
          return createAppErrorResponse(parsedBody.error, headerPolicy);
        }

        const result = await deps.pushService.registerToken({
          walletId: authResult.value.walletId,
          pushToken: parsedBody.value.pushToken,
          platform: parsedBody.value.platform,
        });

        if (!result.ok) {
          return createAppErrorResponse(result.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            message: "Push token registered.",
            token_id: result.value.id,
            created_at: result.value.createdAt.toISOString(),
            updated_at: result.value.updatedAt.toISOString(),
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/push/unregister": {
      POST: async (request: Request): Promise<Response> => {
        const headerPolicy = deps.buildHeaderPolicy(request);

        const authResult = await authenticateBearerRequest({
          request,
          requestId: headerPolicy.requestId,
          accessTokenService: deps.accessTokenService,
          revocationStore: deps.revocationStore,
          logger: deps.logger,
        });

        if (!authResult.ok) {
          return createAppErrorResponse(authResult.error, headerPolicy);
        }

        const blocked = await enforceRateLimit({
          rateLimiter: deps.rateLimiter,
          policy: {
            scopeKey: `push:unregister:${authResult.value.walletId}`,
            maxRequests: 30,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const parsedBody = await parseJsonBody(
          request,
          unregisterPushBodySchema,
          MAX_PUSH_BODY_BYTES,
        );

        if (!parsedBody.ok) {
          return createAppErrorResponse(parsedBody.error, headerPolicy);
        }

        const result = await deps.pushService.unregisterToken({
          walletId: authResult.value.walletId,
          pushToken: parsedBody.value.pushToken,
        });

        if (!result.ok) {
          return createAppErrorResponse(result.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            message: "Push token unregistered.",
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },
  };
}
