import { z } from "zod";

import type { SwapApplicationService } from "@/application/swap/swapUseCases.ts";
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

const quoteBodySchema = z.object({
  inputMint: z.string().trim().min(32).max(44),
  outputMint: z.string().trim().min(32).max(44),
  amount: z.union([
    z.number().int().positive().transform(String),
    z.string().trim().regex(/^[1-9]\d{0,29}$/u),
  ]),
  slippageBps: z.number().int().min(1).max(5_000).default(50),
});

const swapBuildBodySchema = z.object({
  quoteResponse: z.object({
    inputMint: z.string().trim().min(32).max(44),
    outputMint: z.string().trim().min(32).max(44),
    inAmount: z.union([z.string().trim().min(1), z.number().int().positive().transform(String)]),
    slippageBps: z.number().int().min(1).max(5_000).optional(),
  }),
  gasless: z.boolean().default(false),
});

const submitTxBodySchema = z.object({
  signedTransaction: z.string().trim().min(32).max(24_000),
  jupiterRequestId: z.string().trim().min(1).max(128).optional(),
});

export interface SwapRoutesDependencies {
  readonly swapService: SwapApplicationService;
  readonly accessTokenService: AccessTokenService;
  readonly revocationStore: AccessTokenRevocationStore;
  readonly rateLimiter: RateLimiter;
  readonly idempotencyStore: IdempotencyStore;
  readonly logger: Logger;
  readonly buildHeaderPolicy: (request: Request) => SecurityHeaderPolicy;
}

export function buildSwapRoutes(deps: SwapRoutesDependencies) {
  return {
    "/api/v1/token/quote": {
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
            scopeKey: `swap:quote:${authResult.value.walletId}`,
            maxRequests: 60,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, quoteBodySchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        const quoteResult = await deps.swapService.getQuote({
          inputMint: bodyResult.value.inputMint,
          outputMint: bodyResult.value.outputMint,
          amountBaseUnits: bodyResult.value.amount,
          slippageBps: bodyResult.value.slippageBps,
        });

        if (!quoteResult.ok) {
          return createAppErrorResponse(quoteResult.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            data: quoteResult.value,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/token/swap": {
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
            scopeKey: `swap:build:${authResult.value.walletId}`,
            maxRequests: 30,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, swapBuildBodySchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        const builtResult = await deps.swapService.buildSwapTransaction({
          takerPublicKey: authResult.value.publicKey,
          inputMint: bodyResult.value.quoteResponse.inputMint,
          outputMint: bodyResult.value.quoteResponse.outputMint,
          amountBaseUnits: bodyResult.value.quoteResponse.inAmount,
          slippageBps: bodyResult.value.quoteResponse.slippageBps ?? 50,
          gasless: bodyResult.value.gasless,
        });

        if (!builtResult.ok) {
          return createAppErrorResponse(builtResult.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            swapTransaction: builtResult.value.swapTransaction,
            jupiterRequestId: builtResult.value.jupiterRequestId,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/token/submit-transaction": {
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
            scopeKey: `swap:submit:${authResult.value.walletId}`,
            maxRequests: 20,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, submitTxBodySchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        return await runIdempotentMutation({
          request,
          scopeKey: `swap:submit:${authResult.value.walletId}`,
          payloadFingerprint: hashRequestPayload(JSON.stringify(bodyResult.value)),
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const submitted = await deps.swapService.submitSignedTransaction({
              walletId: authResult.value.walletId,
              signedTransaction: bodyResult.value.signedTransaction,
              jupiterRequestId: bodyResult.value.jupiterRequestId,
            });

            if (!submitted.ok) {
              return submitted;
            }

            return ok({
              status: 200,
              body: {
                success: true,
                signature: submitted.value.signature,
                status: submitted.value.status,
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },
  };
}
