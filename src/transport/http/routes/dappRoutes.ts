import { z } from "zod";

import type { DappDirectoryApplicationService } from "@/application/dapps/dappUseCases.ts";
import type { RateLimiter } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import type { SecurityHeaderPolicy } from "@/security/securityHeaders.ts";
import { AppError } from "@/shared/errors.ts";
import { createAppErrorResponse, createSecuredJsonResponse } from "@/transport/http/envelope.ts";
import {
  type ClientIpResolverServer,
  enforceRateLimit,
  parseJsonBody,
  resolveClientIp,
} from "@/transport/http/requestGuards.ts";

const MAX_VISIT_BODY_BYTES = 4 * 1024;

const recordVisitBodySchema = z
  .object({
    dapp_id: z.string().trim().min(1).max(100).optional(),
    dappId: z.string().trim().min(1).max(100).optional(),
    url: z.string().trim().min(8).max(512).optional(),
  })
  .refine(
    (data) => data.dapp_id !== undefined || data.dappId !== undefined || data.url !== undefined,
    { message: "Provide dapp_id or url." },
  );

export interface DappRoutesDependencies {
  readonly dappService: DappDirectoryApplicationService;
  readonly rateLimiter: RateLimiter;
  readonly logger: Logger;
  readonly trustProxyHeaders: boolean;
  readonly buildHeaderPolicy: (request: Request) => SecurityHeaderPolicy;
}

export function buildDappRoutes(deps: DappRoutesDependencies) {
  return {
    "/api/v1/dapps/explore": {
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
            scopeKey: `dapps:explore:${clientIp}`,
            maxRequests: 120,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const category = new URL(request.url).searchParams.get("category") ?? undefined;
        const feed = await deps.dappService.getExploreFeed(category);

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            country: feed.country,
            sections: feed.sections,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/dapps/list": {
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
            scopeKey: `dapps:list:${clientIp}`,
            maxRequests: 120,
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
        const rawOffset = Number(url.searchParams.get("offset") ?? "0");

        if (!Number.isFinite(rawLimit) || rawLimit < 1 || rawLimit > 100) {
          return createAppErrorResponse(
            AppError.validation("dApp list limit must be between 1 and 100."),
            headerPolicy,
          );
        }

        if (!Number.isFinite(rawOffset) || rawOffset < 0) {
          return createAppErrorResponse(
            AppError.validation("dApp list offset must be 0 or greater."),
            headerPolicy,
          );
        }

        const result = await deps.dappService.listDapps({
          category: url.searchParams.get("category") ?? undefined,
          search: url.searchParams.get("q") ?? url.searchParams.get("search") ?? undefined,
          limit: rawLimit,
          offset: rawOffset,
        });

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            data: result.items,
            total: result.total,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/dapps/categories": {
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
            scopeKey: `dapps:categories:${clientIp}`,
            maxRequests: 120,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const categories = deps.dappService.listCategories();

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            data: categories,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/dapps/visit": {
      POST: async (request: Request, server: ClientIpResolverServer): Promise<Response> => {
        const headerPolicy = deps.buildHeaderPolicy(request);

        const clientIp = resolveClientIp({
          request,
          server,
          trustProxyHeaders: deps.trustProxyHeaders,
        });

        const blocked = await enforceRateLimit({
          rateLimiter: deps.rateLimiter,
          policy: {
            scopeKey: `dapps:visit:${clientIp}`,
            maxRequests: 60,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const parsedBody = await parseJsonBody(
          request,
          recordVisitBodySchema,
          MAX_VISIT_BODY_BYTES,
        );

        if (!parsedBody.ok) {
          return createAppErrorResponse(parsedBody.error, headerPolicy);
        }

        const result = await deps.dappService.recordVisit({
          dappId: parsedBody.value.dapp_id ?? parsedBody.value.dappId,
          url: parsedBody.value.url,
        });

        if (!result.ok) {
          return createAppErrorResponse(result.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            recorded: result.value.recorded,
            slug: result.value.slug,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },
  };
}
