export interface SecurityHeaderPolicy {
  readonly requestId: string;
  readonly allowedOrigins: ReadonlySet<string>;
  readonly requestOrigin: string | null;
  readonly enableHsts: boolean;
}

export function applySecurityHeaders(headers: Headers, policy: SecurityHeaderPolicy): void {
  headers.set("X-Request-Id", policy.requestId);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  headers.set("Permissions-Policy", "camera=(), geolocation=(), microphone=()");
  headers.set("Cross-Origin-Resource-Policy", "same-origin");

  if (!headers.has("Cache-Control")) {
    headers.set("Cache-Control", "no-store");
  }

  if (policy.enableHsts) {
    headers.set("Strict-Transport-Security", "max-age=63072000; includeSubDomains; preload");
  }

  if (policy.requestOrigin !== null && policy.allowedOrigins.has(policy.requestOrigin)) {
    headers.set("Access-Control-Allow-Origin", policy.requestOrigin);
    headers.set("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type, Idempotency-Key, X-Request-Id");
    headers.set("Access-Control-Max-Age", "600");
    headers.set("Vary", "Origin");
  }
}
