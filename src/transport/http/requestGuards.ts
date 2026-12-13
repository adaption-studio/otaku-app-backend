import type { z } from "zod";

import type {
  AccessTokenClaims,
  AccessTokenRevocationStore,
  AccessTokenService,
} from "@/domain/auth/ports.ts";
import type {
  IdempotencyStore,
  RateLimiter,
  RateLimitPolicy,
} from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { applySecurityHeaders, type SecurityHeaderPolicy } from "@/security/securityHeaders.ts";
import { AppError } from "@/shared/errors.ts";
import { err, none, ok, some, type Option, type Result } from "@/shared/result.ts";
import { createAppErrorResponse, createSecuredJsonResponse } from "@/transport/http/envelope.ts";

const DEFAULT_JSON_BODY_LIMIT_BYTES = 64 * 1024;

const IDEMPOTENCY_TTL_SECONDS = 86_400;

const SAFE_IDEMPOTENCY_KEY_PATTERN = /^[\w.:-]{8,128}$/u;

const SAFE_IP_ADDRESS_PATTERN = /^[\da-fA-F.:]{3,45}$/u;

export interface ClientIpResolverServer {
  requestIP(request: Request): { readonly address: string } | null;
}

export interface ClientIpResolutionContext {
  readonly request: Request;
  readonly server: ClientIpResolverServer;
  readonly trustProxyHeaders: boolean;
}

export function resolveClientIp(context: ClientIpResolutionContext): string {
  if (context.trustProxyHeaders) {
    const cfIp = context.request.headers.get("cf-connecting-ip")?.trim();

    if (cfIp !== undefined && SAFE_IP_ADDRESS_PATTERN.test(cfIp)) {
      return cfIp;
    }

    const forwarded = context.request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();

    if (forwarded !== undefined && SAFE_IP_ADDRESS_PATTERN.test(forwarded)) {
      return forwarded;
    }
  }

  const socketAddress = context.server.requestIP(context.request);

  return socketAddress === null ? "local" : socketAddress.address;
}

export async function readBoundedUtf8Body(
  request: Request,
  maxBytes: number,
): Promise<Result<string, AppError>> {
  const contentLengthHeader = request.headers.get("content-length");

  if (contentLengthHeader !== null) {
    const declaredLength = Number(contentLengthHeader);

    if (!Number.isFinite(declaredLength) || declaredLength < 0) {
      return err(AppError.validation("Malformed Content-Length header."));
    }

    if (declaredLength > maxBytes) {
      return err(AppError.payloadTooLarge());
    }
  }

  if (request.body === null) {
    return err(AppError.validation("Request body must not be empty."));
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    for (;;) {
      const step = await reader.read();

      if (step.done) {
        break;
      }

      const value = step.value;

      totalBytes += value.byteLength;

      if (totalBytes > maxBytes) {
        await reader.cancel();

        return err(AppError.payloadTooLarge());
      }

      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (totalBytes === 0) {
    return err(AppError.validation("Request body must not be empty."));
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;

  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return ok(new TextDecoder("utf-8").decode(combined));
}

export async function parseJsonBody<TSchema extends z.ZodType>(
  request: Request,
  schema: TSchema,
  maxBytes = DEFAULT_JSON_BODY_LIMIT_BYTES,
): Promise<Result<z.infer<TSchema>, AppError>> {
  const rawBodyResult = await readBoundedUtf8Body(request, maxBytes);

  if (!rawBodyResult.ok) {
    return rawBodyResult;
  }

  const rawText = rawBodyResult.value;

  if (rawText.trim().length === 0) {
    return err(AppError.validation("Request body must not be empty."));
  }

  try {
    const parsed = schema.safeParse(JSON.parse(rawText));

    if (!parsed.success) {
      const details = parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
        .join("; ");

      return err(AppError.validation("Validation Error", details));
    }

    return ok(parsed.data);
  } catch {
    return err(AppError.validation("Malformed JSON request body."));
  }
}

export interface BearerAuthenticationContext {
  readonly request: Request;
  readonly requestId: string;
  readonly accessTokenService: AccessTokenService;
  readonly revocationStore: AccessTokenRevocationStore;
  readonly logger: Logger;
}

export async function authenticateBearerRequest(
  context: BearerAuthenticationContext,
): Promise<Result<AccessTokenClaims, AppError>> {
  const header = context.request.headers.get("authorization");

  if (header === null) {
    context.logger.warn({
      event: "security.access_denied",
      requestId: context.requestId,
      statusCode: 401,
      detail: "missing_authorization_header",
    });

    return err(AppError.unauthorized("Missing Authorization header."));
  }

  const match = /^Bearer\s+(\S+)$/iu.exec(header.trim());
  const rawToken = match?.[1];

  if (rawToken === undefined || rawToken.length === 0) {
    context.logger.warn({
      event: "security.access_denied",
      requestId: context.requestId,
      statusCode: 401,
      detail: "malformed_authorization_header",
    });

    return err(AppError.unauthorized("Malformed Bearer authorization header."));
  }

  const claimsResult = context.accessTokenService.verifyAccessToken(rawToken);

  if (!claimsResult.ok) {
    context.logger.warn({
      event: "security.access_denied",
      requestId: context.requestId,
      statusCode: 401,
      detail: "invalid_or_expired_jwt",
    });

    return claimsResult;
  }

  const isRevoked = await context.revocationStore.isTokenRevoked(claimsResult.value.tokenId);

  if (isRevoked) {
    context.logger.warn({
      event: "security.access_denied",
      requestId: context.requestId,
      statusCode: 401,
      detail: `revoked_jti:${claimsResult.value.tokenId}`,
    });

    return err(AppError.unauthorized("Access token has been revoked."));
  }

  return claimsResult;
}

export interface RateLimitEnforcementContext {
  readonly rateLimiter: RateLimiter;
  readonly policy: RateLimitPolicy;
  readonly headerPolicy: SecurityHeaderPolicy;
  readonly logger: Logger;
}

export async function enforceRateLimit(
  context: RateLimitEnforcementContext,
): Promise<Option<Response>> {
  const decision = await context.rateLimiter.consume(context.policy);

  if (decision.allowed) {
    return none();
  }

  context.logger.warn({
    event: "security.rate_limited",
    requestId: context.headerPolicy.requestId,
    statusCode: 429,
    detail: context.policy.scopeKey,
  });

  const response = createAppErrorResponse(AppError.rateLimited(), context.headerPolicy);

  response.headers.set("Retry-After", String(decision.retryAfterSeconds));

  return some(response);
}

export function hashRequestPayload(canonicalJson: string): string {
  const hasher = new Bun.CryptoHasher("sha256");

  hasher.update(canonicalJson);

  return hasher.digest("hex");
}

export interface IdempotentMutationExecution<TPayload> {
  readonly request: Request;
  readonly scopeKey: string;
  readonly payloadFingerprint: string;
  readonly idempotencyStore: IdempotencyStore;
  readonly headerPolicy: SecurityHeaderPolicy;
  readonly execute: () => Promise<Result<{ readonly status: number; readonly body: TPayload }, AppError>>;
}

export async function runIdempotentMutation<TPayload>(
  options: IdempotentMutationExecution<TPayload>,
): Promise<Response> {
  const rawKey = options.request.headers.get("idempotency-key")?.trim();

  if (rawKey === undefined || rawKey.length === 0) {
    const directResult = await options.execute();

    if (!directResult.ok) {
      return createAppErrorResponse(directResult.error, options.headerPolicy);
    }

    return createSecuredJsonResponse({
      status: directResult.value.status,
      body: directResult.value.body,
      headerPolicy: options.headerPolicy,
    });
  }

  if (!SAFE_IDEMPOTENCY_KEY_PATTERN.test(rawKey)) {
    return createAppErrorResponse(
      AppError.validation("Invalid Idempotency-Key header format."),
      options.headerPolicy,
    );
  }

  const claimOutcome = await options.idempotencyStore.claim({
    scopeKey: options.scopeKey,
    idempotencyKey: rawKey,
    payloadHash: options.payloadFingerprint,
  });

  if (claimOutcome.status === "payload_mismatch") {
    return createAppErrorResponse(
      AppError.conflict("Idempotency-Key cannot be reused with a different request payload."),
      options.headerPolicy,
    );
  }

  if (claimOutcome.status === "in_progress") {
    return createAppErrorResponse(
      AppError.conflict("An identical request with this Idempotency-Key is currently in flight."),
      options.headerPolicy,
    );
  }

  if (claimOutcome.status === "completed") {
    const headers = new Headers({
      "Content-Type": "application/json; charset=utf-8",
      "X-Idempotent-Replay": "true",
    });

    applySecurityHeaders(headers, options.headerPolicy);

    return new Response(claimOutcome.response.jsonBody, {
      status: claimOutcome.response.statusCode,
      headers,
    });
  }

  try {
    const result = await options.execute();

    if (!result.ok) {
      await options.idempotencyStore.release(options.scopeKey, rawKey);

      return createAppErrorResponse(result.error, options.headerPolicy);
    }

    const serializedBody = JSON.stringify(result.value.body);

    await options.idempotencyStore.complete({
      scopeKey: options.scopeKey,
      idempotencyKey: rawKey,
      payloadHash: options.payloadFingerprint,
      response: {
        statusCode: result.value.status,
        jsonBody: serializedBody,
      },
      ttlSeconds: IDEMPOTENCY_TTL_SECONDS,
    });

    return createSecuredJsonResponse({
      status: result.value.status,
      body: result.value.body,
      headerPolicy: options.headerPolicy,
    });
  } catch (error) {
    await options.idempotencyStore.release(options.scopeKey, rawKey);
    throw error;
  }
}
