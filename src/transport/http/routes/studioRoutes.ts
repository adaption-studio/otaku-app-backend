import { z } from "zod";

import type { StudioApplicationService } from "@/application/studio/studioUseCases.ts";
import type { AssistantTxProposal, TokenLaunchCardContract } from "@/domain/ai/schemas.ts";
import type {
  AccessTokenRevocationStore,
  AccessTokenService,
} from "@/domain/auth/ports.ts";
import type { IdempotencyStore, RateLimiter } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import type { SecurityHeaderPolicy } from "@/security/securityHeaders.ts";
import { ok } from "@/shared/result.ts";
import { createAppErrorResponse } from "@/transport/http/envelope.ts";
import {
  authenticateBearerRequest,
  enforceRateLimit,
  hashRequestPayload,
  parseJsonBody,
  runIdempotentMutation,
} from "@/transport/http/requestGuards.ts";

const SOL_MINT = "So11111111111111111111111111111111111111112";

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const prepareStudioTokenBodySchema = z.object({
  name: z.string().trim().min(1).max(48),
  ticker: z.string().trim().min(1).max(12),
  description: z.string().trim().min(1).max(280),
  preset: z.enum(["meme", "indie", "custom"]).default("meme"),
  quoteToken: z.enum(["USDC", "SOL"]).default("USDC"),
  initialMarketCapUsd: z.number().min(1_000).max(1_000_000).optional(),
  migrationMarketCapUsd: z.number().min(5_000).max(10_000_000).optional(),
  antiSniping: z.boolean().optional(),
  feeBps: z.union([z.literal(100), z.literal(200)]).optional(),
  isLpLocked: z.boolean().optional(),
  websiteUrl: z.string().trim().url().max(256).optional(),
  twitterUrl: z.string().trim().url().max(256).optional(),
  telegramUrl: z.string().trim().url().max(256).optional(),
  imageBytesBase64: z.string().trim().max(2_000_000).optional(),
  imageContentType: z
    .enum(["image/jpeg", "image/png", "image/gif", "image/webp"])
    .optional(),
});

const submitStudioTokenBodySchema = z.object({
  signedTransaction: z.string().trim().min(32).max(24_000),
  content: z.string().trim().max(500).optional(),
});

export interface StudioRoutesDependencies {
  readonly studioService: StudioApplicationService;
  readonly accessTokenService: AccessTokenService;
  readonly revocationStore: AccessTokenRevocationStore;
  readonly rateLimiter: RateLimiter;
  readonly idempotencyStore: IdempotencyStore;
  readonly logger: Logger;
  readonly buildHeaderPolicy: (request: Request) => SecurityHeaderPolicy;
}

export function buildStudioRoutes(deps: StudioRoutesDependencies) {
  return {
    "/api/v1/studio/tokens/prepare": {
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
            scopeKey: `studio:prepare:${authResult.value.walletId}`,
            maxRequests: 10,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, prepareStudioTokenBodySchema, 2 * 1024 * 1024);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        return await runIdempotentMutation({
          request,
          scopeKey: `studio:prepare:${authResult.value.walletId}`,
          payloadFingerprint: hashRequestPayload(JSON.stringify(bodyResult.value)),
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const payload = bodyResult.value;

            const prepared = await deps.studioService.prepareTokenLaunch({
              creatorPublicKey: authResult.value.publicKey,
              tokenName: payload.name,
              tokenSymbol: payload.ticker,
              description: payload.description,
              preset: payload.preset,
              quoteMint: payload.quoteToken === "SOL" ? SOL_MINT : USDC_MINT,
              initialMarketCap: payload.initialMarketCapUsd,
              migrationMarketCap: payload.migrationMarketCapUsd,
              antiSniping: payload.antiSniping,
              feeBps: payload.feeBps,
              isLpLocked: payload.isLpLocked,
              websiteUrl: payload.websiteUrl,
              twitterUrl: payload.twitterUrl,
              telegramUrl: payload.telegramUrl,
              imageBytesBase64: payload.imageBytesBase64,
              imageContentType: payload.imageContentType,
            });

            if (!prepared.ok) {
              return prepared;
            }

            const result = prepared.value;

            const proposal: AssistantTxProposal = {
              id: `prop_${Bun.randomUUIDv7()}`,
              kind: "token_launch",
              transactionBase64: result.transactionBase64,
              advisoryTitle: `Launch ${payload.name.trim()} ($${payload.ticker.trim().replace(/^\$+/u, "").toUpperCase()}) on Jupiter Studio`,
              submitMode: "jupiter_studio",
              studioMeta: {
                mint: result.mint,
                content: payload.description,
              },
            };

            const card: TokenLaunchCardContract = {
              type: "token_launch",
              name: payload.name.trim(),
              ticker: payload.ticker.trim().replace(/^\$+/u, "").toUpperCase(),
              description: payload.description,
              platform: "jupiter_studio",
              preset: result.preset,
              mintAddress: result.mint,
              initialMarketCapUsd: result.initialMarketCap,
              migrationMarketCapUsd: result.migrationMarketCap,
              antiSniping: result.antiSniping,
              feeBps: result.feeBps,
              isLpLocked: result.isLpLocked,
              studioUrl: result.studioUrl,
              imageUrl: result.imageUrl,
              initialBuySol: null,
              websiteUrl: payload.websiteUrl ?? null,
              twitterUrl: payload.twitterUrl ?? null,
              telegramUrl: payload.telegramUrl ?? null,
              status: "ready",
            };

            return ok({
              status: 200,
              body: {
                success: true,
                proposal,
                card,
                mint: result.mint,
                studioUrl: result.studioUrl,
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },

    "/api/v1/studio/tokens/submit": {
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
            scopeKey: `studio:submit:${authResult.value.walletId}`,
            maxRequests: 10,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, submitStudioTokenBodySchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        return await runIdempotentMutation({
          request,
          scopeKey: `studio:submit:${authResult.value.walletId}`,
          payloadFingerprint: hashRequestPayload(JSON.stringify(bodyResult.value)),
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const submitted = await deps.studioService.submitSignedTokenLaunch({
              ownerPublicKey: authResult.value.publicKey,
              signedTransactionBase64: bodyResult.value.signedTransaction,
              content: bodyResult.value.content,
            });

            if (!submitted.ok) {
              return submitted;
            }

            return ok({
              status: 200,
              body: {
                success: true,
                mint: submitted.value.mint,
                configKey: submitted.value.configKey,
                studioUrl: submitted.value.studioUrl,
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },
  };
}
