import { applySecurityHeaders, type SecurityHeaderPolicy } from "@/security/securityHeaders.ts";
import { AppError, type ErrorCode } from "@/shared/errors.ts";

export interface ApiErrorBody {
  readonly success: false;
  readonly error: string;
  readonly code: ErrorCode;
  readonly requestId: string;
}

export interface JsonResponseOptions<TPayload> {
  readonly status: number;
  readonly body: TPayload;
  readonly headerPolicy: SecurityHeaderPolicy;
}

export function createSecuredJsonResponse<TPayload>(options: JsonResponseOptions<TPayload>): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
  });

  applySecurityHeaders(headers, options.headerPolicy);

  return new Response(JSON.stringify(options.body), {
    status: options.status,
    headers,
  });
}

export function createEmptyCorsResponse(headerPolicy: SecurityHeaderPolicy): Response {
  const headers = new Headers();

  applySecurityHeaders(headers, headerPolicy);

  return new Response(null, {
    status: 204,
    headers,
  });
}

export function createAppErrorResponse(error: AppError, headerPolicy: SecurityHeaderPolicy): Response {
  const payload: ApiErrorBody = {
    success: false,
    error: error.publicMessage,
    code: error.code,
    requestId: headerPolicy.requestId,
  };

  return createSecuredJsonResponse({
    status: error.httpStatus,
    body: payload,
    headerPolicy,
  });
}
