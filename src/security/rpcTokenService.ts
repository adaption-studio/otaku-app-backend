import { timingSafeEqual } from "node:crypto";
import { z } from "zod";

import type { Clock } from "@/domain/shared/ports.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

export interface RpcTokenPolicy {
  readonly secret: string;
  readonly ttlSeconds: number;
}

export interface RpcTokenClaims {
  readonly walletId: string;
  readonly walletPublicKey: string;
  readonly expiresAtUnixSeconds: number;
}

const rpcPayloadSchema = z.object({
  purpose: z.literal("solana_rpc"),
  sub: z.string().min(1),
  pk: z.string().min(32).max(44),
  exp: z.number().int().positive(),
  iat: z.number().int().positive(),
});

function encodeBase64Url(input: Uint8Array): string {
  return Buffer.from(input).toString("base64url");
}

function decodeBase64UrlToUtf8(segment: string): Result<string, AppError> {
  if (!/^[A-Za-z0-9_-]+$/u.test(segment)) {
    return err(AppError.unauthorized("Malformed RPC token encoding."));
  }

  return ok(Buffer.from(segment, "base64url").toString("utf-8"));
}

function signHmacSha256(secret: string, signingInput: string): Uint8Array {
  const hasher = new Bun.CryptoHasher("sha256", secret);

  hasher.update(signingInput);

  return new Uint8Array(hasher.digest());
}

export class ScopedRpcTokenService {
  readonly #policy: RpcTokenPolicy;
  readonly #clock: Clock;

  constructor(policy: RpcTokenPolicy, clock: Clock) {
    this.#policy = policy;
    this.#clock = clock;
  }

  get ttlSeconds(): number {
    return this.#policy.ttlSeconds;
  }

  issueToken(input: { readonly walletId: string; readonly walletPublicKey: string }): string {
    const iat = Math.floor(this.#clock.nowMs() / 1000);
    const exp = iat + this.#policy.ttlSeconds;

    const payloadBytes = new TextEncoder().encode(
      JSON.stringify({
        purpose: "solana_rpc",
        sub: input.walletId,
        pk: input.walletPublicKey,
        iat,
        exp,
      }),
    );

    const encodedPayload = encodeBase64Url(payloadBytes);
    const mac = signHmacSha256(this.#policy.secret, encodedPayload);

    return `${encodedPayload}.${encodeBase64Url(mac)}`;
  }

  verifyToken(token: string): Result<RpcTokenClaims, AppError> {
    const parts = token.split(".");

    if (parts.length !== 2) {
      return err(AppError.unauthorized("Malformed RPC token."));
    }

    const encodedPayload = parts[0];
    const encodedMac = parts[1];

    if (encodedPayload === undefined || encodedMac === undefined || encodedMac.length === 0) {
      return err(AppError.unauthorized("Malformed RPC token."));
    }

    const expectedMac = signHmacSha256(this.#policy.secret, encodedPayload);
    const actualMac = new Uint8Array(Buffer.from(encodedMac, "base64url"));

    if (expectedMac.byteLength !== actualMac.byteLength || !timingSafeEqual(expectedMac, actualMac)) {
      return err(AppError.unauthorized("Invalid RPC token signature."));
    }

    const decoded = decodeBase64UrlToUtf8(encodedPayload);

    if (!decoded.ok) {
      return decoded;
    }

    try {
      const parsed = rpcPayloadSchema.safeParse(JSON.parse(decoded.value));

      if (!parsed.success) {
        return err(AppError.unauthorized("Invalid RPC token claims."));
      }

      const nowSeconds = Math.floor(this.#clock.nowMs() / 1000);

      if (parsed.data.exp <= nowSeconds) {
        return err(AppError.unauthorized("RPC token has expired."));
      }

      return ok({
        walletId: parsed.data.sub,
        walletPublicKey: parsed.data.pk,
        expiresAtUnixSeconds: parsed.data.exp,
      });
    } catch {
      return err(AppError.unauthorized("Malformed RPC token payload."));
    }
  }
}
