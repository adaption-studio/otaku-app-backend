import type { AgentApplicationService } from "@/application/agents/agentUseCases.ts";
import type { AiChatApplicationService } from "@/application/ai/aiChatUseCases.ts";
import type { AuthApplicationService } from "@/application/auth/authUseCases.ts";
import type { TokenCleanupApplicationService } from "@/application/cleanup/cleanupUseCases.ts";
import type { DappDirectoryApplicationService } from "@/application/dapps/dappUseCases.ts";
import type { CheckReadinessUseCase } from "@/application/health/checkReadiness.ts";
import type { MarketDiscoveryApplicationService } from "@/application/market/marketUseCases.ts";
import type { PerpsApplicationService } from "@/application/perps/perpsUseCases.ts";
import type { PortfolioApplicationService } from "@/application/portfolio/portfolioUseCases.ts";
import type { PredictionMarketApplicationService } from "@/application/prediction/predictionUseCases.ts";
import type { ProfileApplicationService } from "@/application/profile/profileUseCases.ts";
import type { PushNotificationApplicationService } from "@/application/push/pushUseCases.ts";
import type { ReferralApplicationService } from "@/application/referral/referralUseCases.ts";
import type { SolanaRpcProxyService } from "@/application/rpc/rpcProxyService.ts";
import type { StudioApplicationService } from "@/application/studio/studioUseCases.ts";
import type { SwapApplicationService } from "@/application/swap/swapUseCases.ts";
import type { TriggerOrderApplicationService } from "@/application/trigger/triggerUseCases.ts";
import type { YieldApplicationService } from "@/application/yield/yieldUseCases.ts";
import type { AppConfig } from "@/config/environment.ts";
import type {
  AccessTokenRevocationStore,
  AccessTokenService,
} from "@/domain/auth/ports.ts";
import type { IdempotencyStore, RateLimiter } from "@/domain/shared/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import type { ScopedRpcTokenService } from "@/security/rpcTokenService.ts";
import type { SecurityHeaderPolicy } from "@/security/securityHeaders.ts";
import { AppError } from "@/shared/errors.ts";
import {
  createAppErrorResponse,
  createEmptyCorsResponse,
  createSecuredJsonResponse,
} from "@/transport/http/envelope.ts";
import { buildAgentRoutes } from "@/transport/http/routes/agentRoutes.ts";
import { buildAiRoutes } from "@/transport/http/routes/aiRoutes.ts";
import { buildAuthRoutes } from "@/transport/http/routes/authRoutes.ts";
import { buildCleanupRoutes } from "@/transport/http/routes/cleanupRoutes.ts";
import { buildDappRoutes } from "@/transport/http/routes/dappRoutes.ts";
import { buildMarketRoutes } from "@/transport/http/routes/marketRoutes.ts";
import { buildPerpsRoutes } from "@/transport/http/routes/perpsRoutes.ts";
import { buildPortfolioAndWalletRoutes } from "@/transport/http/routes/portfolioAndWalletRoutes.ts";
import { buildPredictionRoutes } from "@/transport/http/routes/predictionRoutes.ts";
import { buildProfileRoutes } from "@/transport/http/routes/profileRoutes.ts";
import { buildPushRoutes } from "@/transport/http/routes/pushRoutes.ts";
import { buildReferralRoutes } from "@/transport/http/routes/referralRoutes.ts";
import { buildRpcRoutes } from "@/transport/http/routes/rpcRoutes.ts";
import { buildStudioRoutes } from "@/transport/http/routes/studioRoutes.ts";
import { buildSwapRoutes } from "@/transport/http/routes/swapRoutes.ts";
import { buildTriggerRoutes } from "@/transport/http/routes/triggerRoutes.ts";
import { buildWebhookRoutes } from "@/transport/http/routes/webhookRoutes.ts";
import { buildYieldRoutes } from "@/transport/http/routes/yieldRoutes.ts";
import type { RealtimeSocketData, RealtimeStreamHub } from "@/transport/ws/realtimeHub.ts";
import type { VoiceSessionHub, VoiceSocketData } from "@/transport/ws/voiceSocketShared.ts";

export type ApiSocketData = RealtimeSocketData | VoiceSocketData;

export interface Phase1HttpServices {
  readonly authService: AuthApplicationService;
  readonly referralService: ReferralApplicationService;
  readonly accessTokenService: AccessTokenService;
  readonly revocationStore: AccessTokenRevocationStore;
  readonly rateLimiter: RateLimiter;
  readonly idempotencyStore: IdempotencyStore;
}

export interface TradingAndWalletHttpServices {
  readonly profileService?: ProfileApplicationService | undefined;
  readonly portfolioService?: PortfolioApplicationService | undefined;
  readonly marketService?: MarketDiscoveryApplicationService | undefined;
  readonly dappService?: DappDirectoryApplicationService | undefined;
  readonly pushService?: PushNotificationApplicationService | undefined;
  readonly aiChatService?: AiChatApplicationService | undefined;
  readonly rpcProxyService?: SolanaRpcProxyService | undefined;
  readonly rpcTokenService?: ScopedRpcTokenService | undefined;
  readonly swapService?: SwapApplicationService | undefined;
  readonly studioService?: StudioApplicationService | undefined;
  readonly cleanupService?: TokenCleanupApplicationService | undefined;
  readonly predictionService?: PredictionMarketApplicationService | undefined;
  readonly perpsService?: PerpsApplicationService | undefined;
  readonly triggerService?: TriggerOrderApplicationService | undefined;
  readonly yieldService?: YieldApplicationService | undefined;
  readonly agentService?: AgentApplicationService | undefined;
  readonly realtimeHub?: RealtimeStreamHub | undefined;
  readonly voiceAgentHub?: VoiceSessionHub | undefined;
}

export interface ApiServerDependencies {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly checkReadiness: CheckReadinessUseCase;
  readonly phase1?: Phase1HttpServices | undefined;
  readonly trading?: TradingAndWalletHttpServices | undefined;
}

const REQUEST_ID_HEADER = "x-request-id";

const SAFE_REQUEST_ID_PATTERN = /^[\w-]{8,64}$/u;

const REALTIME_WS_PATHS = new Set(["/api/v1/realtime/wallet", "/api/v1/realtime/streams"]);

const VOICE_WS_PATH = "/api/v1/ai/voice";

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

export function createApiServer(
  dependencies: ApiServerDependencies,
): Bun.Server<ApiSocketData> {
  const { config, logger, checkReadiness, phase1, trading } = dependencies;
  const buildHeaderPolicy = createHeaderPolicyBuilder(config);
  const realtimeHub = trading?.realtimeHub;
  const voiceAgentHub = trading?.voiceAgentHub;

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

  const phase1Routes = phase1 === undefined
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

  const profileRoutes =
    phase1 !== undefined && trading?.profileService !== undefined
      ? buildProfileRoutes({
          profileService: trading.profileService,
          accessTokenService: phase1.accessTokenService,
          revocationStore: phase1.revocationStore,
          rateLimiter: phase1.rateLimiter,
          idempotencyStore: phase1.idempotencyStore,
          logger,
          trustProxyHeaders: config.trustProxyHeaders,
          buildHeaderPolicy,
        })
      : undefined;

  const rpcRoutes =
    phase1 !== undefined &&
    trading?.rpcProxyService !== undefined &&
    trading.rpcTokenService !== undefined
      ? buildRpcRoutes({
          rpcProxyService: trading.rpcProxyService,
          rpcTokenService: trading.rpcTokenService,
          accessTokenService: phase1.accessTokenService,
          revocationStore: phase1.revocationStore,
          rateLimiter: phase1.rateLimiter,
          logger,
          buildHeaderPolicy,
        })
      : undefined;

  const swapRoutes =
    phase1 !== undefined && trading?.swapService !== undefined
      ? buildSwapRoutes({
          swapService: trading.swapService,
          accessTokenService: phase1.accessTokenService,
          revocationStore: phase1.revocationStore,
          rateLimiter: phase1.rateLimiter,
          idempotencyStore: phase1.idempotencyStore,
          logger,
          buildHeaderPolicy,
        })
      : undefined;

  const studioRoutes =
    phase1 !== undefined && trading?.studioService !== undefined
      ? buildStudioRoutes({
          studioService: trading.studioService,
          accessTokenService: phase1.accessTokenService,
          revocationStore: phase1.revocationStore,
          rateLimiter: phase1.rateLimiter,
          idempotencyStore: phase1.idempotencyStore,
          logger,
          buildHeaderPolicy,
        })
      : undefined;

  const cleanupRoutes =
    phase1 !== undefined && trading?.cleanupService !== undefined
      ? buildCleanupRoutes({
          cleanupService: trading.cleanupService,
          accessTokenService: phase1.accessTokenService,
          revocationStore: phase1.revocationStore,
          rateLimiter: phase1.rateLimiter,
          idempotencyStore: phase1.idempotencyStore,
          logger,
          buildHeaderPolicy,
        })
      : undefined;

  const predictionRoutes =
    phase1 !== undefined && trading?.predictionService !== undefined
      ? buildPredictionRoutes({
          predictionService: trading.predictionService,
          accessTokenService: phase1.accessTokenService,
          revocationStore: phase1.revocationStore,
          rateLimiter: phase1.rateLimiter,
          idempotencyStore: phase1.idempotencyStore,
          logger,
          buildHeaderPolicy,
        })
      : undefined;

  const perpsRoutes =
    phase1 !== undefined && trading?.perpsService !== undefined
      ? buildPerpsRoutes({
          perpsService: trading.perpsService,
          accessTokenService: phase1.accessTokenService,
          revocationStore: phase1.revocationStore,
          rateLimiter: phase1.rateLimiter,
          idempotencyStore: phase1.idempotencyStore,
          logger,
          buildHeaderPolicy,
        })
      : undefined;

  const triggerRoutes =
    phase1 !== undefined && trading?.triggerService !== undefined
      ? buildTriggerRoutes({
          triggerService: trading.triggerService,
          accessTokenService: phase1.accessTokenService,
          revocationStore: phase1.revocationStore,
          rateLimiter: phase1.rateLimiter,
          idempotencyStore: phase1.idempotencyStore,
          logger,
          buildHeaderPolicy,
        })
      : undefined;

  const yieldRoutes =
    phase1 !== undefined && trading?.yieldService !== undefined
      ? buildYieldRoutes({
          yieldService: trading.yieldService,
          accessTokenService: phase1.accessTokenService,
          revocationStore: phase1.revocationStore,
          rateLimiter: phase1.rateLimiter,
          idempotencyStore: phase1.idempotencyStore,
          logger,
          buildHeaderPolicy,
        })
      : undefined;

  const portfolioRoutes =
    phase1 !== undefined && trading?.portfolioService !== undefined
      ? buildPortfolioAndWalletRoutes({
          portfolioService: trading.portfolioService,
          agentService: trading.agentService,
          accessTokenService: phase1.accessTokenService,
          revocationStore: phase1.revocationStore,
          rateLimiter: phase1.rateLimiter,
          logger,
          buildHeaderPolicy,
        })
      : undefined;

  const marketRoutes =
    phase1 !== undefined && trading?.marketService !== undefined
      ? buildMarketRoutes({
          marketService: trading.marketService,
          accessTokenService: phase1.accessTokenService,
          revocationStore: phase1.revocationStore,
          rateLimiter: phase1.rateLimiter,
          logger,
          buildHeaderPolicy,
        })
      : undefined;

  const webhookRoutes =
    phase1 !== undefined && trading?.portfolioService !== undefined
      ? buildWebhookRoutes({
          portfolioService: trading.portfolioService,
          agentService: trading.agentService,
          solanaWebhookSecret: config.solanaWebhookSecret,
          rateLimiter: phase1.rateLimiter,
          logger,
          trustProxyHeaders: config.trustProxyHeaders,
          buildHeaderPolicy,
        })
      : undefined;

  const dappRoutes =
    phase1 !== undefined && trading?.dappService !== undefined
      ? buildDappRoutes({
          dappService: trading.dappService,
          rateLimiter: phase1.rateLimiter,
          logger,
          trustProxyHeaders: config.trustProxyHeaders,
          buildHeaderPolicy,
        })
      : undefined;

  const pushRoutes =
    phase1 !== undefined && trading?.pushService !== undefined
      ? buildPushRoutes({
          pushService: trading.pushService,
          accessTokenService: phase1.accessTokenService,
          revocationStore: phase1.revocationStore,
          rateLimiter: phase1.rateLimiter,
          logger,
          buildHeaderPolicy,
        })
      : undefined;

  const aiRoutes =
    phase1 !== undefined && trading?.aiChatService !== undefined
      ? buildAiRoutes({
          aiChatService: trading.aiChatService,
          accessTokenService: phase1.accessTokenService,
          revocationStore: phase1.revocationStore,
          rateLimiter: phase1.rateLimiter,
          logger,
          buildHeaderPolicy,
        })
      : undefined;

  const agentRoutes =
    phase1 !== undefined && trading?.agentService !== undefined
      ? buildAgentRoutes({
          agentService: trading.agentService,
          accessTokenService: phase1.accessTokenService,
          revocationStore: phase1.revocationStore,
          idempotencyStore: phase1.idempotencyStore,
          rateLimiter: phase1.rateLimiter,
          logger,
          buildHeaderPolicy,
        })
      : undefined;

  const domainRoutes = {
    ...phase1Routes,
    ...profileRoutes,
    ...rpcRoutes,
    ...swapRoutes,
    ...studioRoutes,
    ...cleanupRoutes,
    ...predictionRoutes,
    ...perpsRoutes,
    ...triggerRoutes,
    ...yieldRoutes,
    ...portfolioRoutes,
    ...marketRoutes,
    ...webhookRoutes,
    ...dappRoutes,
    ...pushRoutes,
    ...aiRoutes,
    ...agentRoutes,
  };

  const server = Bun.serve<ApiSocketData>({
    hostname: config.host,
    port: config.port,
    idleTimeout: 30,
    maxRequestBodySize: config.maxRequestBodyBytes,
    routes: domainRoutes,
    async fetch(
      request: Request,
      activeServer: Bun.Server<ApiSocketData>,
    ): Promise<Response | undefined> {
      const headerPolicy = buildHeaderPolicy(request);

      if (request.method === "OPTIONS") {
        return createEmptyCorsResponse(headerPolicy);
      }

      const pathname = new URL(request.url).pathname;

      if (
        (realtimeHub !== undefined && REALTIME_WS_PATHS.has(pathname) && request.method === "GET") ||
        (voiceAgentHub !== undefined && pathname === VOICE_WS_PATH && request.method === "GET")
      ) {
        const origin = request.headers.get("origin");

        if (
          origin !== null &&
          config.corsAllowedOrigins.size > 0 &&
          !config.corsAllowedOrigins.has(origin)
        ) {
          logger.warn({
            event: "security.access_denied",
            requestId: headerPolicy.requestId,
            statusCode: 403,
            detail: "ws_disallowed_origin",
          });

          return createAppErrorResponse(
            AppError.forbidden("WebSocket origin is not allowed."),
            headerPolicy,
          );
        }

        if (pathname === VOICE_WS_PATH && voiceAgentHub !== undefined) {
          const voiceAuth = await voiceAgentHub.authenticateUpgrade(
            request,
            headerPolicy.requestId,
          );

          if (!voiceAuth.ok) {
            return createAppErrorResponse(voiceAuth.error, headerPolicy);
          }

          const upgraded =
            voiceAuth.value.negotiatedProtocol === undefined
              ? activeServer.upgrade(request, { data: voiceAuth.value.data })
              : activeServer.upgrade(request, {
                  data: voiceAuth.value.data,
                  headers: { "Sec-WebSocket-Protocol": voiceAuth.value.negotiatedProtocol },
                });

          if (upgraded) {
            return undefined;
          }

          return createAppErrorResponse(
            AppError.validation("WebSocket upgrade handshake required."),
            headerPolicy,
          );
        }

        if (realtimeHub !== undefined) {
          const upgradeAuth = await realtimeHub.authenticateUpgrade(
            request,
            headerPolicy.requestId,
          );

          if (!upgradeAuth.ok) {
            return createAppErrorResponse(upgradeAuth.error, headerPolicy);
          }

          const upgraded =
            upgradeAuth.value.negotiatedProtocol === undefined
              ? activeServer.upgrade(request, { data: upgradeAuth.value.data })
              : activeServer.upgrade(request, {
                  data: upgradeAuth.value.data,
                  headers: { "Sec-WebSocket-Protocol": upgradeAuth.value.negotiatedProtocol },
                });

          if (upgraded) {
            return undefined;
          }

          return createAppErrorResponse(
            AppError.validation("WebSocket upgrade handshake required."),
            headerPolicy,
          );
        }
      }

      return createAppErrorResponse(
        AppError.notFound("Endpoint not found."),
        headerPolicy,
      );
    },
    websocket: {
      maxPayloadLength: 256 * 1024,
      idleTimeout: 120,
      open(ws) {
        if (ws.data.kind === "voice") {
          voiceAgentHub?.handleOpen(ws, ws.data);

          return;
        }

        realtimeHub?.handleOpen(ws, ws.data);
      },
      message(ws, message) {
        if (ws.data.kind === "voice") {
          voiceAgentHub?.handleMessage(ws, ws.data, message);

          return;
        }

        realtimeHub?.handleMessage(ws, ws.data, message);
      },
      close(ws) {
        if (ws.data.kind === "voice") {
          voiceAgentHub?.handleClose(ws.data);

          return;
        }

        realtimeHub?.handleClose(ws, ws.data);
      },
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

  realtimeHub?.attachServer(server);

  return server;
}
