import { z } from "zod";

import type { JsonRpcUpstreamResponse, SolanaRpcUpstream } from "@/domain/rpc/ports.ts";
import type { Clock } from "@/domain/shared/ports.ts";
import type { ScopedRpcTokenService } from "@/security/rpcTokenService.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const ALLOWED_RPC_METHODS = new Set<string>([
  "getLatestBlockhash",
  "isBlockhashValid",
  "getBalance",
  "getTokenAccountsByOwner",
  "getTokenAccountBalance",
  "getTokenSupply",
  "getAccountInfo",
  "getMultipleAccounts",
  "getSignatureStatuses",
  "getTransaction",
  "getSignaturesForAddress",
  "simulateTransaction",
  "sendTransaction",
  "getFeeForMessage",
  "getMinimumBalanceForRentExemption",
  "getSlot",
  "getEpochInfo",
  "getRecentPrioritizationFees",
  "getPriorityFeeEstimate",
  "getAsset",
  "getAssetsByOwner",
]);

const BLOCKHASH_COALESCE_WINDOW_MS = 400;

const jsonRpcIdSchema = z.union([z.string().max(64), z.number().int(), z.null()]);

const jsonScalarSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([jsonScalarSchema, z.array(jsonValueSchema), z.record(z.string(), jsonValueSchema)]),
);

const jsonRpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: jsonRpcIdSchema,
  method: z.string().min(1).max(64),
  params: z.union([z.array(jsonValueSchema).max(16), z.record(z.string(), jsonValueSchema)]).optional(),
});

const sendTransactionReplySchema = z.object({
  result: z.string().min(32).max(128).optional(),
  error: z
    .object({
      code: z.number().optional(),
      message: z.string().optional(),
    })
    .optional(),
});

export interface RpcProxyServiceDependencies {
  readonly publicBaseUrl: string;
  readonly upstream: SolanaRpcUpstream;
  readonly tokenService: ScopedRpcTokenService;
  readonly clock: Clock;
}

export interface IssuedRpcGatewayUrl {
  readonly rpcUrl: string;
  readonly token: string;
  readonly expiresInSeconds: number;
}

interface CachedBlockhashEntry {
  readonly rawBody: string;
  readonly expiresAtMs: number;
}

function enforceTransactionV1Param(
  method: string,
  params: z.infer<typeof jsonRpcRequestSchema>["params"],
): z.infer<typeof jsonRpcRequestSchema>["params"] {
  if (method !== "getTransaction") {
    return params;
  }

  if (!Array.isArray(params) || params.length === 0) {
    return params;
  }

  const signature = params[0];

  if (signature === undefined) {
    return params;
  }

  const secondArg = params[1];

  if (secondArg === undefined) {
    return [signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1 }];
  }

  const parsedRecord = z.record(z.string(), jsonValueSchema).safeParse(secondArg);

  if (parsedRecord.success) {
    const existingVersion = parsedRecord.data["maxSupportedTransactionVersion"];

    if (existingVersion === undefined || existingVersion === 0) {
      return [
        signature,
        {
          ...parsedRecord.data,
          maxSupportedTransactionVersion: 1,
        },
      ];
    }
  }

  return params;
}

function rewriteJsonRpcId(rawBody: string, targetId: string | number | null): string {
  try {
    const parsed = z.record(z.string(), jsonValueSchema).safeParse(JSON.parse(rawBody));

    if (!parsed.success) {
      return rawBody;
    }

    return JSON.stringify({ ...parsed.data, id: targetId });
  } catch {
    return rawBody;
  }
}

export class SolanaRpcProxyService {
  readonly #publicBaseUrl: string;
  readonly #upstream: SolanaRpcUpstream;
  readonly #tokenService: ScopedRpcTokenService;
  readonly #clock: Clock;
  #cachedBlockhash: CachedBlockhashEntry | undefined = undefined;
  #inFlightBlockhash: Promise<Result<JsonRpcUpstreamResponse, AppError>> | undefined = undefined;

  constructor(deps: RpcProxyServiceDependencies) {
    this.#publicBaseUrl = deps.publicBaseUrl.replace(/\/+$/u, "");
    this.#upstream = deps.upstream;
    this.#tokenService = deps.tokenService;
    this.#clock = deps.clock;
  }

  issueGatewayUrl(input: {
    readonly walletId: string;
    readonly walletPublicKey: string;
  }): IssuedRpcGatewayUrl {
    const token = this.#tokenService.issueToken(input);
    const rpcUrl = `${this.#publicBaseUrl}/api/v1/rpc?token=${encodeURIComponent(token)}`;

    return {
      rpcUrl,
      token,
      expiresInSeconds: this.#tokenService.ttlSeconds,
    };
  }

  async forwardJsonRpc(rawJsonPayload: string): Promise<Result<JsonRpcUpstreamResponse, AppError>> {
    let decoded: z.infer<typeof jsonRpcRequestSchema>;

    try {
      const parsed = jsonRpcRequestSchema.safeParse(JSON.parse(rawJsonPayload));

      if (!parsed.success) {
        return err(AppError.validation("Invalid JSON-RPC 2.0 request envelope."));
      }

      decoded = parsed.data;
    } catch {
      return err(AppError.validation("Malformed JSON-RPC request body."));
    }

    if (!ALLOWED_RPC_METHODS.has(decoded.method)) {
      return err(AppError.forbidden(`Solana RPC method '${decoded.method}' is not permitted.`));
    }

    const normalizedParams = enforceTransactionV1Param(decoded.method, decoded.params);

    if (decoded.method === "getLatestBlockhash" && normalizedParams === undefined) {
      return await this.#forwardCoalescedBlockhash(decoded.id);
    }

    const outboundBody = JSON.stringify(
      normalizedParams === undefined
        ? { jsonrpc: "2.0", id: decoded.id, method: decoded.method }
        : { jsonrpc: "2.0", id: decoded.id, method: decoded.method, params: normalizedParams },
    );

    return await this.#upstream.forwardJsonRpc(outboundBody);
  }

  async broadcastSignedTransaction(signedTransactionBase64: string): Promise<Result<string, AppError>> {
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "sendTransaction",
      params: [
        signedTransactionBase64,
        {
          encoding: "base64",
          skipPreflight: false,
          preflightCommitment: "confirmed",
          maxRetries: 3,
        },
      ],
    });

    const upstreamResult = await this.#upstream.forwardJsonRpc(payload);

    if (!upstreamResult.ok) {
      return upstreamResult;
    }

    try {
      const parsed = sendTransactionReplySchema.safeParse(JSON.parse(upstreamResult.value.rawBody));

      if (!parsed.success) {
        return err(AppError.upstream("Unexpected Solana RPC transaction broadcast response."));
      }

      if (parsed.data.error !== undefined) {
        return err(
          AppError.validation(parsed.data.error.message ?? "Solana RPC rejected transaction."),
        );
      }

      if (parsed.data.result === undefined) {
        return err(AppError.upstream("Solana RPC returned no transaction signature."));
      }

      return ok(parsed.data.result);
    } catch {
      return err(AppError.upstream("Malformed JSON from Solana RPC upstream."));
    }
  }

  async #forwardCoalescedBlockhash(
    requestId: string | number | null,
  ): Promise<Result<JsonRpcUpstreamResponse, AppError>> {
    const nowMs = this.#clock.nowMs();

    if (this.#cachedBlockhash !== undefined && this.#cachedBlockhash.expiresAtMs > nowMs) {
      return ok({
        statusCode: 200,
        rawBody: rewriteJsonRpcId(this.#cachedBlockhash.rawBody, requestId),
      });
    }

    if (this.#inFlightBlockhash === undefined) {
      const canonicalBody = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getLatestBlockhash",
      });

      this.#inFlightBlockhash = this.#upstream.forwardJsonRpc(canonicalBody).finally(() => {
        this.#inFlightBlockhash = undefined;
      });
    }

    const result = await this.#inFlightBlockhash;

    if (!result.ok) {
      return result;
    }

    if (result.value.statusCode === 200) {
      this.#cachedBlockhash = {
        rawBody: result.value.rawBody,
        expiresAtMs: this.#clock.nowMs() + BLOCKHASH_COALESCE_WINDOW_MS,
      };
    }

    return ok({
      statusCode: result.value.statusCode,
      rawBody: rewriteJsonRpcId(result.value.rawBody, requestId),
    });
  }
}
