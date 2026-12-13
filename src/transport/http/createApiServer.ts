import type { AuthApplicationService } from "@/application/auth/authUseCases.ts";
import type { CheckReadinessUseCase } from "@/application/health/checkReadiness.ts";
import type { ReferralApplicationService } from "@/application/referral/referralUseCases.ts";
import type { AppConfig } from "@/config/environment.ts";
import type {
  AccessTokenRevocationStore,
  AccessTokenService,
} from "@/domain/auth/ports.ts";
import type { IdempotencyStore, RateLimiter } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import type { SecurityHeaderPolicy } from "@/security/securityHeaders.ts";
import { AppError } from "@/shared/errors.ts";
import {
  createAppErrorResponse,
  createEmptyCorsResponse,
  createSecuredJsonResponse,
} from "@/transport/http/envelope.ts";
import { buildAuthRoutes } from "@/transport/http/routes/authRoutes.ts";
import { buildReferralRoutes } from "@/transport/http/routes/referralRoutes.ts";

export interface Phase1HttpServices {
  readonly authService: AuthApplicationService;
  readonly referralService: ReferralApplicationService;
  readonly accessTokenService: AccessTokenService;
  readonly revocationStore: AccessTokenRevocationStore;
  readonly rateLimiter: RateLimiter;
  readonly idempotencyStore: IdempotencyStore;
}

export interface ApiServerDependencies {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly checkReadiness: CheckReadinessUseCase;
  readonly phase1?: Phase1HttpServices | undefined;
}

const REQUEST_ID_HEADER = "x-request-id";

const SAFE_REQUEST_ID_PATTERN = /^[\w-]{8,64}$/u;

function resolveRequestId(request: Request): string {
  const incoming = request.headers.get(REQUEST_ID_HEADER);

  if (incoming !== null && SAFE_REQUEST_ID_PATTERN.test(incoming)) {
    return incoming;
  }

  return Bun.randomUUIDv7();
}

function createHeaderPolicyBuilder(config: AppConfig): (request: Request) => SecurityHeaderPolicy {
  return (request: Request): SecurityHeaderPolicy => ({
    requestId: resolveRequestId(request),
    allowedOrigins: config.corsAllowedOrigins,
    requestOrigin: request.headers.get("origin"),
    enableHsts: config.appEnv === "production",
  });
}

export function createApiServer(dependencies: ApiServerDependencies): Bun.Server<undefined> {
  const { config, logger, checkReadiness, phase1 } = dependencies;
  const buildHeaderPolicy = createHeaderPolicyBuilder(config);

  const healthRoutes = {
    "/health/live": {
      GET: (request: Request) => {
        const headerPolicy = buildHeaderPolicy(request);

        return createSecuredJsonResponse({
          status: 200,
          body: {
            success: true,
            status: "alive",
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },
    "/health/ready": {
      GET: async (request: Request) => {
        const headerPolicy = buildHeaderPolicy(request);
        const report = await checkReadiness.execute();

        return createSecuredJsonResponse({
          status: report.ready ? 200 : 503,
          body: {
            success: report.ready,
            ready: report.ready,
            dependencies: report.dependencies,
            requestId: headerPolicy.requestId,
          },
          headerPolicy,
        });
      },
    },
  };

  const domainRoutes = phase1 === undefined
    ? healthRoutes
    : {
        ...healthRoutes,
        ...buildAuthRoutes({
          authService: phase1.authService,
          accessTokenService: phase1.accessTokenService,
          revocationStore: phase1.revocationStore,
          rateLimiter: phase1.rateLimiter,
          idempotencyStore: phase1.idempotencyStore,
          logger,
          trustProxyHeaders: config.trustProxyHeaders,
          buildHeaderPolicy,
        }),
        ...buildReferralRoutes({
          referralService: phase1.referralService,
          accessTokenService: phase1.accessTokenService,
          revocationStore: phase1.revocationStore,
          rateLimiter: phase1.rateLimiter,
          idempotencyStore: phase1.idempotencyStore,
          logger,
          trustProxyHeaders: config.trustProxyHeaders,
          buildHeaderPolicy,
        }),
      };

  return Bun.serve({
    hostname: config.host,
    port: config.port,
    idleTimeout: 30,
    maxRequestBodySize: config.maxRequestBodyBytes,
    routes: domainRoutes,
    fetch(request: Request): Response {
      const headerPolicy = buildHeaderPolicy(request);

      if (request.method === "OPTIONS") {
        return createEmptyCorsResponse(headerPolicy);
      }

      return createAppErrorResponse(
        AppError.notFound("Endpoint not found."),
        headerPolicy,
      );
    },
    error(fault): Response {
      const requestId = Bun.randomUUIDv7();

      const appError = fault instanceof AppError
        ? fault
        : AppError.internal(fault instanceof Error ? fault.message : "Unhandled server fault");

      logger.error({
        event: "http.unhandled_fault",
        requestId,
        statusCode: appError.httpStatus,
        detail: appError.message,
      });

      return createAppErrorResponse(appError, {
        requestId,
        allowedOrigins: config.corsAllowedOrigins,
        requestOrigin: null,
        enableHsts: config.appEnv === "production",
      });
    },
  });
}
