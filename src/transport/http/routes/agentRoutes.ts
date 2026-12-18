import type { BunRequest } from "bun";
import { z } from "zod";

import type { AgentApplicationService } from "@/application/agents/agentUseCases.ts";
import type {
  AccessTokenRevocationStore,
  AccessTokenService,
} from "@/domain/auth/ports.ts";
import type { IdempotencyStore, RateLimiter } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import type { SecurityHeaderPolicy } from "@/security/securityHeaders.ts";
import { AppError } from "@/shared/errors.ts";
import { jsonObjectSchema } from "@/shared/json.ts";
import { err, ok } from "@/shared/result.ts";
import { createAppErrorResponse, createSecuredJsonResponse } from "@/transport/http/envelope.ts";
import {
  authenticateBearerRequest,
  enforceRateLimit,
  hashRequestPayload,
  parseJsonBody,
  runIdempotentMutation,
} from "@/transport/http/requestGuards.ts";

const agentIdParamSchema = z.string().trim().uuid();

const createAgentBodySchema = z.object({
  agentName: z.string().trim().min(1).max(64),
  systemInstruction: z.string().trim().min(1).max(8000),
  watchWallets: z.array(z.string().trim().min(32).max(48)).max(10).default([]),
  watchTwitter: z.array(z.string().trim().min(1).max(32)).max(10).default([]),
  taskConfig: jsonObjectSchema.optional(),
});

const signalAgentBodySchema = z.object({
  type: z.enum(["STOP", "START", "RESUME", "USER_MESSAGE", "MANUAL_PROMPT", "CORRECTION"]),
  message: z.string().trim().max(4000).optional(),
  prompt: z.string().trim().max(4000).optional(),
  payload: jsonObjectSchema.optional(),
});

const withdrawAgentBodySchema = z.object({
  mint: z.string().trim().min(32).max(48).optional(),
  amountDecimal: z
    .string()
    .trim()
    .regex(/^(?:0|[1-9]\d*)(?:\.\d+)?$/u, "amountDecimal must be a positive decimal string."),
});

export interface AgentRoutesDependencies {
  readonly agentService: AgentApplicationService;
  readonly accessTokenService: AccessTokenService;
  readonly revocationStore: AccessTokenRevocationStore;
  readonly idempotencyStore: IdempotencyStore;
  readonly rateLimiter: RateLimiter;
  readonly logger: Logger;
  readonly buildHeaderPolicy: (request: Request) => SecurityHeaderPolicy;
}

type AgentIdParseOutcome =
  | { readonly ok: true; readonly agentId: string }
  | { readonly ok: false; readonly response: Response };

function parseAgentId(rawId: string, headerPolicy: SecurityHeaderPolicy): AgentIdParseOutcome {
  const checked = agentIdParamSchema.safeParse(rawId);

  if (!checked.success) {
    return {
      ok: false,
      response: createAppErrorResponse(
        AppError.validation("Invalid agent identifier."),
        headerPolicy,
      ),
    };
  }

  return {
    ok: true,
    agentId: checked.data,
  };
}

function normalizeSignalType(
  rawType: z.infer<typeof signalAgentBodySchema>["type"],
): "STOP" | "RESUME" | "USER_MESSAGE" | "MANUAL_PROMPT" | "CORRECTION" {
  return rawType === "START" ? "RESUME" : rawType;
}

export function buildAgentRoutes(deps: AgentRoutesDependencies) {
  return {
    "/api/v1/agents": {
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
            scopeKey: `agents:list:${authResult.value.walletId}`,
            maxRequests: 60,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const agents = await deps.agentService.listAgents(authResult.value.walletId);

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            agents,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/agents/create": {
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
            scopeKey: `agents:create:${authResult.value.walletId}`,
            maxRequests: 10,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, createAgentBodySchema, 64 * 1024);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        const payload = bodyResult.value;
        const fingerprint = hashRequestPayload(JSON.stringify(payload));

        return runIdempotentMutation({
          request,
          scopeKey: `agents:create:${authResult.value.walletId}`,
          payloadFingerprint: fingerprint,
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const created = await deps.agentService.createAgent({
              ownerWalletId: authResult.value.walletId,
              ownerPublicKey: authResult.value.publicKey,
              agentName: payload.agentName,
              systemInstruction: payload.systemInstruction,
              watchWallets: payload.watchWallets,
              watchTwitter: payload.watchTwitter,
              taskConfig: payload.taskConfig,
            });

            if (!created.ok) {
              return err(created.error);
            }

            return ok({
              status: 202,
              body: {
                success: true,
                agent: created.value,
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },

    "/api/v1/agents/:agentId": {
      DELETE: async (request: BunRequest<"/api/v1/agents/:agentId">): Promise<Response> => {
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
            scopeKey: `agents:delete:${authResult.value.walletId}`,
            maxRequests: 20,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const parsedId = parseAgentId(request.params.agentId, headerPolicy);

        if (!parsedId.ok) {
          return parsedId.response;
        }

        const deleted = await deps.agentService.deleteAgent(
          parsedId.agentId,
          authResult.value.walletId,
        );

        if (!deleted.ok) {
          return createAppErrorResponse(deleted.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/agents/:agentId/config": {
      GET: async (request: BunRequest<"/api/v1/agents/:agentId/config">): Promise<Response> => {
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
            scopeKey: `agents:config:${authResult.value.walletId}`,
            maxRequests: 60,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const parsedId = parseAgentId(request.params.agentId, headerPolicy);

        if (!parsedId.ok) {
          return parsedId.response;
        }

        const configResult = await deps.agentService.getAgentConfig(
          parsedId.agentId,
          authResult.value.walletId,
        );

        if (!configResult.ok) {
          return createAppErrorResponse(configResult.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            ...configResult.value,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/agents/:agentId/actions": {
      GET: async (request: BunRequest<"/api/v1/agents/:agentId/actions">): Promise<Response> => {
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
            scopeKey: `agents:actions:${authResult.value.walletId}`,
            maxRequests: 60,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const parsedId = parseAgentId(request.params.agentId, headerPolicy);

        if (!parsedId.ok) {
          return parsedId.response;
        }

        const url = new URL(request.url);
        const rawLimit = Number(url.searchParams.get("limit") ?? "50");
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, rawLimit) : 50;

        const actionsResult = await deps.agentService.getAgentActions(
          parsedId.agentId,
          authResult.value.walletId,
          limit,
        );

        if (!actionsResult.ok) {
          return createAppErrorResponse(actionsResult.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            actions: actionsResult.value,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/agents/:agentId/signal": {
      POST: async (request: BunRequest<"/api/v1/agents/:agentId/signal">): Promise<Response> => {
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
            scopeKey: `agents:signal:${authResult.value.walletId}`,
            maxRequests: 30,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const parsedId = parseAgentId(request.params.agentId, headerPolicy);

        if (!parsedId.ok) {
          return parsedId.response;
        }

        const bodyResult = await parseJsonBody(request, signalAgentBodySchema, 32 * 1024);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        const payload = bodyResult.value;

        const fingerprint = hashRequestPayload(
          JSON.stringify({ agentId: parsedId.agentId, payload }),
        );

        return runIdempotentMutation({
          request,
          scopeKey: `agents:signal:${authResult.value.walletId}`,
          payloadFingerprint: fingerprint,
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const signaled = await deps.agentService.signalAgent({
              agentId: parsedId.agentId,
              ownerWalletId: authResult.value.walletId,
              signalType: normalizeSignalType(payload.type),
              message: payload.message ?? payload.prompt,
              payload: payload.payload,
            });

            if (!signaled.ok) {
              return err(signaled.error);
            }

            return ok({
              status: 200,
              body: {
                success: true,
                signalId: signaled.value.signalId,
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },

    "/api/v1/agents/:agentId/withdraw": {
      POST: async (request: BunRequest<"/api/v1/agents/:agentId/withdraw">): Promise<Response> => {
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
            scopeKey: `agents:withdraw:${authResult.value.walletId}`,
            maxRequests: 10,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const parsedId = parseAgentId(request.params.agentId, headerPolicy);

        if (!parsedId.ok) {
          return parsedId.response;
        }

        const bodyResult = await parseJsonBody(request, withdrawAgentBodySchema, 16 * 1024);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        const payload = bodyResult.value;

        const fingerprint = hashRequestPayload(
          JSON.stringify({ agentId: parsedId.agentId, payload }),
        );

        return runIdempotentMutation({
          request,
          scopeKey: `agents:withdraw:${authResult.value.walletId}`,
          payloadFingerprint: fingerprint,
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const withdrawn = await deps.agentService.withdrawToOwner({
              agentId: parsedId.agentId,
              ownerWalletId: authResult.value.walletId,
              ownerPublicKey: authResult.value.publicKey,
              mint: payload.mint,
              amountDecimal: payload.amountDecimal,
            });

            if (!withdrawn.ok) {
              return err(withdrawn.error);
            }

            return ok({
              status: 200,
              body: {
                success: true,
                ...withdrawn.value,
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },
  };
}
