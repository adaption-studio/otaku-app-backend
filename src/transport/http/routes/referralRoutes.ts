import { z } from "zod";

import type { ReferralApplicationService } from "@/application/referral/referralUseCases.ts";
import type {
  AccessTokenRevocationStore,
  AccessTokenService,
} from "@/domain/auth/ports.ts";
import type { IdempotencyStore, RateLimiter } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import type { SecurityHeaderPolicy } from "@/security/securityHeaders.ts";
import { ok } from "@/shared/result.ts";
import { createAppErrorResponse, createSecuredJsonResponse } from "@/transport/http/envelope.ts";
import {
  authenticateBearerRequest,
  type ClientIpResolverServer,
  enforceRateLimit,
  hashRequestPayload,
  parseJsonBody,
  resolveClientIp,
  runIdempotentMutation,
} from "@/transport/http/requestGuards.ts";

const referralCodeBodySchema = z.object({
  code: z.string().trim().min(1).max(32),
});

export interface ReferralRoutesDependencies {
  readonly referralService: ReferralApplicationService;
  readonly accessTokenService: AccessTokenService;
  readonly revocationStore: AccessTokenRevocationStore;
  readonly rateLimiter: RateLimiter;
  readonly idempotencyStore: IdempotencyStore;
  readonly logger: Logger;
  readonly trustProxyHeaders: boolean;
  readonly buildHeaderPolicy: (request: Request) => SecurityHeaderPolicy;
}

export function buildReferralRoutes(deps: ReferralRoutesDependencies) {
  return {
    "/api/v1/referral/validate": {
      POST: async (request: Request, server: ClientIpResolverServer): Promise<Response> => {
        const headerPolicy = deps.buildHeaderPolicy(request);

        const clientIp = resolveClientIp({
          request,
          server,
          trustProxyHeaders: deps.trustProxyHeaders,
        });

        const ipBlocked = await enforceRateLimit({
          rateLimiter: deps.rateLimiter,
          policy: { scopeKey: `referral:validate:ip:${clientIp}`, maxRequests: 20, windowSeconds: 60 },
          headerPolicy,
          logger: deps.logger,
        });

        if (ipBlocked.present) {
          return ipBlocked.value;
        }

        const bodyResult = await parseJsonBody(request, referralCodeBodySchema);

        if (!bodyResult.ok) {
          if (bodyResult.error.httpStatus === 413) {
            return createAppErrorResponse(bodyResult.error, headerPolicy);
          }

          return createSecuredJsonResponse({
            status: 400,
            headerPolicy,
            body: {
              success: false,
              valid: false,
              error: "Validation Error",
              code: "VALIDATION_ERROR",
              requestId: headerPolicy.requestId,
            },
          });
        }

        const validation = await deps.referralService.validateCode(bodyResult.value.code);

        if (!validation.ok) {
          return createSecuredJsonResponse({
            status: validation.error.httpStatus,
            headerPolicy,
            body: {
              success: false,
              valid: false,
              error: validation.error.publicMessage,
              code: validation.error.code,
              requestId: headerPolicy.requestId,
            },
          });
        }

        return createSecuredJsonResponse({
          status: 200,
          headerPolicy,
          body: {
            success: true,
            valid: true,
            message: "Valid referral code.",
            code: validation.value.referralCode,
            referrer: {
              referralCode: validation.value.referralCode,
              publicKey: validation.value.publicKey,
            },
            requestId: headerPolicy.requestId,
          },
        });
      },
    },

    "/api/v1/referral/register": {
      POST: async (request: Request): Promise<Response> => {
        const headerPolicy = deps.buildHeaderPolicy(request);

        const claimsResult = await authenticateBearerRequest({
          request,
          requestId: headerPolicy.requestId,
          accessTokenService: deps.accessTokenService,
          revocationStore: deps.revocationStore,
          logger: deps.logger,
        });

        if (!claimsResult.ok) {
          return createAppErrorResponse(claimsResult.error, headerPolicy);
        }

        const walletBlocked = await enforceRateLimit({
          rateLimiter: deps.rateLimiter,
          policy: {
            scopeKey: `referral:register:wallet:${claimsResult.value.walletId}`,
            maxRequests: 10,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (walletBlocked.present) {
          return walletBlocked.value;
        }

        const bodyResult = await parseJsonBody(request, referralCodeBodySchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        const payloadFingerprint = hashRequestPayload(
          JSON.stringify({ code: bodyResult.value.code.toUpperCase() }),
        );

        return await runIdempotentMutation({
          request,
          scopeKey: `referral:register:${claimsResult.value.walletId}`,
          payloadFingerprint,
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const outcome = await deps.referralService.registerReferral(
              claimsResult.value.walletId,
              bodyResult.value.code,
            );

            if (!outcome.ok) {
              return outcome;
            }

            return ok({
              status: 200,
              body: {
                success: true,
                message: outcome.value.alreadyAppliedSameReferrer
                  ? "Referral code already applied."
                  : "Referral code applied successfully.",
                referrer: {
                  referralCode: outcome.value.referrer.referralCode,
                  publicKey: outcome.value.referrer.publicKey,
                },
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },

    "/api/v1/referral/me": {
      GET: async (request: Request): Promise<Response> => {
        const headerPolicy = deps.buildHeaderPolicy(request);

        const claimsResult = await authenticateBearerRequest({
          request,
          requestId: headerPolicy.requestId,
          accessTokenService: deps.accessTokenService,
          revocationStore: deps.revocationStore,
          logger: deps.logger,
        });

        if (!claimsResult.ok) {
          return createAppErrorResponse(claimsResult.error, headerPolicy);
        }

        const walletBlocked = await enforceRateLimit({
          rateLimiter: deps.rateLimiter,
          policy: {
            scopeKey: `referral:me:wallet:${claimsResult.value.walletId}`,
            maxRequests: 60,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (walletBlocked.present) {
          return walletBlocked.value;
        }

        const statsResult = await deps.referralService.getMyStats(claimsResult.value.walletId);

        if (!statsResult.ok) {
          return createAppErrorResponse(statsResult.error, headerPolicy);
        }

        const stats = statsResult.value;

        return createSecuredJsonResponse({
          status: 200,
          headerPolicy,
          body: {
            success: true,
            data: {
              referralCode: stats.referralCode,
              totalReferrals: stats.totalReferrals,
              earnedPoints: stats.earnedPoints,
              referredBy: stats.referredBy.present
                ? {
                    referralCode: stats.referredBy.value.referralCode,
                    publicKey: stats.referredBy.value.publicKey,
                  }
                : null,
            },
            requestId: headerPolicy.requestId,
          },
        });
      },
    },
  };
}
