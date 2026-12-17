import type { BunRequest } from "bun";
import { z } from "zod";

import type { YieldApplicationService } from "@/application/yield/yieldUseCases.ts";
import type {
  AccessTokenRevocationStore,
  AccessTokenService,
} from "@/domain/auth/ports.ts";
import type { IdempotencyStore, RateLimiter } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import type { SecurityHeaderPolicy } from "@/security/securityHeaders.ts";
import { ok } from "@/shared/result.ts";
import {
  createAppErrorResponse,
  createSecuredJsonResponse,
} from "@/transport/http/envelope.ts";
import {
  authenticateBearerRequest,
  enforceRateLimit,
  hashRequestPayload,
  parseJsonBody,
  runIdempotentMutation,
} from "@/transport/http/requestGuards.ts";

const enterYieldBodySchema = z.object({
  yieldId: z.string().trim().min(3).max(96),
  amount: z.string().trim().min(1).max(40),
  validatorAddress: z.string().trim().min(32).max(44).optional(),
});

const exitYieldBodySchema = z.object({
  yieldId: z.string().trim().min(3).max(96),
  amount: z.string().trim().min(1).max(40).optional(),
  validatorAddress: z.string().trim().min(32).max(44).optional(),
  useInstantExecution: z.boolean().optional(),
});

const manageYieldBodySchema = z.object({
  yieldId: z.string().trim().min(3).max(96),
  action: z.string().trim().min(1).max(64),
  passthrough: z.string().trim().min(1).max(4_096),
  amount: z.string().trim().min(1).max(40).optional(),
});

const submitHashBodySchema = z.object({
  hash: z.string().trim().min(64).max(128),
});

export interface YieldRoutesDependencies {
  readonly yieldService: YieldApplicationService;
  readonly accessTokenService: AccessTokenService;
  readonly revocationStore: AccessTokenRevocationStore;
  readonly rateLimiter: RateLimiter;
  readonly idempotencyStore: IdempotencyStore;
  readonly logger: Logger;
  readonly buildHeaderPolicy: (request: Request) => SecurityHeaderPolicy;
}

export function buildYieldRoutes(deps: YieldRoutesDependencies) {
  return {
    "/api/v1/yield/opportunities": {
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
            scopeKey: `yield:list:${authResult.value.walletId}`,
            maxRequests: 60,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const url = new URL(request.url);
        const typeParam = url.searchParams.get("type")?.trim() ?? undefined;
        const tokenParam = url.searchParams.get("token")?.trim() ?? undefined;
        const limitRaw = url.searchParams.get("limit");
        const limitNum = limitRaw !== null ? Number.parseInt(limitRaw, 10) : 20;

        const result = await deps.yieldService.listSolanaYields({
          type: typeParam,
          token: tokenParam,
          limit: Number.isFinite(limitNum) ? limitNum : 20,
        });

        if (!result.ok) {
          return createAppErrorResponse(result.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            data: result.value,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/yield/opportunities/:yieldId/validators": {
      GET: async (
        request: BunRequest<"/api/v1/yield/opportunities/:yieldId/validators">,
      ): Promise<Response> => {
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
            scopeKey: `yield:validators:${authResult.value.walletId}`,
            maxRequests: 60,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const url = new URL(request.url);
        const limitRaw = url.searchParams.get("limit");
        const limitNum = limitRaw !== null ? Number.parseInt(limitRaw, 10) : 15;

        const result = await deps.yieldService.listValidators(
          request.params.yieldId,
          Number.isFinite(limitNum) ? limitNum : 15,
        );

        if (!result.ok) {
          return createAppErrorResponse(result.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            data: result.value,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/yield/positions": {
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
            scopeKey: `yield:positions:${authResult.value.walletId}`,
            maxRequests: 45,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const url = new URL(request.url);
        const yieldIdParam = url.searchParams.get("yieldId")?.trim() ?? undefined;

        const result = await deps.yieldService.getWalletPositions({
          publicKey: authResult.value.publicKey,
          yieldId: yieldIdParam,
        });

        if (!result.ok) {
          return createAppErrorResponse(result.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            data: result.value,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/yield/actions/enter": {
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
            scopeKey: `yield:enter:${authResult.value.walletId}`,
            maxRequests: 20,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, enterYieldBodySchema, 64 * 1024);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        const payload = bodyResult.value;

        return await runIdempotentMutation({
          request,
          scopeKey: `yield:enter:${authResult.value.walletId}`,
          payloadFingerprint: hashRequestPayload(
            JSON.stringify({
              publicKey: authResult.value.publicKey,
              ...payload,
            }),
          ),
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const prepared = await deps.yieldService.prepareEnterYield({
              publicKey: authResult.value.publicKey,
              yieldId: payload.yieldId,
              amount: payload.amount,
              validatorAddress: payload.validatorAddress,
            });

            if (!prepared.ok) {
              return prepared;
            }

            return ok({
              status: 200,
              body: {
                success: true,
                data: prepared.value,
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },

    "/api/v1/yield/actions/exit": {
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
            scopeKey: `yield:exit:${authResult.value.walletId}`,
            maxRequests: 20,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, exitYieldBodySchema, 64 * 1024);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        const payload = bodyResult.value;

        return await runIdempotentMutation({
          request,
          scopeKey: `yield:exit:${authResult.value.walletId}`,
          payloadFingerprint: hashRequestPayload(
            JSON.stringify({
              publicKey: authResult.value.publicKey,
              ...payload,
            }),
          ),
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const prepared = await deps.yieldService.prepareExitYield({
              publicKey: authResult.value.publicKey,
              yieldId: payload.yieldId,
              amount: payload.amount,
              validatorAddress: payload.validatorAddress,
              useInstantExecution: payload.useInstantExecution,
            });

            if (!prepared.ok) {
              return prepared;
            }

            return ok({
              status: 200,
              body: {
                success: true,
                data: prepared.value,
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },

    "/api/v1/yield/actions/manage": {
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
            scopeKey: `yield:manage:${authResult.value.walletId}`,
            maxRequests: 20,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, manageYieldBodySchema, 64 * 1024);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        const payload = bodyResult.value;

        return await runIdempotentMutation({
          request,
          scopeKey: `yield:manage:${authResult.value.walletId}`,
          payloadFingerprint: hashRequestPayload(
            JSON.stringify({
              publicKey: authResult.value.publicKey,
              ...payload,
            }),
          ),
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const prepared = await deps.yieldService.prepareManageYield({
              publicKey: authResult.value.publicKey,
              yieldId: payload.yieldId,
              action: payload.action,
              passthrough: payload.passthrough,
              amount: payload.amount,
            });

            if (!prepared.ok) {
              return prepared;
            }

            return ok({
              status: 200,
              body: {
                success: true,
                data: prepared.value,
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },

    "/api/v1/yield/transactions/:transactionId/submit-hash": {
      PUT: async (
        request: BunRequest<"/api/v1/yield/transactions/:transactionId/submit-hash">,
      ): Promise<Response> => {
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
            scopeKey: `yield:submit-hash:${authResult.value.walletId}`,
            maxRequests: 30,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, submitHashBodySchema, 64 * 1024);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        const payload = bodyResult.value;
        const transactionId = request.params.transactionId;

        return await runIdempotentMutation({
          request,
          scopeKey: `yield:submit-hash:${authResult.value.walletId}:${transactionId}`,
          payloadFingerprint: hashRequestPayload(
            JSON.stringify({
              transactionId,
              hash: payload.hash,
            }),
          ),
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const submitted = await deps.yieldService.submitTransactionHash({
              walletId: authResult.value.walletId,
              publicKey: authResult.value.publicKey,
              transactionId,
              hash: payload.hash,
            });

            if (!submitted.ok) {
              return submitted;
            }

            return ok({
              status: 200,
              body: {
                success: true,
                data: submitted.value,
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },
  };
}
