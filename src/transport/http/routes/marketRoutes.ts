import type { BunRequest } from "bun";

import type { MarketDiscoveryApplicationService } from "@/application/market/marketUseCases.ts";
import type {
  AccessTokenRevocationStore,
  AccessTokenService,
} from "@/domain/auth/ports.ts";
import type { MarketDiscoverTab, TokenDetailsTimeframe } from "@/domain/market/ports.ts";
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

const ALLOWED_TIMEFRAMES = new Set<TokenDetailsTimeframe>([
  "1H",
  "6H",
  "12H",
  "24H",
  "7D",
  "30D",
  "ALL",
]);

function parseTimeframeParam(raw: string | null): TokenDetailsTimeframe | undefined {
  if (raw === null || raw.trim().length === 0) {
    return "24H";
  }

  const upper = raw.trim().toUpperCase();

  for (const tf of ALLOWED_TIMEFRAMES) {
    if (tf === upper) {
      return tf;
    }
  }

  return undefined;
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
    "/api/v1/market/search": {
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
            scopeKey: `market:search:${authResult.value.walletId}`,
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
        const query = url.searchParams.get("q") ?? url.searchParams.get("query") ?? "";
        const rawLimit = Number(url.searchParams.get("limit") ?? "25");

        if (!Number.isFinite(rawLimit) || rawLimit < 1 || rawLimit > 50) {
          return createAppErrorResponse(
            AppError.validation("Market search limit must be between 1 and 50."),
            headerPolicy,
          );
        }

        const currency = url.searchParams.get("currency") ?? undefined;

        const result = await deps.marketService.searchTokens({
          query,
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
      },
    },
    "/api/v1/market/tokens/:mint": {
      GET: async (request: BunRequest<"/api/v1/market/tokens/:mint">): Promise<Response> => {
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
            scopeKey: `market:token_detail:${authResult.value.walletId}`,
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
        const timeframe = parseTimeframeParam(url.searchParams.get("timeframe"));

        if (timeframe === undefined) {
          return createAppErrorResponse(
            AppError.validation("Timeframe must be one of 1H, 6H, 12H, 24H, 7D, 30D, or ALL."),
            headerPolicy,
          );
        }

        const result = await deps.marketService.getTokenDetails({
          mint: request.params.mint,
          timeframe,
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
  };
}
