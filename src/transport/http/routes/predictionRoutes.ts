import type { BunRequest } from "bun";
import { z } from "zod";

import type { PredictionMarketApplicationService } from "@/application/prediction/predictionUseCases.ts";
import type {
  AccessTokenRevocationStore,
  AccessTokenService,
} from "@/domain/auth/ports.ts";
import type { IdempotencyStore, RateLimiter } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import type { SecurityHeaderPolicy } from "@/security/securityHeaders.ts";
import { jsonObjectSchema } from "@/shared/json.ts";
import { ok } from "@/shared/result.ts";
import { createAppErrorResponse, createSecuredJsonResponse } from "@/transport/http/envelope.ts";
import {
  authenticateBearerRequest,
  enforceRateLimit,
  hashRequestPayload,
  parseJsonBody,
  runIdempotentMutation,
} from "@/transport/http/requestGuards.ts";

const createOrderBodySchema = z.object({
  marketId: z.string().trim().min(1).max(128),
  isYes: z.boolean(),
  isBuy: z.boolean().default(true),
  contractsMicro: z.string().trim().regex(/^[1-9]\d{0,18}$/u).optional(),
  depositAmount: z.string().trim().regex(/^[1-9]\d{0,18}$/u).optional(),
  positionPubkey: z.string().trim().min(32).max(44).optional(),
  maxSlippageBps: z.number().int().min(1).max(2_500).optional(),
});

const quoteOrderBodySchema = z.object({
  marketId: z.string().trim().min(1).max(128),
  side: z.enum(["yes", "no"]),
  amountUsdc: z.union([z.string(), z.number()]).transform((val) => String(val).trim()),
});

const buildOrderBodySchema = z.union([
  z.object({
    quoteId: z.string().trim().min(1).max(128),
    maxSlippageBps: z.number().int().min(1).max(2_500).optional(),
  }),
  createOrderBodySchema,
]);

const executeOrderBodySchema = z.object({
  signedTransaction: z.string().trim().min(32).max(24_000),
  executionContext: jsonObjectSchema.default({}),
});

export interface PredictionRoutesDependencies {
  readonly predictionService: PredictionMarketApplicationService;
  readonly accessTokenService: AccessTokenService;
  readonly revocationStore: AccessTokenRevocationStore;
  readonly rateLimiter: RateLimiter;
  readonly idempotencyStore: IdempotencyStore;
  readonly logger: Logger;
  readonly buildHeaderPolicy: (request: Request) => SecurityHeaderPolicy;
}

export function buildPredictionRoutes(deps: PredictionRoutesDependencies) {
  return {
    "/api/v1/prediction-markets": {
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
            scopeKey: `prediction:list:${authResult.value.walletId}`,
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
        const rawFilter = url.searchParams.get("filter");
        const filter = rawFilter === "live" || rawFilter === "trending" ? rawFilter : undefined;
        const parsedLimit = Number(url.searchParams.get("limit") ?? "25");

        const limit = Number.isFinite(parsedLimit)
          ? Math.max(1, Math.min(50, Math.trunc(parsedLimit)))
          : 25;

        const result = await deps.predictionService.listMarkets({
          category: url.searchParams.get("category")?.trim() || undefined,
          filter,
          query: url.searchParams.get("q")?.trim() || undefined,
          includeMarkets: url.searchParams.get("includeMarkets") !== "false",
          limit,
          cursor: url.searchParams.get("cursor")?.trim() || undefined,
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

    "/api/v1/prediction-markets/positions": {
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
            scopeKey: `prediction:positions:${authResult.value.walletId}`,
            maxRequests: 60,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const result = await deps.predictionService.getPositionsForWallet(
          authResult.value.publicKey,
        );

        if (!result.ok) {
          return createAppErrorResponse(result.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            data: {
              wallet: authResult.value.publicKey,
              positions: result.value,
            },
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/prediction-markets/:id": {
      GET: async (request: BunRequest<"/api/v1/prediction-markets/:id">): Promise<Response> => {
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
            scopeKey: `prediction:detail:${authResult.value.walletId}`,
            maxRequests: 60,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const result = await deps.predictionService.getMarketById(request.params.id);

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

    "/api/v1/prediction-markets/orders": {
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
            scopeKey: `prediction:order:create:${authResult.value.walletId}`,
            maxRequests: 30,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, createOrderBodySchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        const created = await deps.predictionService.createOrder({
          ownerPubkey: authResult.value.publicKey,
          marketId: bodyResult.value.marketId,
          isYes: bodyResult.value.isYes,
          isBuy: bodyResult.value.isBuy,
          contractsMicro: bodyResult.value.contractsMicro,
          depositAmount: bodyResult.value.depositAmount,
          positionPubkey: bodyResult.value.positionPubkey,
          maxSlippageBps: bodyResult.value.maxSlippageBps,
        });

        if (!created.ok) {
          return createAppErrorResponse(created.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            data: created.value,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/prediction-markets/orders/quote": {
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
            scopeKey: `prediction:order:quote:${authResult.value.walletId}`,
            maxRequests: 30,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, quoteOrderBodySchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        const quoted = await deps.predictionService.quoteOrder({
          walletId: authResult.value.walletId,
          ownerPubkey: authResult.value.publicKey,
          marketId: bodyResult.value.marketId,
          side: bodyResult.value.side,
          amountUsdc: bodyResult.value.amountUsdc,
        });

        if (!quoted.ok) {
          return createAppErrorResponse(quoted.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            data: quoted.value,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/prediction-markets/orders/build": {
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
            scopeKey: `prediction:order:build:${authResult.value.walletId}`,
            maxRequests: 30,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, buildOrderBodySchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        if ("quoteId" in bodyResult.value) {
          const built = await deps.predictionService.buildOrderFromQuote({
            walletId: authResult.value.walletId,
            ownerPubkey: authResult.value.publicKey,
            quoteId: bodyResult.value.quoteId,
            maxSlippageBps: bodyResult.value.maxSlippageBps,
          });

          if (!built.ok) {
            return createAppErrorResponse(built.error, headerPolicy);
          }

          return createSecuredJsonResponse({
            status: 200,
            body: {
              success: true,
              data: built.value,
              requestId: headerPolicy.requestId,
            },
            headerPolicy,
          });
        }

        const created = await deps.predictionService.createOrder({
          ownerPubkey: authResult.value.publicKey,
          marketId: bodyResult.value.marketId,
          isYes: bodyResult.value.isYes,
          isBuy: bodyResult.value.isBuy,
          contractsMicro: bodyResult.value.contractsMicro,
          depositAmount: bodyResult.value.depositAmount,
          positionPubkey: bodyResult.value.positionPubkey,
          maxSlippageBps: bodyResult.value.maxSlippageBps,
        });

        if (!created.ok) {
          return createAppErrorResponse(created.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            data: created.value,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/prediction-markets/orders/submit": {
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
            scopeKey: `prediction:order:submit:${authResult.value.walletId}`,
            maxRequests: 20,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, executeOrderBodySchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        return await runIdempotentMutation({
          request,
          scopeKey: `prediction:order:submit:${authResult.value.walletId}`,
          payloadFingerprint: hashRequestPayload(JSON.stringify(bodyResult.value)),
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const outcome = await deps.predictionService.executeSignedOrder({
              walletId: authResult.value.walletId,
              signedTransaction: bodyResult.value.signedTransaction,
              executionContext: bodyResult.value.executionContext,
            });

            if (!outcome.ok) {
              return outcome;
            }

            return ok({
              status: 200,
              body: {
                success: true,
                data: outcome.value,
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },

    "/api/v1/prediction-markets/positions/:positionPubkey/close": {
      POST: async (
        request: BunRequest<"/api/v1/prediction-markets/positions/:positionPubkey/close">,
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
            scopeKey: `prediction:position:close:${authResult.value.walletId}`,
            maxRequests: 20,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const positionPubkey = request.params.positionPubkey;

        return await runIdempotentMutation({
          request,
          scopeKey: `prediction:position:close:${authResult.value.walletId}`,
          payloadFingerprint: hashRequestPayload(JSON.stringify({ positionPubkey })),
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const outcome = await deps.predictionService.closePosition(
              authResult.value.publicKey,
              positionPubkey,
            );

            if (!outcome.ok) {
              return outcome;
            }

            return ok({
              status: 200,
              body: {
                success: true,
                data: outcome.value,
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },

    "/api/v1/prediction-markets/positions/:positionPubkey/claim": {
      POST: async (
        request: BunRequest<"/api/v1/prediction-markets/positions/:positionPubkey/claim">,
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
            scopeKey: `prediction:position:claim:${authResult.value.walletId}`,
            maxRequests: 20,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const positionPubkey = request.params.positionPubkey;

        return await runIdempotentMutation({
          request,
          scopeKey: `prediction:position:claim:${authResult.value.walletId}`,
          payloadFingerprint: hashRequestPayload(JSON.stringify({ positionPubkey })),
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const outcome = await deps.predictionService.claimPosition(
              authResult.value.publicKey,
              positionPubkey,
            );

            if (!outcome.ok) {
              return outcome;
            }

            return ok({
              status: 200,
              body: {
                success: true,
                data: outcome.value,
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },
  };
}
