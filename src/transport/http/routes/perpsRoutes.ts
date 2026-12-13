import type { BunRequest } from "bun";
import { z } from "zod";

import type { PerpsApplicationService } from "@/application/perps/perpsUseCases.ts";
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
  enforceRateLimit,
  hashRequestPayload,
  parseJsonBody,
  runIdempotentMutation,
} from "@/transport/http/requestGuards.ts";

const sideSchema = z.enum(["bid", "ask", "buy", "sell"]);

const positiveDecimalString = z.string().trim().regex(/^\d+(?:\.\d{1,12})?$/u);

const registerBuildSchema = z.object({
  maxPositions: z.number().int().min(1).max(64).optional(),
});

const registerSubmitSchema = z.object({
  transaction: z.string().trim().min(32).max(24_000),
});

const marketOrderSchema = z.object({
  symbol: z.string().trim().min(2).max(24),
  side: sideSchema,
  size: positiveDecimalString,
  leverage: z.number().min(1).max(50).optional(),
  reduceOnly: z.boolean().optional(),
  maxSlippageBps: z.number().int().min(1).max(2_500).optional(),
});

const limitOrderSchema = z.object({
  symbol: z.string().trim().min(2).max(24),
  side: sideSchema,
  price: positiveDecimalString,
  size: positiveDecimalString,
  leverage: z.number().min(1).max(50).optional(),
  postOnly: z.boolean().optional(),
  reduceOnly: z.boolean().optional(),
});

const stopLossOrderSchema = z.object({
  symbol: z.string().trim().min(2).max(24),
  side: sideSchema,
  triggerPrice: positiveDecimalString,
  size: positiveDecimalString,
});

const cancelConditionalSchema = z.object({
  symbol: z.string().trim().min(2).max(24),
  orderId: z.string().trim().min(1).max(128),
});

export interface PerpsRoutesDependencies {
  readonly perpsService: PerpsApplicationService;
  readonly accessTokenService: AccessTokenService;
  readonly revocationStore: AccessTokenRevocationStore;
  readonly rateLimiter: RateLimiter;
  readonly idempotencyStore: IdempotencyStore;
  readonly logger: Logger;
  readonly buildHeaderPolicy: (request: Request) => SecurityHeaderPolicy;
}

export function buildPerpsRoutes(deps: PerpsRoutesDependencies) {
  return {
    "/api/v1/perps/markets": {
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
            scopeKey: `perps:markets:${authResult.value.walletId}`,
            maxRequests: 60,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const result = await deps.perpsService.listMarketsOverview();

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

    "/api/v1/perps/markets/:symbol/orderbook": {
      GET: async (
        request: BunRequest<"/api/v1/perps/markets/:symbol/orderbook">,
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
            scopeKey: `perps:orderbook:${authResult.value.walletId}`,
            maxRequests: 120,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const result = await deps.perpsService.getOrderbook(request.params.symbol);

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

    "/api/v1/perps/markets/:symbol/candles": {
      GET: async (
        request: BunRequest<"/api/v1/perps/markets/:symbol/candles">,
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
            scopeKey: `perps:candles:${authResult.value.walletId}`,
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
        const timeframe = url.searchParams.get("timeframe") ?? "15m";
        const rawLimit = Number(url.searchParams.get("limit") ?? "100");

        const result = await deps.perpsService.getCandles({
          symbol: request.params.symbol,
          timeframe,
          limit: Number.isFinite(rawLimit) ? rawLimit : 100,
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

    "/api/v1/perps/markets/:symbol/funding": {
      GET: async (
        request: BunRequest<"/api/v1/perps/markets/:symbol/funding">,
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
            scopeKey: `perps:funding:${authResult.value.walletId}`,
            maxRequests: 60,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const result = await deps.perpsService.getFundingOverview(request.params.symbol);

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

    "/api/v1/perps/trader/state": {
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
            scopeKey: `perps:trader:state:${authResult.value.walletId}`,
            maxRequests: 60,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const result = await deps.perpsService.getTraderState(authResult.value.publicKey);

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

    "/api/v1/perps/trader/orders": {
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
            scopeKey: `perps:trader:orders:${authResult.value.walletId}`,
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
        const rawLimit = Number(url.searchParams.get("limit") ?? "25");

        const result = await deps.perpsService.getOrderHistory({
          userPublicKey: authResult.value.publicKey,
          limit: Number.isFinite(rawLimit) ? rawLimit : 25,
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

    "/api/v1/perps/register/build": {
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
            scopeKey: `perps:register:${authResult.value.walletId}`,
            maxRequests: 10,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, registerBuildSchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        const built = await deps.perpsService.buildRegisterTraderIxs({
          traderAuthority: authResult.value.publicKey,
          txFeePayer: authResult.value.publicKey,
          maxPositions: bodyResult.value.maxPositions,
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
      },
    },

    "/api/v1/perps/register/submit": {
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
            scopeKey: `perps:register:submit:${authResult.value.walletId}`,
            maxRequests: 10,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, registerSubmitSchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        return await runIdempotentMutation({
          request,
          scopeKey: `perps:register:submit:${authResult.value.walletId}`,
          payloadFingerprint: hashRequestPayload(JSON.stringify(bodyResult.value)),
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const submitted = await deps.perpsService.submitRegisterTraderTx(
              authResult.value.walletId,
              {
                transaction: bodyResult.value.transaction,
                traderAuthority: authResult.value.publicKey,
                txFeePayer: authResult.value.publicKey,
              },
            );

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

    "/api/v1/perps/orders/market": {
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
            scopeKey: `perps:order:market:${authResult.value.walletId}`,
            maxRequests: 30,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, marketOrderSchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        return await runIdempotentMutation({
          request,
          scopeKey: `perps:order:market:${authResult.value.walletId}`,
          payloadFingerprint: hashRequestPayload(JSON.stringify(bodyResult.value)),
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const built = await deps.perpsService.buildIsolatedMarketOrder({
              authority: authResult.value.publicKey,
              symbol: bodyResult.value.symbol,
              side: bodyResult.value.side,
              size: bodyResult.value.size,
              leverage: bodyResult.value.leverage,
              reduceOnly: bodyResult.value.reduceOnly,
              maxSlippageBps: bodyResult.value.maxSlippageBps,
            });

            if (!built.ok) {
              return built;
            }

            return ok({
              status: 200,
              body: {
                success: true,
                data: built.value,
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },

    "/api/v1/perps/orders/limit": {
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
            scopeKey: `perps:order:limit:${authResult.value.walletId}`,
            maxRequests: 30,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, limitOrderSchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        return await runIdempotentMutation({
          request,
          scopeKey: `perps:order:limit:${authResult.value.walletId}`,
          payloadFingerprint: hashRequestPayload(JSON.stringify(bodyResult.value)),
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const built = await deps.perpsService.buildIsolatedLimitOrder({
              authority: authResult.value.publicKey,
              symbol: bodyResult.value.symbol,
              side: bodyResult.value.side,
              price: bodyResult.value.price,
              size: bodyResult.value.size,
              leverage: bodyResult.value.leverage,
              postOnly: bodyResult.value.postOnly,
              reduceOnly: bodyResult.value.reduceOnly,
            });

            if (!built.ok) {
              return built;
            }

            return ok({
              status: 200,
              body: {
                success: true,
                data: built.value,
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },

    "/api/v1/perps/orders/stop-loss": {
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
            scopeKey: `perps:order:stoploss:${authResult.value.walletId}`,
            maxRequests: 30,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, stopLossOrderSchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        return await runIdempotentMutation({
          request,
          scopeKey: `perps:order:stoploss:${authResult.value.walletId}`,
          payloadFingerprint: hashRequestPayload(JSON.stringify(bodyResult.value)),
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const built = await deps.perpsService.buildStopLossOrder({
              authority: authResult.value.publicKey,
              symbol: bodyResult.value.symbol,
              side: bodyResult.value.side,
              triggerPrice: bodyResult.value.triggerPrice,
              size: bodyResult.value.size,
            });

            if (!built.ok) {
              return built;
            }

            return ok({
              status: 200,
              body: {
                success: true,
                data: built.value,
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },

    "/api/v1/perps/orders/cancel": {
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
            scopeKey: `perps:order:cancel:${authResult.value.walletId}`,
            maxRequests: 30,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, cancelConditionalSchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        return await runIdempotentMutation({
          request,
          scopeKey: `perps:order:cancel:${authResult.value.walletId}`,
          payloadFingerprint: hashRequestPayload(JSON.stringify(bodyResult.value)),
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const built = await deps.perpsService.buildCancelConditionalOrder({
              authority: authResult.value.publicKey,
              symbol: bodyResult.value.symbol,
              orderId: bodyResult.value.orderId,
            });

            if (!built.ok) {
              return built;
            }

            return ok({
              status: 200,
              body: {
                success: true,
                data: built.value,
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },
  };
}
