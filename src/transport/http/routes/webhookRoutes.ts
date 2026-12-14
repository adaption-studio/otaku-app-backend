import { timingSafeEqual } from "node:crypto";
import { z } from "zod";

import type {
  InboundWebhookTransactionNotice,
  PortfolioApplicationService,
} from "@/application/portfolio/portfolioUseCases.ts";
import type { RateLimiter } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import type { SecurityHeaderPolicy } from "@/security/securityHeaders.ts";
import { AppError } from "@/shared/errors.ts";
import { createAppErrorResponse, createSecuredJsonResponse } from "@/transport/http/envelope.ts";
import {
  type ClientIpResolverServer,
  enforceRateLimit,
  readBoundedUtf8Body,
  resolveClientIp,
} from "@/transport/http/requestGuards.ts";

const WEBHOOK_MAX_BODY_BYTES = 256 * 1024;

const heliusEnhancedWebhookEventSchema = z.object({
  signature: z.string().min(32).max(128),
  feePayer: z.string().optional(),
  accountData: z
    .array(
      z.object({
        account: z.string(),
      }),
    )
    .optional(),
  nativeTransfers: z
    .array(
      z.object({
        fromUserAccount: z.string().nullable().optional(),
        toUserAccount: z.string().nullable().optional(),
      }),
    )
    .optional(),
  tokenTransfers: z
    .array(
      z.object({
        fromUserAccount: z.string().nullable().optional(),
        toUserAccount: z.string().nullable().optional(),
      }),
    )
    .optional(),
});

const heliusWebhookPayloadSchema = z.array(heliusEnhancedWebhookEventSchema).max(250);

export interface WebhookRoutesDependencies {
  readonly portfolioService: PortfolioApplicationService;
  readonly solanaWebhookSecret: string;
  readonly rateLimiter: RateLimiter;
  readonly logger: Logger;
  readonly trustProxyHeaders: boolean;
  readonly buildHeaderPolicy: (request: Request) => SecurityHeaderPolicy;
}

function sha256Digest(value: string): Uint8Array {
  const hasher = new Bun.CryptoHasher("sha256");

  hasher.update(value);

  return new Uint8Array(hasher.digest());
}

function verifyConstantTimeWebhookSecret(
  authorizationHeader: string | null,
  expectedSecret: string,
): boolean {
  if (authorizationHeader === null || authorizationHeader.trim().length === 0) {
    return false;
  }

  const expectedBearer = `Bearer ${expectedSecret}`;
  const candidate = authorizationHeader.trim();

  const candidateBearerDigest = sha256Digest(candidate);
  const expectedBearerDigest = sha256Digest(expectedBearer);
  const expectedRawDigest = sha256Digest(expectedSecret);

  const matchesBearer = timingSafeEqual(candidateBearerDigest, expectedBearerDigest);
  const matchesRaw = timingSafeEqual(candidateBearerDigest, expectedRawDigest);

  return matchesBearer || matchesRaw;
}

function extractTouchedAddresses(
  event: z.infer<typeof heliusEnhancedWebhookEventSchema>,
): readonly string[] {
  const touched = new Set<string>();

  if (event.feePayer !== undefined && event.feePayer.length >= 32) {
    touched.add(event.feePayer);
  }

  for (const acc of event.accountData ?? []) {
    if (acc.account.length >= 32) {
      touched.add(acc.account);
    }
  }

  for (const tr of event.nativeTransfers ?? []) {
    if (tr.fromUserAccount !== undefined && tr.fromUserAccount !== null) {
      touched.add(tr.fromUserAccount);
    }

    if (tr.toUserAccount !== undefined && tr.toUserAccount !== null) {
      touched.add(tr.toUserAccount);
    }
  }

  for (const tr of event.tokenTransfers ?? []) {
    if (tr.fromUserAccount !== undefined && tr.fromUserAccount !== null) {
      touched.add(tr.fromUserAccount);
    }

    if (tr.toUserAccount !== undefined && tr.toUserAccount !== null) {
      touched.add(tr.toUserAccount);
    }
  }

  return [...touched];
}

export function buildWebhookRoutes(deps: WebhookRoutesDependencies) {
  return {
    "/api/v1/webhooks/solana": {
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
            scopeKey: `webhook:solana:ip:${clientIp}`,
            maxRequests: 120,
            windowSeconds: 60,
          },
          headerPolicy,
          logger: deps.logger,
        });

        if (blocked.present) {
          return blocked.value;
        }

        const authHeader = request.headers.get("authorization");

        if (!verifyConstantTimeWebhookSecret(authHeader, deps.solanaWebhookSecret)) {
          deps.logger.warn({
            event: "security.webhook_signature_failed",
            requestId: headerPolicy.requestId,
            statusCode: 401,
            detail: "solana_helius_webhook_unauthorized",
          });

          return createAppErrorResponse(
            AppError.unauthorized("Invalid Solana webhook authorization."),
            headerPolicy,
          );
        }

        const rawBodyResult = await readBoundedUtf8Body(request, WEBHOOK_MAX_BODY_BYTES);

        if (!rawBodyResult.ok) {
          return createAppErrorResponse(rawBodyResult.error, headerPolicy);
        }

        let notices: InboundWebhookTransactionNotice[];

        try {
          const parsed = heliusWebhookPayloadSchema.safeParse(JSON.parse(rawBodyResult.value));

          if (!parsed.success) {
            return createAppErrorResponse(
              AppError.validation("Invalid Solana webhook payload structure."),
              headerPolicy,
            );
          }

          notices = [];

          for (const event of parsed.data) {
            notices.push({
              signature: event.signature,
              touchedAddresses: extractTouchedAddresses(event),
            });
          }
        } catch {
          return createAppErrorResponse(
            AppError.validation("Malformed JSON in Solana webhook payload."),
            headerPolicy,
          );
        }

        const summary = await deps.portfolioService.handleInboundSolanaWebhook(notices);

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            processedTransactions: summary.processedTransactions,
            invalidatedWallets: summary.invalidatedWallets,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },
  };
}
