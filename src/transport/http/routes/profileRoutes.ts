import { z } from "zod";

import type { ProfileApplicationService } from "@/application/profile/profileUseCases.ts";
import type {
  AccessTokenRevocationStore,
  AccessTokenService,
} from "@/domain/auth/ports.ts";
import type { UserProfileRecord } from "@/domain/profile/ports.ts";
import type { IdempotencyStore, RateLimiter } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import type { SecurityHeaderPolicy } from "@/security/securityHeaders.ts";
import { AppError } from "@/shared/errors.ts";
import { fromNullable, ok } from "@/shared/result.ts";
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

const updateProfileBodySchema = z.object({
  username: z.string().trim().min(3).max(14).optional(),
  displayName: z.string().trim().min(1).max(64).nullable().optional(),
  language: z.string().trim().min(2).max(8).optional(),
  currency: z.string().trim().min(3).max(6).optional(),
  transactionAlerts: z.boolean().optional(),
  marketAlerts: z.boolean().optional(),
  securityAlerts: z.boolean().optional(),
});

const presignAvatarBodySchema = z.object({
  contentType: z.enum(["image/jpeg", "image/png", "image/webp"]),
  contentLengthBytes: z.number().int().positive().max(5 * 1024 * 1024),
});

const confirmAvatarBodySchema = z.object({
  objectKey: z.string().trim().min(10).max(200),
});

export interface ProfileRoutesDependencies {
  readonly profileService: ProfileApplicationService;
  readonly accessTokenService: AccessTokenService;
  readonly revocationStore: AccessTokenRevocationStore;
  readonly rateLimiter: RateLimiter;
  readonly idempotencyStore: IdempotencyStore;
  readonly logger: Logger;
  readonly trustProxyHeaders: boolean;
  readonly buildHeaderPolicy: (request: Request) => SecurityHeaderPolicy;
}

function serializeProfile(profile: UserProfileRecord) {
  return {
    walletId: profile.walletId,
    publicKey: profile.publicKey,
    username: profile.username,
    displayName: profile.displayName.present ? profile.displayName.value : null,
    avatarUrl: profile.avatarUrl.present ? profile.avatarUrl.value : null,
    language: profile.language,
    currency: profile.currency,
    transactionAlerts: profile.transactionAlerts,
    marketAlerts: profile.marketAlerts,
    securityAlerts: profile.securityAlerts,
    updatedAt: profile.updatedAtIso,
  };
}

export function buildProfileRoutes(deps: ProfileRoutesDependencies) {
  return {
    "/api/v1/user/profile": {
      GET: async (request: Request): Promise<Response> => {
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
            scopeKey: `user:profile:get:${authResult.value.walletId}`,
            maxRequests: 60,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const result = await deps.profileService.getProfile(authResult.value.walletId);

        if (!result.ok) {
          return createAppErrorResponse(result.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            data: serializeProfile(result.value),
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },

      PATCH: async (request: Request): Promise<Response> => {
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
            scopeKey: `user:profile:patch:${authResult.value.walletId}`,
            maxRequests: 20,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, updateProfileBodySchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        const payload = bodyResult.value;

        return await runIdempotentMutation({
          request,
          scopeKey: `user:profile:patch:${authResult.value.walletId}`,
          payloadFingerprint: hashRequestPayload(JSON.stringify(payload)),
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const updated = await deps.profileService.updateProfile({
              walletId: authResult.value.walletId,
              username: payload.username,
              displayName: payload.displayName === undefined
                ? undefined
                : fromNullable(payload.displayName),
              language: payload.language,
              currency: payload.currency,
              transactionAlerts: payload.transactionAlerts,
              marketAlerts: payload.marketAlerts,
              securityAlerts: payload.securityAlerts,
            });

            if (!updated.ok) {
              return updated;
            }

            return ok({
              status: 200,
              body: {
                success: true,
                data: serializeProfile(updated.value),
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },

    "/api/v1/user/username/check": {
      GET: async (request: Request, server: ClientIpResolverServer): Promise<Response> => {
        const headerPolicy = deps.buildHeaderPolicy(request);

        const clientIp = resolveClientIp({
          request,
          server,
          trustProxyHeaders: deps.trustProxyHeaders,
        });

        const blocked = await enforceRateLimit({
          rateLimiter: deps.rateLimiter,
          policy: { scopeKey: `user:username:check:${clientIp}`, maxRequests: 30, windowSeconds: 60 },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const url = new URL(request.url);
        const rawUsername = url.searchParams.get("username") ?? "";

        let excludeWalletId: string | undefined;

        const authHeader = request.headers.get("authorization") ?? "";

        if (authHeader.toLowerCase().startsWith("bearer ")) {
          const optionalAuth = await authenticateBearerRequest({
            request,
            requestId: headerPolicy.requestId,
            accessTokenService: deps.accessTokenService,
            revocationStore: deps.revocationStore,
            logger: deps.logger,
          });

          if (optionalAuth.ok) {
            excludeWalletId = optionalAuth.value.walletId;
          }
        }

        const result = await deps.profileService.checkUsernameAvailability(
          rawUsername,
          excludeWalletId,
        );

        if (!result.ok) {
          return createAppErrorResponse(result.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            username: result.value.username,
            available: result.value.available,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/user/avatar/presign": {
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
            scopeKey: `user:avatar:presign:${authResult.value.walletId}`,
            maxRequests: 10,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, presignAvatarBodySchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        const presigned = deps.profileService.presignAvatarUpload({
          walletId: authResult.value.walletId,
          contentType: bodyResult.value.contentType,
          contentLengthBytes: bodyResult.value.contentLengthBytes,
        });

        if (!presigned.ok) {
          return createAppErrorResponse(presigned.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            data: {
              uploadUrl: presigned.value.uploadUrl,
              objectKey: presigned.value.objectKey,
              publicUrl: presigned.value.publicUrl,
              expiresInSeconds: presigned.value.expiresInSeconds,
              maxSizeBytes: presigned.value.maxSizeBytes,
              requiredHeaders: {
                "Content-Type": presigned.value.requiredContentType,
              },
            },
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/user/avatar/confirm": {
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
            scopeKey: `user:avatar:confirm:${authResult.value.walletId}`,
            maxRequests: 10,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, confirmAvatarBodySchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        return await runIdempotentMutation({
          request,
          scopeKey: `user:avatar:confirm:${authResult.value.walletId}`,
          payloadFingerprint: hashRequestPayload(JSON.stringify(bodyResult.value)),
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const confirmed = await deps.profileService.confirmAvatarUpload({
              walletId: authResult.value.walletId,
              objectKey: bodyResult.value.objectKey,
            });

            if (!confirmed.ok) {
              return confirmed;
            }

            return ok({
              status: 200,
              body: {
                success: true,
                data: serializeProfile(confirmed.value),
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },

    "/api/v1/gamification/stats": {
      GET: async (request: Request): Promise<Response> => {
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
            scopeKey: `gamification:stats:${authResult.value.walletId}`,
            maxRequests: 60,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const statsResult = await deps.profileService.getGamificationStats(
          authResult.value.walletId,
        );

        if (!statsResult.ok) {
          return createAppErrorResponse(statsResult.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            totalPoints: statsResult.value.totalPoints,
            totalTransactions: statsResult.value.totalTransactions,
            rank: statsResult.value.rank,
            tier: statsResult.value.tier,
            transactionBreakdown: statsResult.value.transactionBreakdown,
            lastUpdated: statsResult.value.lastUpdatedMs,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/gamification/rank": {
      GET: async (request: Request): Promise<Response> => {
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
            scopeKey: `gamification:rank:${authResult.value.walletId}`,
            maxRequests: 60,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const rankResult = await deps.profileService.getGamificationRank(authResult.value.walletId);

        if (!rankResult.ok) {
          return createAppErrorResponse(rankResult.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            rank: rankResult.value.rank,
            totalUsers: rankResult.value.totalUsers,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/gamification/leaderboard": {
      GET: async (request: Request, server: ClientIpResolverServer): Promise<Response> => {
        const headerPolicy = deps.buildHeaderPolicy(request);

        const clientIp = resolveClientIp({
          request,
          server,
          trustProxyHeaders: deps.trustProxyHeaders,
        });

        const blocked = await enforceRateLimit({
          rateLimiter: deps.rateLimiter,
          policy: {
            scopeKey: `gamification:leaderboard:${clientIp}`,
            maxRequests: 30,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const url = new URL(request.url);
        const rawLimit = Number(url.searchParams.get("limit") ?? "25");

        if (!Number.isFinite(rawLimit) || rawLimit < 1 || rawLimit > 100) {
          return createAppErrorResponse(
            AppError.validation("Leaderboard limit must be between 1 and 100."),
            headerPolicy,
          );
        }

        const entries = await deps.profileService.getLeaderboard(rawLimit);
        const serialized = [];

        for (const entry of entries) {
          serialized.push({
            rank: entry.rank,
            username: entry.username,
            avatarUrl: entry.avatarUrl.present ? entry.avatarUrl.value : null,
            totalPoints: entry.totalPoints,
            tier: entry.tier,
          });
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            data: serialized,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },
  };
}
