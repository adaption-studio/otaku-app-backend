import type { MarketDiscoveryApplicationService } from "@/application/market/marketUseCases.ts";
import type {
  AccessTokenRevocationStore,
  AccessTokenService,
} from "@/domain/auth/ports.ts";
import type { MarketDiscoverTab } from "@/domain/market/ports.ts";
import type { RateLimiter } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import type { SecurityHeaderPolicy } from "@/security/securityHeaders.ts";
import { AppError } from "@/shared/errors.ts";
import { createAppErrorResponse, createSecuredJsonResponse } from "@/transport/http/envelope.ts";
import { authenticateBearerRequest, enforceRateLimit } from "@/transport/http/requestGuards.ts";

export interface MarketRoutesDependencies {
  readonly marketService: MarketDiscoveryApplicationService;
  readonly accessTokenService: AccessTokenService;
  readonly revocationStore: AccessTokenRevocationStore;
  readonly rateLimiter: RateLimiter;
  readonly logger: Logger;
  readonly buildHeaderPolicy: (request: Request) => SecurityHeaderPolicy;
}

function createTabHandler(tab: MarketDiscoverTab, deps: MarketRoutesDependencies) {
  return async (request: Request): Promise<Response> => {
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
        scopeKey: `market:discover:${authResult.value.walletId}`,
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

    if (!Number.isFinite(rawLimit) || rawLimit < 1 || rawLimit > 100) {
      return createAppErrorResponse(
        AppError.validation("Market list limit must be between 1 and 100."),
        headerPolicy,
      );
    }

    const currency = url.searchParams.get("currency") ?? undefined;

    const result = await deps.marketService.listTokens({
      tab,
      limit: rawLimit,
      walletId: authResult.value.walletId,
      currency,
    });

    if (!result.ok) {
      return createAppErrorResponse(result.error, headerPolicy);
    }

    return createSecuredJsonResponse({
      status: 200,
      body: {
        success: true,
        data: result.value.items,
        currency: result.value.currency,
        currencySymbol: result.value.currencySymbol,
        fxRate: result.value.fxRate,
        requestId: headerPolicy.requestId,
      },
      headerPolicy,
    });
  };
}

export function buildMarketRoutes(deps: MarketRoutesDependencies) {
  return {
    "/api/v1/market/trending": {
      GET: createTabHandler("trending", deps),
    },
    "/api/v1/market/gainers": {
      GET: createTabHandler("gainers", deps),
    },
    "/api/v1/market/volume": {
      GET: createTabHandler("volume", deps),
    },
    "/api/v1/market/stocks": {
      GET: createTabHandler("stocks", deps),
    },
    "/api/v1/market/market-cap": {
      GET: createTabHandler("market_cap", deps),
    },
    "/api/v1/new-tokens": {
      GET: createTabHandler("new", deps),
    },
  };
}
