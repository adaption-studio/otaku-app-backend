import type { SolanaRpcConfig } from "@/config/environment.ts";
import type { JsonRpcUpstreamResponse, SolanaRpcUpstream } from "@/domain/rpc/ports.ts";
import type { Logger } from "@/infrastructure/logging/structuredLogger.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const RPC_UPSTREAM_TIMEOUT_MS = 10_000;

export class HttpSolanaRpcUpstream implements SolanaRpcUpstream {
  readonly #primaryUrl: string;
  readonly #fallbackUrl: string;
  readonly #logger: Logger;

  constructor(config: SolanaRpcConfig, logger: Logger) {
    this.#primaryUrl = config.primaryUrl;
    this.#fallbackUrl = config.fallbackUrl;
    this.#logger = logger;
  }

  async forwardJsonRpc(serializedBody: string): Promise<Result<JsonRpcUpstreamResponse, AppError>> {
    const primaryAttempt = await this.#sendToEndpoint(this.#primaryUrl, serializedBody, "primary");

    if (primaryAttempt.ok && primaryAttempt.value.statusCode < 500) {
      return primaryAttempt;
    }

    if (this.#fallbackUrl === this.#primaryUrl) {
      return primaryAttempt.ok
        ? err(AppError.upstream("Solana RPC upstream returned a server error."))
        : primaryAttempt;
    }

    this.#logger.warn({
      event: "rpc.upstream_failover",
      detail: "primary_failed_falling_back_to_secondary",
    });

    const fallbackAttempt = await this.#sendToEndpoint(this.#fallbackUrl, serializedBody, "fallback");

    if (!fallbackAttempt.ok) {
      return fallbackAttempt;
    }

    if (fallbackAttempt.value.statusCode >= 500) {
      return err(AppError.upstream("Solana RPC upstream is temporarily unavailable."));
    }

    return fallbackAttempt;
  }

  async #sendToEndpoint(
    endpointUrl: string,
    serializedBody: string,
    label: "primary" | "fallback",
  ): Promise<Result<JsonRpcUpstreamResponse, AppError>> {
    try {
      const response = await fetch(endpointUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: serializedBody,
        signal: AbortSignal.timeout(RPC_UPSTREAM_TIMEOUT_MS),
      });

      const rawBody = await response.text();

      return ok({
        statusCode: response.status,
        rawBody,
      });
    } catch {
      this.#logger.warn({
        event: "rpc.upstream_network_error",
        detail: `endpoint=${label}`,
      });

      return err(AppError.upstream("Solana RPC request timed out or failed."));
    }
  }
}
