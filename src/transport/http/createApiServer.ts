import type { CheckReadinessUseCase } from "@/application/health/checkReadiness.ts";
import type { AppConfig } from "@/config/environment.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import type { SecurityHeaderPolicy } from "@/security/securityHeaders.ts";
import { AppError } from "@/shared/errors.ts";
import {
  createAppErrorResponse,
  createEmptyCorsResponse,
  createSecuredJsonResponse,
} from "@/transport/http/envelope.ts";

export interface ApiServerDependencies {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly checkReadiness: CheckReadinessUseCase;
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

function buildHeaderPolicy(request: Request, config: AppConfig): SecurityHeaderPolicy {
  return {
    requestId: resolveRequestId(request),
    allowedOrigins: config.corsAllowedOrigins,
    requestOrigin: request.headers.get("origin"),
    enableHsts: config.appEnv === "production",
  };
}

export function createApiServer(dependencies: ApiServerDependencies): Bun.Server<undefined> {
  const { config, logger, checkReadiness } = dependencies;

  return Bun.serve({
    hostname: config.host,
    port: config.port,
    idleTimeout: 30,
    maxRequestBodySize: config.maxRequestBodyBytes,
    routes: {
      "/health/live": {
        GET: (request: Request) => {
          const headerPolicy = buildHeaderPolicy(request, config);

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
          const headerPolicy = buildHeaderPolicy(request, config);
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
    },
    fetch(request: Request): Response {
      const headerPolicy = buildHeaderPolicy(request, config);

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
