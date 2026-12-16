import type { BunRequest } from "bun";
import { z } from "zod";

import type { AiChatApplicationService } from "@/application/ai/aiChatUseCases.ts";
import type {
  AccessTokenRevocationStore,
  AccessTokenService,
} from "@/domain/auth/ports.ts";
import { incomingChatMessageSchema } from "@/domain/ai/schemas.ts";
import type { RateLimiter } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { applySecurityHeaders, type SecurityHeaderPolicy } from "@/security/securityHeaders.ts";
import { AppError } from "@/shared/errors.ts";
import { jsonValueSchema } from "@/shared/json.ts";
import { createAppErrorResponse, createSecuredJsonResponse } from "@/transport/http/envelope.ts";
import {
  authenticateBearerRequest,
  enforceRateLimit,
  parseJsonBody,
} from "@/transport/http/requestGuards.ts";

const MAX_CHAT_STREAM_BODY_BYTES = 2 * 1024 * 1024;

const MAX_CHAT_SYNC_BODY_BYTES = 128 * 1024;

const chatStreamBodySchema = z.object({
  id: z.string().max(128).optional(),
  messageId: z.string().max(128).optional(),
  trigger: z.enum(["submit-message", "resume-stream"]).optional(),
  messages: z.array(incomingChatMessageSchema).min(1).max(60),
});

const createChatBodySchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
});

const syncMessagesBodySchema = z.object({
  messages: z
    .array(
      z.object({
        local_id: z.string().trim().min(1).max(128),
        role: z.enum(["user", "assistant", "system"]),
        content: z.object({
          text: z.string().max(32_000).default(""),
          parts: z.array(jsonValueSchema).max(64).default([]),
        }),
      }),
    )
    .min(1)
    .max(100),
});

const putMemoryBodySchema = z.object({
  key: z.string().trim().min(1).max(120),
  value: jsonValueSchema,
});

export interface AiRoutesServerTimeout {
  timeout(request: Request, seconds: number): void;
}

export interface AiRoutesDependencies {
  readonly aiChatService: AiChatApplicationService;
  readonly accessTokenService: AccessTokenService;
  readonly revocationStore: AccessTokenRevocationStore;
  readonly rateLimiter: RateLimiter;
  readonly logger: Logger;
  readonly buildHeaderPolicy: (request: Request) => SecurityHeaderPolicy;
}

export function buildAiRoutes(deps: AiRoutesDependencies) {
  return {
    "/api/v1/chat": {
      POST: async (request: Request, server: AiRoutesServerTimeout): Promise<Response> => {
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
            scopeKey: `ai:chat:${authResult.value.walletId}`,
            maxRequests: 20,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(
          request,
          chatStreamBodySchema,
          MAX_CHAT_STREAM_BODY_BYTES,
        );

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        // Disable idle socket timeout for pure-Bun SSE AI streaming.
        server.timeout(request, 0);

        const streamResult = await deps.aiChatService.streamChat({
          walletId: authResult.value.walletId,
          publicKey: authResult.value.publicKey,
          messages: bodyResult.value.messages,
          requestId: headerPolicy.requestId,
        });

        if (!streamResult.ok) {
          return createAppErrorResponse(streamResult.error, headerPolicy);
        }

        const responseHeaders = new Headers(streamResult.value.headers);

        applySecurityHeaders(responseHeaders, headerPolicy);
        responseHeaders.set("Cache-Control", "no-cache, no-transform");
        responseHeaders.set("X-Accel-Buffering", "no");

        return new Response(streamResult.value.body, {
          status: streamResult.value.status,
          headers: responseHeaders,
        });
      },
    },

    "/api/v1/chats": {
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
            scopeKey: `ai:chats:list:${authResult.value.walletId}`,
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
        const rawLimit = Number(url.searchParams.get("limit") ?? "20");

        if (!Number.isFinite(rawLimit) || rawLimit < 1 || rawLimit > 50) {
          return createAppErrorResponse(
            AppError.validation("Chat list limit must be between 1 and 50."),
            headerPolicy,
          );
        }

        const listed = await deps.aiChatService.listChatSessions({
          walletId: authResult.value.walletId,
          limit: rawLimit,
          cursor: url.searchParams.get("cursor") ?? undefined,
        });

        if (!listed.ok) {
          return createAppErrorResponse(listed.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            chats: listed.value.sessions.map((item) => ({
              id: item.id,
              title: item.title,
              created_at: item.createdAt.toISOString(),
              updated_at: item.updatedAt.toISOString(),
            })),
            next_cursor: listed.value.nextCursor.present ? listed.value.nextCursor.value : null,
            has_more: listed.value.hasMore,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },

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
            scopeKey: `ai:chats:create:${authResult.value.walletId}`,
            maxRequests: 30,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const parsedBody = await parseJsonBody(request, createChatBodySchema);
        const title = parsedBody.ok ? parsedBody.value.title : undefined;

        const session = await deps.aiChatService.createChatSession({
          walletId: authResult.value.walletId,
          title,
        });

        return createSecuredJsonResponse({
          status: 201,
          body: {
            success: true,
            chat: {
              id: session.id,
              title: session.title,
              created_at: session.createdAt.toISOString(),
              updated_at: session.updatedAt.toISOString(),
            },
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/chats/:id": {
      GET: async (request: BunRequest<"/api/v1/chats/:id">): Promise<Response> => {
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
            scopeKey: `ai:chats:history:${authResult.value.walletId}`,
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
        const rawLimit = Number(url.searchParams.get("limit") ?? "50");

        if (!Number.isFinite(rawLimit) || rawLimit < 1 || rawLimit > 100) {
          return createAppErrorResponse(
            AppError.validation("Message limit must be between 1 and 100."),
            headerPolicy,
          );
        }

        const history = await deps.aiChatService.getChatHistory({
          walletId: authResult.value.walletId,
          chatId: request.params.id,
          limit: rawLimit,
          cursor: url.searchParams.get("cursor") ?? undefined,
        });

        if (!history.ok) {
          return createAppErrorResponse(history.error, headerPolicy);
        }

        const { session, messages, nextCursor, hasMore } = history.value;

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            chat_id: session.id,
            title: session.title,
            created_at: session.createdAt.toISOString(),
            updated_at: session.updatedAt.toISOString(),
            messages: messages.map((msg) => ({
              id: msg.id,
              role: msg.role,
              content: {
                text: msg.contentText,
                parts: msg.contentParts,
              },
              created_at: msg.createdAt.toISOString(),
            })),
            next_cursor: nextCursor.present ? nextCursor.value : null,
            has_more: hasMore,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },

      DELETE: async (request: BunRequest<"/api/v1/chats/:id">): Promise<Response> => {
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
            scopeKey: `ai:chats:delete:${authResult.value.walletId}`,
            maxRequests: 30,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const deleted = await deps.aiChatService.deleteChatSession(
          authResult.value.walletId,
          request.params.id,
        );

        if (!deleted.ok) {
          return createAppErrorResponse(deleted.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            deleted: true,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/chats/:id/sync": {
      POST: async (request: BunRequest<"/api/v1/chats/:id/sync">): Promise<Response> => {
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
            scopeKey: `ai:chats:sync:${authResult.value.walletId}`,
            maxRequests: 60,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(
          request,
          syncMessagesBodySchema,
          MAX_CHAT_SYNC_BODY_BYTES,
        );

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        const synced = await deps.aiChatService.syncChatMessages({
          walletId: authResult.value.walletId,
          chatId: request.params.id,
          messages: bodyResult.value.messages.map((item) => ({
            localId: item.local_id,
            role: item.role,
            contentText: item.content.text,
            contentParts: item.content.parts,
          })),
        });

        if (!synced.ok) {
          return createAppErrorResponse(synced.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            title: synced.value.title,
            synced_messages: synced.value.syncedMessages.map((item) => ({
              local_id: item.localId,
              server_id: item.serverId,
              created_at: item.createdAt.toISOString(),
            })),
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/ai/memory": {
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
            scopeKey: `ai:memory:get:${authResult.value.walletId}`,
            maxRequests: 60,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const memory = await deps.aiChatService.getMemory(authResult.value.walletId);

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            count: Object.keys(memory).length,
            memory,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },

      PUT: async (request: Request): Promise<Response> => {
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
            scopeKey: `ai:memory:put:${authResult.value.walletId}`,
            maxRequests: 30,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, putMemoryBodySchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        const updated = await deps.aiChatService.putMemoryKey({
          walletId: authResult.value.walletId,
          key: bodyResult.value.key,
          value: bodyResult.value.value,
        });

        if (!updated.ok) {
          return createAppErrorResponse(updated.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            count: Object.keys(updated.value).length,
            memory: updated.value,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },

      DELETE: async (request: Request): Promise<Response> => {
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
            scopeKey: `ai:memory:delete:${authResult.value.walletId}`,
            maxRequests: 30,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const key = new URL(request.url).searchParams.get("key") ?? undefined;

        await deps.aiChatService.clearMemory(authResult.value.walletId, key);

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            cleared: true,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },
  };
}
