import { z } from "zod";

import type {
  AuthApplicationService,
  EstablishedAuthSession,
} from "@/application/auth/authUseCases.ts";
import type {
  AccessTokenRevocationStore,
  AccessTokenService,
} from "@/domain/auth/ports.ts";
import type { IdempotencyStore, RateLimiter } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import type { SecurityHeaderPolicy } from "@/security/securityHeaders.ts";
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

const challengeRequestSchema = z.object({
  publicKey: z.string().trim().min(32).max(44),
});

const verifyProofSchema = z.object({
  publicKey: z.string().trim().min(32).max(44),
  signature: z.string().trim().min(64).max(128),
  nonce: z.string().trim().min(16).max(128),
});

const siwsVerifyProofSchema = z.object({
  publicKey: z.string().trim().min(32).max(44),
  signedMessageBase64: z.string().trim().min(16).max(8192),
  signature: z.string().trim().min(64).max(128),
  nonce: z.string().trim().min(16).max(128),
});

const refreshTokenBodySchema = z.object({
  refreshToken: z.string().trim().min(20).max(256),
});

export interface AuthRoutesDependencies {
  readonly authService: AuthApplicationService;
  readonly accessTokenService: AccessTokenService;
  readonly revocationStore: AccessTokenRevocationStore;
  readonly rateLimiter: RateLimiter;
  readonly idempotencyStore: IdempotencyStore;
  readonly logger: Logger;
  readonly trustProxyHeaders: boolean;
  readonly buildHeaderPolicy: (request: Request) => SecurityHeaderPolicy;
}

function serializeAuthSession(session: EstablishedAuthSession, requestId: string) {
  return {
    success: true,
    accessToken: session.accessToken,
    refreshToken: session.refreshToken,
    expiresIn: session.expiresInSeconds,
    wallet: {
      id: session.wallet.id,
      publicKey: session.wallet.publicKey,
      username: session.wallet.username,
      displayName: session.wallet.displayName.present ? session.wallet.displayName.value : null,
      avatarUrl: session.wallet.avatarUrl.present ? session.wallet.avatarUrl.value : null,
    },
    requestId,
  };
}

export function buildAuthRoutes(deps: AuthRoutesDependencies) {
  return {
    "/api/v1/auth/challenge": {
      POST: async (request: Request, server: ClientIpResolverServer): Promise<Response> => {
        const headerPolicy = deps.buildHeaderPolicy(request);

        const clientIp = resolveClientIp({
          request,
          server,
          trustProxyHeaders: deps.trustProxyHeaders,
        });

        const ipBlocked = await enforceRateLimit({
          rateLimiter: deps.rateLimiter,
          policy: { scopeKey: `auth:challenge:ip:${clientIp}`, maxRequests: 15, windowSeconds: 60 },
          headerPolicy,
          logger: deps.logger,
        });

        if (ipBlocked.present) {
          return ipBlocked.value;
        }

        const bodyResult = await parseJsonBody(request, challengeRequestSchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        const pubkeyBlocked = await enforceRateLimit({
          rateLimiter: deps.rateLimiter,
          policy: {
            scopeKey: `auth:challenge:pub:${bodyResult.value.publicKey}`,
            maxRequests: 10,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (pubkeyBlocked.present) {
          return pubkeyBlocked.value;
        }

        const challengeResult = await deps.authService.requestChallenge(bodyResult.value.publicKey);

        if (!challengeResult.ok) {
          return createAppErrorResponse(challengeResult.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          headerPolicy,
          body: {
            success: true,
            challenge: {
              nonce: challengeResult.value.nonce,
              timestamp: challengeResult.value.timestamp,
              expiresAt: challengeResult.value.expiresAtIso,
              message: challengeResult.value.message,
            },
            requestId: headerPolicy.requestId,
          },
        });
      },
    },

    "/api/v1/auth/siws/challenge": {
      POST: async (request: Request, server: ClientIpResolverServer): Promise<Response> => {
        const headerPolicy = deps.buildHeaderPolicy(request);

        const clientIp = resolveClientIp({
          request,
          server,
          trustProxyHeaders: deps.trustProxyHeaders,
        });

        const ipBlocked = await enforceRateLimit({
          rateLimiter: deps.rateLimiter,
          policy: { scopeKey: `auth:siws_challenge:ip:${clientIp}`, maxRequests: 15, windowSeconds: 60 },
          headerPolicy,
          logger: deps.logger,
        });

        if (ipBlocked.present) {
          return ipBlocked.value;
        }

        const challengeResult = await deps.authService.requestSiwsChallenge();

        if (!challengeResult.ok) {
          return createAppErrorResponse(challengeResult.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          headerPolicy,
          body: {
            success: true,
            siwsPayload: challengeResult.value,
            requestId: headerPolicy.requestId,
          },
        });
      },
    },

    "/api/v1/auth/siws/verify": {
      POST: async (request: Request, server: ClientIpResolverServer): Promise<Response> => {
        const headerPolicy = deps.buildHeaderPolicy(request);

        const clientIp = resolveClientIp({
          request,
          server,
          trustProxyHeaders: deps.trustProxyHeaders,
        });

        const ipBlocked = await enforceRateLimit({
          rateLimiter: deps.rateLimiter,
          policy: { scopeKey: `auth:siws_verify:ip:${clientIp}`, maxRequests: 15, windowSeconds: 60 },
          headerPolicy,
          logger: deps.logger,
        });

        if (ipBlocked.present) {
          return ipBlocked.value;
        }

        const bodyResult = await parseJsonBody(request, siwsVerifyProofSchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        const pubkeyBlocked = await enforceRateLimit({
          rateLimiter: deps.rateLimiter,
          policy: {
            scopeKey: `auth:siws_verify:pub:${bodyResult.value.publicKey}`,
            maxRequests: 10,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (pubkeyBlocked.present) {
          return pubkeyBlocked.value;
        }

        const verifyResult = await deps.authService.verifySiwsSignIn(bodyResult.value);

        if (!verifyResult.ok) {
          return createAppErrorResponse(verifyResult.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          headerPolicy,
          body: serializeAuthSession(verifyResult.value, headerPolicy.requestId),
        });
      },
    },

    "/api/v1/wallet/register": {
      POST: async (request: Request, server: ClientIpResolverServer): Promise<Response> => {
        const headerPolicy = deps.buildHeaderPolicy(request);

        const clientIp = resolveClientIp({
          request,
          server,
          trustProxyHeaders: deps.trustProxyHeaders,
        });

        const ipBlocked = await enforceRateLimit({
          rateLimiter: deps.rateLimiter,
          policy: { scopeKey: `auth:register:ip:${clientIp}`, maxRequests: 10, windowSeconds: 60 },
          headerPolicy,
          logger: deps.logger,
        });

        if (ipBlocked.present) {
          return ipBlocked.value;
        }

        const bodyResult = await parseJsonBody(request, verifyProofSchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        const registerResult = await deps.authService.registerWallet(bodyResult.value);

        if (!registerResult.ok) {
          return createAppErrorResponse(registerResult.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          headerPolicy,
          body: serializeAuthSession(registerResult.value, headerPolicy.requestId),
        });
      },
    },

    "/api/v1/auth/verify": {
      POST: async (request: Request, server: ClientIpResolverServer): Promise<Response> => {
        const headerPolicy = deps.buildHeaderPolicy(request);

        const clientIp = resolveClientIp({
          request,
          server,
          trustProxyHeaders: deps.trustProxyHeaders,
        });

        const ipBlocked = await enforceRateLimit({
          rateLimiter: deps.rateLimiter,
          policy: { scopeKey: `auth:verify:ip:${clientIp}`, maxRequests: 15, windowSeconds: 60 },
          headerPolicy,
          logger: deps.logger,
        });

        if (ipBlocked.present) {
          return ipBlocked.value;
        }

        const bodyResult = await parseJsonBody(request, verifyProofSchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        const verifyResult = await deps.authService.verifyReturningWallet(bodyResult.value);

        if (!verifyResult.ok) {
          return createAppErrorResponse(verifyResult.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          headerPolicy,
          body: serializeAuthSession(verifyResult.value, headerPolicy.requestId),
        });
      },
    },

    "/api/v1/auth/refresh": {
      POST: async (request: Request, server: ClientIpResolverServer): Promise<Response> => {
        const headerPolicy = deps.buildHeaderPolicy(request);

        const clientIp = resolveClientIp({
          request,
          server,
          trustProxyHeaders: deps.trustProxyHeaders,
        });

        const ipBlocked = await enforceRateLimit({
          rateLimiter: deps.rateLimiter,
          policy: { scopeKey: `auth:refresh:ip:${clientIp}`, maxRequests: 20, windowSeconds: 60 },
          headerPolicy,
          logger: deps.logger,
        });

        if (ipBlocked.present) {
          return ipBlocked.value;
        }

        const bodyResult = await parseJsonBody(request, refreshTokenBodySchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        const refreshResult = await deps.authService.refreshSession(bodyResult.value.refreshToken);

        if (!refreshResult.ok) {
          return createAppErrorResponse(refreshResult.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          headerPolicy,
          body: serializeAuthSession(refreshResult.value, headerPolicy.requestId),
        });
      },
    },

    "/api/v1/auth/logout": {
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
            scopeKey: `auth:logout:wallet:${claimsResult.value.walletId}`,
            maxRequests: 20,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (walletBlocked.present) {
          return walletBlocked.value;
        }

        const bodyResult = await parseJsonBody(request, refreshTokenBodySchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        const payloadFingerprint = hashRequestPayload(
          JSON.stringify({ refreshToken: bodyResult.value.refreshToken }),
        );

        return await runIdempotentMutation({
          request,
          scopeKey: `auth:logout:${claimsResult.value.walletId}`,
          payloadFingerprint,
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const outcome = await deps.authService.logout({
              claims: claimsResult.value,
              refreshToken: bodyResult.value.refreshToken,
            });

            if (!outcome.ok) {
              return outcome;
            }

            return {
              ok: true,
              value: {
                status: 200,
                body: {
                  success: true,
                  requestId: headerPolicy.requestId,
                },
              },
            };
          },
        });
      },
    },

    "/api/v1/auth/delete-account": {
      DELETE: async (request: Request): Promise<Response> => {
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
            scopeKey: `auth:delete:wallet:${claimsResult.value.walletId}`,
            maxRequests: 5,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (walletBlocked.present) {
          return walletBlocked.value;
        }

        const bodyResult = await parseJsonBody(request, refreshTokenBodySchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        const outcome = await deps.authService.deleteAccount({
          claims: claimsResult.value,
          refreshToken: bodyResult.value.refreshToken,
        });

        if (!outcome.ok) {
          return createAppErrorResponse(outcome.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          headerPolicy,
          body: {
            success: true,
            requestId: headerPolicy.requestId,
          },
        });
      },
    },
  };
}
