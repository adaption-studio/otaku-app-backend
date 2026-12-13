import type { SolanaRpcProxyService } from "@/application/rpc/rpcProxyService.ts";
import type {
  AccessTokenRevocationStore,
  AccessTokenService,
} from "@/domain/auth/ports.ts";
import type { RateLimiter } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import type { ScopedRpcTokenService } from "@/security/rpcTokenService.ts";
import { applySecurityHeaders, type SecurityHeaderPolicy } from "@/security/securityHeaders.ts";
import { AppError } from "@/shared/errors.ts";
import { ok, type Result } from "@/shared/result.ts";
import { createAppErrorResponse, createSecuredJsonResponse } from "@/transport/http/envelope.ts";
import {
  authenticateBearerRequest,
  enforceRateLimit,
  readBoundedUtf8Body,
} from "@/transport/http/requestGuards.ts";

const RPC_MAX_BODY_BYTES = 128 * 1024;

export interface RpcRoutesDependencies {
  readonly rpcProxyService: SolanaRpcProxyService;
  readonly rpcTokenService: ScopedRpcTokenService;
  readonly accessTokenService: AccessTokenService;
  readonly revocationStore: AccessTokenRevocationStore;
  readonly rateLimiter: RateLimiter;
  readonly logger: Logger;
  readonly buildHeaderPolicy: (request: Request) => SecurityHeaderPolicy;
}

async function authenticateRpcRequest(
  request: Request,
  requestId: string,
  deps: RpcRoutesDependencies,
): Promise<Result<{ readonly walletId: string }, AppError>> {
  const headerToken = request.headers.get("x-rpc-token")?.trim();
  const queryToken = new URL(request.url).searchParams.get("token")?.trim();

  const scopedToken = headerToken !== undefined && headerToken.length > 0
    ? headerToken
    : queryToken;

  if (scopedToken !== undefined && scopedToken.length > 0) {
    const verified = deps.rpcTokenService.verifyToken(scopedToken);

    if (!verified.ok) {
      deps.logger.warn({
        event: "security.access_denied",
        requestId,
        statusCode: 401,
        detail: "invalid_rpc_scoped_token",
      });

      return verified;
    }

    return ok({ walletId: verified.value.walletId });
  }

  const bearerResult = await authenticateBearerRequest({
    request,
    requestId,
    accessTokenService: deps.accessTokenService,
    revocationStore: deps.revocationStore,
    logger: deps.logger,
  });

  if (!bearerResult.ok) {
    return bearerResult;
  }

  return ok({ walletId: bearerResult.value.walletId });
}

export function buildRpcRoutes(deps: RpcRoutesDependencies) {
  const issueRpcUrlHandler = async (request: Request): Promise<Response> => {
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
        scopeKey: `rpc:token:${authResult.value.walletId}`,
        maxRequests: 30,
        windowSeconds: 60,
      },
      headerPolicy,
      logger: deps.logger,
    });

    if (blocked.present) {
      return blocked.value;
    }

    const issued = deps.rpcProxyService.issueGatewayUrl({
      walletId: authResult.value.walletId,
      walletPublicKey: authResult.value.publicKey,
    });

    return createSecuredJsonResponse({
      status: 200,
      body: {
        success: true,
        rpcUrl: issued.rpcUrl,
        token: issued.token,
        expiresIn: issued.expiresInSeconds,
        requestId: headerPolicy.requestId,
      },
      headerPolicy,
    });
  };

  return {
    "/api/v1/wallet/rpc-url": {
      GET: issueRpcUrlHandler,
    },

    "/api/v1/rpc/token": {
      POST: issueRpcUrlHandler,
    },

    "/api/v1/rpc": {
      POST: async (request: Request): Promise<Response> => {
        const headerPolicy = deps.buildHeaderPolicy(request);
        const authResult = await authenticateRpcRequest(request, headerPolicy.requestId, deps);

        if (!authResult.ok) {
          return createAppErrorResponse(authResult.error, headerPolicy);
        }

        const blocked = await enforceRateLimit({
          rateLimiter: deps.rateLimiter,
          policy: {
            scopeKey: `rpc:proxy:${authResult.value.walletId}`,
            maxRequests: 120,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const rawBodyResult = await readBoundedUtf8Body(request, RPC_MAX_BODY_BYTES);

        if (!rawBodyResult.ok) {
          return createAppErrorResponse(rawBodyResult.error, headerPolicy);
        }

        const forwarded = await deps.rpcProxyService.forwardJsonRpc(rawBodyResult.value);

        if (!forwarded.ok) {
          return createAppErrorResponse(forwarded.error, headerPolicy);
        }

        const headers = new Headers({
          "Content-Type": "application/json; charset=utf-8",
        });

        applySecurityHeaders(headers, headerPolicy);

        return new Response(forwarded.value.rawBody, {
          status: forwarded.value.statusCode,
          headers,
        });
      },
    },
  };
}
