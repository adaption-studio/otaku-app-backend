import { z } from "zod";

import { buildStudioFeesCard } from "@/application/ai/positionCardMappers.ts";
import type { StudioApplicationService } from "@/application/studio/studioUseCases.ts";
import type {
  AssistantTxProposal,
  TokenLaunchCardContract,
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

const studioFeesQuerySchema = z
  .object({
    mint: z.string().trim().min(32).max(44).optional(),
    poolAddress: z.string().trim().min(32).max(44).optional(),
    quoteSymbol: z.enum(["USDC", "SOL"]).optional(),
  })
  .refine((val) => val.mint !== undefined || val.poolAddress !== undefined, {
    message: "Either mint or poolAddress query parameter is required.",
  });

const claimStudioFeesBodySchema = z
  .object({
    mint: z.string().trim().min(32).max(44).optional(),
    poolAddress: z.string().trim().min(32).max(44).optional(),
    maxQuoteAmount: z.number().int().positive().max(1_000_000_000_000_000).optional(),
    quoteSymbol: z.enum(["USDC", "SOL"]).optional(),
  })
  .refine((val) => val.mint !== undefined || val.poolAddress !== undefined, {
    message: "Either mint or poolAddress is required.",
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

    "/api/v1/studio/fees": {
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
            scopeKey: `studio:fees:${authResult.value.walletId}`,
            maxRequests: 30,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const url = new URL(request.url);
        const rawQuote = url.searchParams.get("quoteSymbol")?.trim().toUpperCase();

        const queryCheck = studioFeesQuerySchema.safeParse({
          mint: url.searchParams.get("mint")?.trim() || undefined,
          poolAddress: url.searchParams.get("poolAddress")?.trim() || undefined,
          quoteSymbol: rawQuote === "SOL" || rawQuote === "USDC" ? rawQuote : undefined,
        });

        if (!queryCheck.success) {
          return createSecuredJsonResponse({
            status: 400,
            body: {
              success: false,
              error: queryCheck.error.issues[0]?.message ?? "Invalid creator fee query parameters.",
              code: "VALIDATION_ERROR",
              requestId: headerPolicy.requestId,
            },
            headerPolicy,
          });
        }

        const feeResult = await deps.studioService.getCreatorFees({
          mint: queryCheck.data.mint,
          poolAddress: queryCheck.data.poolAddress,
          quoteSymbol: queryCheck.data.quoteSymbol,
        });

        if (!feeResult.ok) {
          return createAppErrorResponse(feeResult.error, headerPolicy);
        }

        const card = buildStudioFeesCard(feeResult.value, "view");

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            data: feeResult.value,
            card,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/studio/fees/claim": {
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
            scopeKey: `studio:fees:claim:${authResult.value.walletId}`,
            maxRequests: 10,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const bodyResult = await parseJsonBody(request, claimStudioFeesBodySchema);

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        return await runIdempotentMutation({
          request,
          scopeKey: `studio:fees:claim:${authResult.value.walletId}`,
          payloadFingerprint: hashRequestPayload(JSON.stringify(bodyResult.value)),
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const payload = bodyResult.value;

            const prepared = await deps.studioService.prepareClaimCreatorFees({
              ownerPublicKey: authResult.value.publicKey,
              mint: payload.mint,
              poolAddress: payload.poolAddress,
              maxQuoteAmount: payload.maxQuoteAmount,
              quoteSymbol: payload.quoteSymbol,
            });

            if (!prepared.ok) {
              return prepared;
            }

            const summary = prepared.value.summary;
            const card = buildStudioFeesCard(summary, "ready");

            const proposal: AssistantTxProposal = {
              id: `prop_${Bun.randomUUIDv7()}`,
              kind: "studio_claim_fee",
              transactionBase64: prepared.value.transactionBase64,
              advisoryTitle: `Claim ${summary.unclaimedUi.toFixed(summary.quoteDecimals === 9 ? 4 : 2)} ${summary.quoteSymbol} Studio Creator Fees`,
              submitMode: "rpc",
            };

            return ok({
              status: 200,
              body: {
                success: true,
                proposal,
                card,
                data: summary,
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },
  };
}
