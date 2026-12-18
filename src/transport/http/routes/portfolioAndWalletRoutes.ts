import type { BunRequest } from "bun";
import { z } from "zod";

import type { AgentApplicationService } from "@/application/agents/agentUseCases.ts";
import type { PortfolioApplicationService } from "@/application/portfolio/portfolioUseCases.ts";
import type {
  AccessTokenRevocationStore,
  AccessTokenService,
} from "@/domain/auth/ports.ts";
import type { RateLimiter } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import type { SecurityHeaderPolicy } from "@/security/securityHeaders.ts";
import { AppError } from "@/shared/errors.ts";
import { createAppErrorResponse, createSecuredJsonResponse } from "@/transport/http/envelope.ts";
import { authenticateBearerRequest, enforceRateLimit } from "@/transport/http/requestGuards.ts";

const portfolioAgentIdSchema = z.string().trim().uuid();

export interface PortfolioAndWalletRoutesDependencies {
  readonly portfolioService: PortfolioApplicationService;
  readonly agentService?: AgentApplicationService | undefined;
  readonly accessTokenService: AccessTokenService;
  readonly revocationStore: AccessTokenRevocationStore;
  readonly rateLimiter: RateLimiter;
  readonly logger: Logger;
  readonly buildHeaderPolicy: (request: Request) => SecurityHeaderPolicy;
}

export function buildPortfolioAndWalletRoutes(deps: PortfolioAndWalletRoutesDependencies) {
  return {
    "/api/v1/portfolio": {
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
            scopeKey: `portfolio:get:${authResult.value.walletId}`,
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
        const bypassCache = url.searchParams.get("no_cache") === "true";
        const currency = url.searchParams.get("currency") ?? undefined;
        const requestedAgentId = url.searchParams.get("agentId")?.trim();

        let targetWalletId = authResult.value.walletId;
        let targetPublicKey = authResult.value.publicKey;

        if (requestedAgentId !== undefined && requestedAgentId.length > 0) {
          const idCheck = portfolioAgentIdSchema.safeParse(requestedAgentId);

          if (!idCheck.success) {
            return createAppErrorResponse(
              AppError.validation("Invalid agent identifier."),
              headerPolicy,
            );
          }

          if (deps.agentService === undefined) {
            return createAppErrorResponse(AppError.notFound("Agent not found."), headerPolicy);
          }

          const resolvedAddress = await deps.agentService.resolveOwnedAgentWalletAddress(
            idCheck.data,
            authResult.value.walletId,
          );

          if (!resolvedAddress.present) {
            return createAppErrorResponse(AppError.notFound("Agent not found."), headerPolicy);
          }

          targetWalletId = `agent:${idCheck.data}`;
          targetPublicKey = resolvedAddress.value;
        }

        const portfolioResult = await deps.portfolioService.getUnifiedPortfolio({
          walletId: targetWalletId,
          publicKey: targetPublicKey,
          bypassCache,
          currency,
        });

        if (!portfolioResult.ok) {
          return createAppErrorResponse(portfolioResult.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            data: portfolioResult.value,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/portfolio/balance-history": {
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
            scopeKey: `portfolio:history:${authResult.value.walletId}`,
            maxRequests: 60,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const currency = new URL(request.url).searchParams.get("currency") ?? undefined;

        const historyResult = await deps.portfolioService.getBalanceHistory({
          walletId: authResult.value.walletId,
          publicKey: authResult.value.publicKey,
          currency,
        });

        if (!historyResult.ok) {
          return createAppErrorResponse(historyResult.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            data: historyResult.value.points,
            solPrice: historyResult.value.solPrice,
            currency: historyResult.value.currency,
            currencySymbol: historyResult.value.currencySymbol,
            fxRate: historyResult.value.fxRate,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/nfts/collections/:id": {
      GET: async (request: BunRequest<"/api/v1/nfts/collections/:id">): Promise<Response> => {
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
            scopeKey: `nfts:collection:${authResult.value.walletId}`,
            maxRequests: 60,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const statsResult = await deps.portfolioService.getNftCollectionStats(request.params.id);

        if (!statsResult.ok) {
          return createAppErrorResponse(statsResult.error, headerPolicy);
        }

        const stats = statsResult.value;

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            data: {
              id: stats.coingeckoId,
              name: stats.name,
              symbol: stats.symbol,
              description: stats.description,
              image: stats.smallImageUrl,
              bannerImage: stats.bannerImageUrl,
              floorPriceUsd: stats.floorPriceUsd,
              floorPriceNative: stats.floorPriceNative,
              volume24hUsd: stats.volume24hUsd,
              marketCapUsd: stats.marketCapUsd,
              floorChange24hPct: stats.floorChange24hPct,
              links: {
                homepage: stats.homepageUrl.present ? stats.homepageUrl.value : null,
                twitter: stats.twitterUrl.present ? stats.twitterUrl.value : null,
                discord: stats.discordUrl.present ? stats.discordUrl.value : null,
              },
            },
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/wallet/transactions": {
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
            scopeKey: `wallet:transactions:${authResult.value.walletId}`,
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
            AppError.validation("Transaction limit must be between 1 and 50."),
            headerPolicy,
          );
        }

        const beforeCursor = url.searchParams.get("before") ?? undefined;

        const txResult = await deps.portfolioService.getTransactionHistory({
          publicKey: authResult.value.publicKey,
          limit: rawLimit,
          beforeCursor,
        });

        if (!txResult.ok) {
          return createAppErrorResponse(txResult.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            data: txResult.value.items,
            count: txResult.value.items.length,
            nextCursor: txResult.value.nextCursor.present ? txResult.value.nextCursor.value : null,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/wallet/resolve-domain": {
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
            scopeKey: `wallet:resolve_domain:${authResult.value.walletId}`,
            maxRequests: 60,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const domain = new URL(request.url).searchParams.get("domain") ?? "";
        const resolved = await deps.portfolioService.resolveSolanaDomain(domain);

        if (!resolved.ok) {
          return createAppErrorResponse(resolved.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            address: resolved.value,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/rates": {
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
            scopeKey: `rates:latest:${authResult.value.walletId}`,
            maxRequests: 60,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const usdRates = await deps.portfolioService.getUsdFiatRates();

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            rates: {
              USDC: usdRates,
            },
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },
  };
}
