import type { AppError } from "@/shared/errors.ts";
import type { Result } from "@/shared/result.ts";

export interface JsonRpcUpstreamResponse {
  readonly statusCode: number;
  readonly rawBody: string;
}

export interface SolanaRpcUpstream {
  forwardJsonRpc(serializedBody: string): Promise<Result<JsonRpcUpstreamResponse, AppError>>;
}
