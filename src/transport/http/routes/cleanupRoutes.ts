import { z } from "zod";

import type { TokenCleanupApplicationService } from "@/application/cleanup/cleanupUseCases.ts";
import type { AssistantTxProposal } from "@/domain/ai/schemas.ts";
import type {
  AccessTokenRevocationStore,
  AccessTokenService,
} from "@/domain/auth/ports.ts";
import type { IdempotencyStore, RateLimiter } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import type { SecurityHeaderPolicy } from "@/security/securityHeaders.ts";
import { ok } from "@/shared/result.ts";
import { createAppErrorResponse, createSecuredJsonResponse } from "@/transport/http/envelope.ts";
import {
  authenticateBearerRequest,
  enforceRateLimit,
  hashRequestPayload,
  parseJsonBody,
  runIdempotentMutation,
} from "@/transport/http/requestGuards.ts";

const MAX_CLEANUP_PREPARE_BYTES = 32 * 1024;

const scanModeQuerySchema = z.enum(["all", "empty", "burnable"]).default("all");

const prepareCleanupBodySchema = z.object({
  mode: z.enum(["close_empty", "burn_and_close"]),
  tokenAccounts: z.array(z.string().trim().min(32).max(44)).min(1).max(48),
  chunkSize: z.number().int().min(1).max(16).optional(),
});

export interface CleanupRoutesDependencies {
  readonly cleanupService: TokenCleanupApplicationService;
  readonly accessTokenService: AccessTokenService;
  readonly revocationStore: AccessTokenRevocationStore;
  readonly rateLimiter: RateLimiter;
  readonly idempotencyStore: IdempotencyStore;
  readonly logger: Logger;
  readonly buildHeaderPolicy: (request: Request) => SecurityHeaderPolicy;
}

export function buildCleanupRoutes(deps: CleanupRoutesDependencies) {
  return {
    "/api/v1/wallet/cleanup/accounts": {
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
            scopeKey: `cleanup:scan:${authResult.value.walletId}`,
            maxRequests: 20,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const url = new URL(request.url);
        const modeParsed = scanModeQuerySchema.safeParse(url.searchParams.get("mode") ?? "all");
        const mode = modeParsed.success ? modeParsed.data : "all";

        const scanResult = await deps.cleanupService.scanAccounts({
          walletId: authResult.value.walletId,
          publicKey: authResult.value.publicKey,
          mode,
        });

        if (!scanResult.ok) {
          return createAppErrorResponse(scanResult.error, headerPolicy);
        }

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            emptyAccountCount: scanResult.value.emptyAccountCount,
            burnableAccountCount: scanResult.value.burnableAccountCount,
            totalReclaimableSol: scanResult.value.totalReclaimableSol,
            accounts: scanResult.value.accounts,
            card: scanResult.value.card,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },

    "/api/v1/wallet/cleanup/prepare": {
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
            scopeKey: `cleanup:prepare:${authResult.value.walletId}`,
            maxRequests: 10,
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
          prepareCleanupBodySchema,
          MAX_CLEANUP_PREPARE_BYTES,
        );

        if (!bodyResult.ok) {
          return createAppErrorResponse(bodyResult.error, headerPolicy);
        }

        return await runIdempotentMutation({
          request,
          scopeKey: `cleanup:prepare:${authResult.value.walletId}`,
          payloadFingerprint: hashRequestPayload(JSON.stringify(bodyResult.value)),
          idempotencyStore: deps.idempotencyStore,
          headerPolicy,
          execute: async () => {
            const payload = bodyResult.value;

            const preparedResult = await deps.cleanupService.prepareCleanup({
              walletId: authResult.value.walletId,
              publicKey: authResult.value.publicKey,
              mode: payload.mode,
              tokenAccounts: payload.tokenAccounts,
              chunkSize: payload.chunkSize,
            });

            if (!preparedResult.ok) {
              return preparedResult;
            }

            const { prepared, card } = preparedResult.value;
            const proposals: AssistantTxProposal[] = [];

            for (const batch of prepared.batches) {
              const verb = prepared.mode === "burn_and_close" ? "Burn & Reclaim" : "Reclaim";

              proposals.push({
                id: `prop_${Bun.randomUUIDv7()}`,
                kind: "token_cleanup",
                transactionBase64: batch.transactionBase64,
                advisoryTitle:
                  prepared.batches.length > 1
                    ? `${verb} ${batch.estimatedReclaimSol} SOL (${batch.accountCount} accts · Batch ${batch.batchIndex + 1}/${batch.totalBatches})`
                    : `${verb} +${batch.estimatedReclaimSol} SOL (${batch.accountCount} ${batch.accountCount === 1 ? "account" : "accounts"})`,
                submitMode: "rpc",
              });
            }

            return ok({
              status: 200,
              body: {
                success: true,
                mode: prepared.mode,
                totalAccounts: prepared.totalAccounts,
                totalEstimatedReclaimLamports: prepared.totalEstimatedReclaimLamports,
                totalEstimatedReclaimSol: prepared.totalEstimatedReclaimSol,
                batches: prepared.batches,
                proposals,
                card,
                requestId: headerPolicy.requestId,
              },
            });
          },
        });
      },
    },
  };
}
