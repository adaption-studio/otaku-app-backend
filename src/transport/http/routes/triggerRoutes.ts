import type { BunRequest } from "bun";
import { z } from "zod";

import {
  buildDcaOrdersListCard,
  buildLimitOrdersListCard,
  formatTriggerIntervalLabel,
} from "@/application/ai/triggerCardMappers.ts";
import {
  isTriggerAuthRequiredError,
  type TriggerOrderApplicationService,
} from "@/application/trigger/triggerUseCases.ts";
import type {
  AssistantTxProposal,
  DcaScheduleCardContract,
  LimitOrderCardContract,
} from "@/domain/ai/schemas.ts";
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

const verifyChallengeBodySchema = z.object({
  signature: z.string().trim().min(64).max(128),
});

const preparePriceOrderBodySchema = z.object({
  orderKind: z.enum(["single", "oco", "otoco"]).default("single"),
  inputMint: z.string().trim().min(32).max(44),
  outputMint: z.string().trim().min(32).max(44),
  inputAmountBaseUnits: z.string().trim().regex(/^[1-9]\d{0,29}$/u),
  inputAmountUi: z.string().trim().min(1).max(40).optional(),
  inputSymbol: z.string().trim().min(1).max(16).optional(),
  outputSymbol: z.string().trim().min(1).max(16).optional(),
  triggerMint: z.string().trim().min(32).max(44),
  triggerCondition: z.enum(["above", "below"]).optional(),
  triggerPriceUsd: z.number().positive().optional(),
  trailingBps: z.number().int().min(50).max(9_000).optional(),
  tpPriceUsd: z.number().positive().optional(),
  slPriceUsd: z.number().positive().optional(),
  slippageBps: z.number().int().min(0).max(10_000).optional(),
  expiresInDays: z.number().int().min(1).max(365).default(7),
});

const confirmDepositBodySchema = z.object({
  depositRequestId: z.string().trim().min(6).max(96),
  depositSignedTx: z.string().trim().min(32).max(24_000),
});

const confirmCancelBodySchema = z.object({
  cancelRequestId: z.string().trim().min(6).max(96),
  signedTransaction: z.string().trim().min(32).max(24_000),
});

const prepareDcaOrderBodySchema = z.object({
  inputMint: z.string().trim().min(32).max(44),
  outputMint: z.string().trim().min(32).max(44),
  inputAmountBaseUnits: z.string().trim().regex(/^[1-9]\d{0,29}$/u),
  inputAmountUi: z.string().trim().min(1).max(40).optional(),
  inputSymbol: z.string().trim().min(1).max(16).optional(),
  outputSymbol: z.string().trim().min(1).max(16).optional(),
  orderCount: z.number().int().min(2).max(10_000),
  intervalSeconds: z.number().int().min(60).max(31_536_000),
  dcaMode: z.enum(["time_based", "price_conditional"]).default("time_based"),
  minPriceUsd: z.number().positive().optional(),
  maxPriceUsd: z.number().positive().optional(),
  triggerMint: z.string().trim().min(32).max(44).optional(),
});

export interface TriggerRoutesDependencies {
  readonly triggerService: TriggerOrderApplicationService;
  readonly accessTokenService: AccessTokenService;
  readonly revocationStore: AccessTokenRevocationStore;
  readonly rateLimiter: RateLimiter;
  readonly idempotencyStore: IdempotencyStore;
  readonly logger: Logger;
  readonly buildHeaderPolicy: (request: Request) => SecurityHeaderPolicy;
}

export function buildTriggerRoutes(deps: TriggerRoutesDependencies) {
  return {
    "/api/v1/trigger/session": {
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
            scopeKey: `trigger:session:${authResult.value.walletId}`,
            maxRequests: 60,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const status = await deps.triggerService.getSessionStatus(authResult.value.walletId);

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            data: status,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/trigger/auth/challenge": {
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
            scopeKey: `trigger:auth_challenge:${authResult.value.walletId}`,
            maxRequests: 20,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const challenged = await deps.triggerService.requestAuthChallenge(authResult.value.publicKey);

        if (!challenged.ok) {
          return createAppErrorResponse(challenged.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            data: challenged.value,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/trigger/auth/verify": {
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
            scopeKey: `trigger:auth_verify:${authResult.value.walletId}`,
            maxRequests: 20,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, verifyChallengeBodySchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        const verified = await deps.triggerService.verifyAuthChallenge({
          walletId: authResult.value.walletId,
          publicKey: authResult.value.publicKey,
          signature: bodyResult.value.signature,
        });

        if (!verified.ok) {
          return createAppErrorResponse(verified.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            data: verified.value,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/trigger/orders/price": {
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
            scopeKey: `trigger:price:list:${authResult.value.walletId}`,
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
        const rawState = url.searchParams.get("state");
        const state = rawState === "past" ? "past" : "active";
        const mint = url.searchParams.get("mint")?.trim() || undefined;
        const parsedLimit = Number(url.searchParams.get("limit") ?? "20");

        const limit = Number.isFinite(parsedLimit)
          ? Math.max(1, Math.min(50, Math.trunc(parsedLimit)))
          : 20;

        const listed = await deps.triggerService.listLimitOrders({
          walletId: authResult.value.walletId,
          publicKey: authResult.value.publicKey,
          state,
          mint,
          limit,
        });

        if (!listed.ok) {
          if (isTriggerAuthRequiredError(listed.error)) {
            return createSecuredJsonResponse({
              status: 401,
              body: {
                success: false,
                error: listed.error.message,
                code: "TRIGGER_AUTH_REQUIRED",
                card: buildLimitOrdersListCard({
                  walletAddress: authResult.value.publicKey,
                  orders: [],
                  requiresTriggerAuth: true,
                }),
                requestId: headerPolicy.requestId,
              },
              headerPolicy,
            });
          }

          return createAppErrorResponse(listed.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            data: { orders: listed.value },
            card: buildLimitOrdersListCard({
              walletAddress: authResult.value.publicKey,
              orders: listed.value,
              requiresTriggerAuth: false,
            }),
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/trigger/orders/price/prepare": {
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
            scopeKey: `trigger:price:prepare:${authResult.value.walletId}`,
            maxRequests: 20,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, preparePriceOrderBodySchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        return await runIdempotentMutation({
          request,
          scopeKey: `trigger:price:prepare:${authResult.value.walletId}`,
          payloadFingerprint: hashRequestPayload(JSON.stringify(bodyResult.value)),
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const p = bodyResult.value;

            const prepared = await deps.triggerService.prepareCreateLimitOrder({
              walletId: authResult.value.walletId,
              publicKey: authResult.value.publicKey,
              orderKind: p.orderKind,
              inputMint: p.inputMint,
              outputMint: p.outputMint,
              inputAmountBaseUnits: p.inputAmountBaseUnits,
              triggerMint: p.triggerMint,
              triggerCondition: p.triggerCondition,
              triggerPriceUsd: p.triggerPriceUsd,
              trailingBps: p.trailingBps,
              tpPriceUsd: p.tpPriceUsd,
              slPriceUsd: p.slPriceUsd,
              slippageBps: p.slippageBps,
              expiresInDays: p.expiresInDays,
            });

            if (!prepared.ok) {
              return prepared;
            }

            const targetPriceLabel =
              p.orderKind === "oco"
                ? `TP $${p.tpPriceUsd ?? "-"} / SL $${p.slPriceUsd ?? "-"}`
                : p.orderKind === "otoco"
                  ? `Entry $${p.triggerPriceUsd ?? "-"} · TP $${p.tpPriceUsd ?? "-"} / SL $${p.slPriceUsd ?? "-"}`
                  : `$${p.triggerPriceUsd ?? "-"}`;

            const proposal: AssistantTxProposal = {
              id: `prop_${Bun.randomUUIDv7()}`,
              kind: "limit_order_create",
              transactionBase64: prepared.value.transactionBase64,
              advisoryTitle: `Create Limit Order (${targetPriceLabel})`,
              submitMode: "jupiter_trigger_create_price",
              triggerMeta: {
                requestId: prepared.value.depositRequestId,
              },
            };

            const card: LimitOrderCardContract = {
              type: "limit_order",
              orderType: p.orderKind === "oco" ? "OCO (TP/SL)" : p.orderKind === "otoco" ? "OTOCO (Entry + TP/SL)" : "Limit Order",
              orderKind: p.orderKind,
              orderId: null,
              inputSymbol: p.inputSymbol ?? p.inputMint.slice(0, 4),
              inputMint: p.inputMint,
              outputSymbol: p.outputSymbol ?? p.outputMint.slice(0, 4),
              outputMint: p.outputMint,
              amount: p.inputAmountUi ?? p.inputAmountBaseUnits,
              totalValueUsd: null,
              currentPriceUsd: null,
              triggerPriceUsd: p.triggerPriceUsd ?? null,
              tpPriceUsd: p.tpPriceUsd ?? null,
              slPriceUsd: p.slPriceUsd ?? null,
              targetPriceLabel,
              expiresInDays: p.expiresInDays,
              requiresTriggerAuth: false,
              status: "ready",
            };

            return ok({
              status: 200,
              body: {
                success: true,
                proposal,
                card,
                data: prepared.value,
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },

    "/api/v1/trigger/orders/price/confirm": {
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
            scopeKey: `trigger:price:confirm:${authResult.value.walletId}`,
            maxRequests: 20,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, confirmDepositBodySchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        return await runIdempotentMutation({
          request,
          scopeKey: `trigger:price:confirm:${authResult.value.walletId}`,
          payloadFingerprint: hashRequestPayload(JSON.stringify(bodyResult.value)),
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const confirmed = await deps.triggerService.confirmCreateLimitOrder({
              walletId: authResult.value.walletId,
              publicKey: authResult.value.publicKey,
              depositRequestId: bodyResult.value.depositRequestId,
              depositSignedTx: bodyResult.value.depositSignedTx,
            });

            if (!confirmed.ok) {
              return confirmed;
            }

            return ok({
              status: 200,
              body: {
                success: true,
                data: confirmed.value,
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },

    "/api/v1/trigger/orders/price/:orderId/cancel": {
      POST: async (
        request: BunRequest<"/api/v1/trigger/orders/price/:orderId/cancel">,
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
            scopeKey: `trigger:price:cancel:${authResult.value.walletId}`,
            maxRequests: 20,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const orderId = request.params.orderId;

        const prepared = await deps.triggerService.prepareCancelLimitOrder({
          walletId: authResult.value.walletId,
          publicKey: authResult.value.publicKey,
          orderId,
        });

        if (!prepared.ok) {
          return createAppErrorResponse(prepared.error, headerPolicy);
        }

        const proposal: AssistantTxProposal = {
          id: `prop_${Bun.randomUUIDv7()}`,
          kind: "limit_order_cancel",
          transactionBase64: prepared.value.transactionBase64,
          advisoryTitle: "Cancel Limit Order & Withdraw",
          submitMode: "jupiter_trigger_cancel_price",
          triggerMeta: {
            requestId: prepared.value.cancelRequestId,
            orderId: prepared.value.orderId,
          },
        };

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            proposal,
            data: prepared.value,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/trigger/orders/price/:orderId/confirm-cancel": {
      POST: async (
        request: BunRequest<"/api/v1/trigger/orders/price/:orderId/confirm-cancel">,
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
            scopeKey: `trigger:price:confirm_cancel:${authResult.value.walletId}`,
            maxRequests: 20,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, confirmCancelBodySchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        return await runIdempotentMutation({
          request,
          scopeKey: `trigger:price:confirm_cancel:${authResult.value.walletId}`,
          payloadFingerprint: hashRequestPayload(
            JSON.stringify({
              orderId: request.params.orderId,
              ...bodyResult.value,
            }),
          ),
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const confirmed = await deps.triggerService.confirmCancelLimitOrder({
              walletId: authResult.value.walletId,
              publicKey: authResult.value.publicKey,
              orderId: request.params.orderId,
              cancelRequestId: bodyResult.value.cancelRequestId,
              signedTransaction: bodyResult.value.signedTransaction,
            });

            if (!confirmed.ok) {
              return confirmed;
            }

            return ok({
              status: 200,
              body: {
                success: true,
                data: confirmed.value,
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },

    "/api/v1/trigger/orders/dca": {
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
            scopeKey: `trigger:dca:list:${authResult.value.walletId}`,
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
        const rawState = url.searchParams.get("state");
        const state = rawState === "past" ? "past" : "active";
        const mint = url.searchParams.get("mint")?.trim() || undefined;
        const parsedLimit = Number(url.searchParams.get("limit") ?? "20");

        const limit = Number.isFinite(parsedLimit)
          ? Math.max(1, Math.min(50, Math.trunc(parsedLimit)))
          : 20;

        const listed = await deps.triggerService.listDcaOrders({
          walletId: authResult.value.walletId,
          publicKey: authResult.value.publicKey,
          state,
          mint,
          limit,
        });

        if (!listed.ok) {
          if (isTriggerAuthRequiredError(listed.error)) {
            return createSecuredJsonResponse({
              status: 401,
              body: {
                success: false,
                error: listed.error.message,
                code: "TRIGGER_AUTH_REQUIRED",
                card: buildDcaOrdersListCard({
                  walletAddress: authResult.value.publicKey,
                  orders: [],
                  requiresTriggerAuth: true,
                }),
                requestId: headerPolicy.requestId,
              },
              headerPolicy,
            });
          }

          return createAppErrorResponse(listed.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            data: { orders: listed.value },
            card: buildDcaOrdersListCard({
              walletAddress: authResult.value.publicKey,
              orders: listed.value,
              requiresTriggerAuth: false,
            }),
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/trigger/orders/dca/prepare": {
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
            scopeKey: `trigger:dca:prepare:${authResult.value.walletId}`,
            maxRequests: 20,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, prepareDcaOrderBodySchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        return await runIdempotentMutation({
          request,
          scopeKey: `trigger:dca:prepare:${authResult.value.walletId}`,
          payloadFingerprint: hashRequestPayload(JSON.stringify(bodyResult.value)),
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const p = bodyResult.value;

            const prepared = await deps.triggerService.prepareCreateDcaOrder({
              walletId: authResult.value.walletId,
              publicKey: authResult.value.publicKey,
              inputMint: p.inputMint,
              outputMint: p.outputMint,
              inputAmountBaseUnits: p.inputAmountBaseUnits,
              orderCount: p.orderCount,
              intervalSeconds: p.intervalSeconds,
              dcaMode: p.dcaMode,
              minPriceUsd: p.minPriceUsd,
              maxPriceUsd: p.maxPriceUsd,
              triggerMint: p.triggerMint,
            });

            if (!prepared.ok) {
              return prepared;
            }

            const totalUiNum = Number(p.inputAmountUi ?? "0");

            const orderAmountUi =
              Number.isFinite(totalUiNum) && totalUiNum > 0
                ? Number((totalUiNum / p.orderCount).toFixed(4)).toString()
                : p.inputAmountBaseUnits;

            const proposal: AssistantTxProposal = {
              id: `prop_${Bun.randomUUIDv7()}`,
              kind: "dca_order_create",
              transactionBase64: prepared.value.transactionBase64,
              advisoryTitle: `Start DCA (${p.orderCount} rounds · ${formatTriggerIntervalLabel(p.intervalSeconds)})`,
              submitMode: "jupiter_trigger_create_dca",
              triggerMeta: {
                requestId: prepared.value.depositRequestId,
              },
            };

            const card: DcaScheduleCardContract = {
              type: "dca_schedule",
              orderId: null,
              inputSymbol: p.inputSymbol ?? p.inputMint.slice(0, 4),
              inputMint: p.inputMint,
              outputSymbol: p.outputSymbol ?? p.outputMint.slice(0, 4),
              outputMint: p.outputMint,
              totalAmount: p.inputAmountUi ?? p.inputAmountBaseUnits,
              orderAmount: orderAmountUi,
              intervalSeconds: p.intervalSeconds,
              frequency: formatTriggerIntervalLabel(p.intervalSeconds),
              totalOrders: p.orderCount,
              completedOrders: 0,
              avgEntryPrice: "Pending",
              nextExecution: "Immediately on approval",
              requiresTriggerAuth: false,
              status: "ready",
            };

            return ok({
              status: 200,
              body: {
                success: true,
                proposal,
                card,
                data: prepared.value,
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },

    "/api/v1/trigger/orders/dca/confirm": {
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
            scopeKey: `trigger:dca:confirm:${authResult.value.walletId}`,
            maxRequests: 20,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, confirmDepositBodySchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        return await runIdempotentMutation({
          request,
          scopeKey: `trigger:dca:confirm:${authResult.value.walletId}`,
          payloadFingerprint: hashRequestPayload(JSON.stringify(bodyResult.value)),
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const confirmed = await deps.triggerService.confirmCreateDcaOrder({
              walletId: authResult.value.walletId,
              publicKey: authResult.value.publicKey,
              depositRequestId: bodyResult.value.depositRequestId,
              depositSignedTx: bodyResult.value.depositSignedTx,
            });

            if (!confirmed.ok) {
              return confirmed;
            }

            return ok({
              status: 200,
              body: {
                success: true,
                data: confirmed.value,
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },

    "/api/v1/trigger/orders/dca/:orderId/cancel": {
      POST: async (
        request: BunRequest<"/api/v1/trigger/orders/dca/:orderId/cancel">,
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
            scopeKey: `trigger:dca:cancel:${authResult.value.walletId}`,
            maxRequests: 20,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const prepared = await deps.triggerService.prepareCancelDcaOrder({
          walletId: authResult.value.walletId,
          publicKey: authResult.value.publicKey,
          orderId: request.params.orderId,
        });

        if (!prepared.ok) {
          return createAppErrorResponse(prepared.error, headerPolicy);
        }

        const proposal: AssistantTxProposal = {
          id: `prop_${Bun.randomUUIDv7()}`,
          kind: "dca_order_cancel",
          transactionBase64: prepared.value.transactionBase64,
          advisoryTitle: "Cancel DCA & Withdraw Remainder",
          submitMode: "jupiter_trigger_cancel_dca",
          triggerMeta: {
            requestId: prepared.value.cancelRequestId,
            orderId: prepared.value.orderId,
          },
        };

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            proposal,
            data: prepared.value,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/trigger/orders/dca/:orderId/confirm-cancel": {
      POST: async (
        request: BunRequest<"/api/v1/trigger/orders/dca/:orderId/confirm-cancel">,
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
            scopeKey: `trigger:dca:confirm_cancel:${authResult.value.walletId}`,
            maxRequests: 20,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, confirmCancelBodySchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        return await runIdempotentMutation({
          request,
          scopeKey: `trigger:dca:confirm_cancel:${authResult.value.walletId}`,
          payloadFingerprint: hashRequestPayload(
            JSON.stringify({
              orderId: request.params.orderId,
              ...bodyResult.value,
            }),
          ),
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const confirmed = await deps.triggerService.confirmCancelDcaOrder({
              walletId: authResult.value.walletId,
              publicKey: authResult.value.publicKey,
              orderId: request.params.orderId,
              cancelRequestId: bodyResult.value.cancelRequestId,
              signedTransaction: bodyResult.value.signedTransaction,
            });

            if (!confirmed.ok) {
              return confirmed;
            }

            return ok({
              status: 200,
              body: {
                success: true,
                data: confirmed.value,
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },
  };
}
