import { timingSafeEqual } from "node:crypto";
import { z } from "zod";

import type {
  AccessTokenClaims,
  AccessTokenService,
  IssueAccessTokenInput as DomainIssueInput,
  IssuedAccessToken,
} from "@/domain/auth/ports.ts";
import type { Clock } from "@/domain/shared/ports.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

export interface JwtServiceConfig {
  readonly secret: string;
  readonly issuer: string;
  readonly audience: string;
  readonly ttlSeconds: number;
}

export type IssueAccessTokenInput = DomainIssueInput;

export type VerifiedAccessTokenClaims = AccessTokenClaims;

const jwtHeaderSchema = z.object({
  alg: z.literal("HS256"),
  typ: z.literal("JWT"),
});

const jwtPayloadSchema = z.object({
  sub: z.uuid(),
  pub: z.string().min(32).max(44),
  jti: z.string().min(8).max(64),
  iss: z.string().min(1),
  aud: z.string().min(1),
  iat: z.number().int().nonnegative(),
  exp: z.number().int().positive(),
});

function encodeBase64Url(input: string | Uint8Array): string {
  const buffer = input instanceof Uint8Array
    ? Buffer.from(input)
    : Buffer.from(input, "utf8");

  return buffer.toString("base64url");
}

function decodeBase64UrlToUtf8(segment: string): Result<string, AppError> {
  if (!/^[\w-]+$/u.test(segment)) {
    return err(AppError.unauthorized("Malformed token encoding."));
  }

  try {
    return ok(Buffer.from(segment, "base64url").toString("utf8"));
  } catch {
    return err(AppError.unauthorized("Malformed token segment."));
  }
}

function signHs256Segment(secret: string, signingInput: string): string {
  const hasher = new Bun.CryptoHasher("sha256", secret);

  hasher.update(signingInput);

  const digest = hasher.digest();

  return encodeBase64Url(digest);
}

export class JwtAccessService implements AccessTokenService {
  readonly #config: JwtServiceConfig;
  readonly #clock: Clock;

  constructor(config: JwtServiceConfig, clock: Clock) {
    this.#config = config;
    this.#clock = clock;
  }

  issueAccessToken(input: IssueAccessTokenInput): IssuedAccessToken {
    const issuedAtSeconds = Math.floor(this.#clock.nowMs() / 1000);
    const expiresAtSeconds = issuedAtSeconds + this.#config.ttlSeconds;
    const tokenId = Bun.randomUUIDv7();

    const headerSegment = encodeBase64Url(
      JSON.stringify({ alg: "HS256", typ: "JWT" }),
    );

    const payloadSegment = encodeBase64Url(
      JSON.stringify({
        sub: input.walletId,
        pub: input.publicKey,
        jti: tokenId,
        iss: this.#config.issuer,
        aud: this.#config.audience,
        iat: issuedAtSeconds,
        exp: expiresAtSeconds,
      }),
    );

    const signingInput = `${headerSegment}.${payloadSegment}`;
    const signatureSegment = signHs256Segment(this.#config.secret, signingInput);

    return {
      accessToken: `${signingInput}.${signatureSegment}`,
      tokenId,
      expiresInSeconds: this.#config.ttlSeconds,
      expiresAtSeconds,
    };
  }

  verifyAccessToken(rawToken: string): Result<VerifiedAccessTokenClaims, AppError> {
    const parts = rawToken.trim().split(".");

    if (parts.length !== 3) {
      return err(AppError.unauthorized("Invalid access token format."));
    }

    const headerSegment = parts[0] ?? "";
    const payloadSegment = parts[1] ?? "";
    const providedSignature = parts[2] ?? "";

    const signingInput = `${headerSegment}.${payloadSegment}`;
    const expectedSignature = signHs256Segment(this.#config.secret, signingInput);

    const encoder = new TextEncoder();
    const expectedBytes = encoder.encode(expectedSignature);
    const providedBytes = encoder.encode(providedSignature);

    if (
      expectedBytes.byteLength !== providedBytes.byteLength ||
      !timingSafeEqual(expectedBytes, providedBytes)
    ) {
      return err(AppError.unauthorized("Invalid access token signature."));
    }

    const headerText = decodeBase64UrlToUtf8(headerSegment);

    if (!headerText.ok) {
      return headerText;
    }

    const payloadText = decodeBase64UrlToUtf8(payloadSegment);

    if (!payloadText.ok) {
      return payloadText;
    }

    try {
      const headerParsed = jwtHeaderSchema.safeParse(JSON.parse(headerText.value));

      if (!headerParsed.success) {
        return err(AppError.unauthorized("Unsupported token header."));
      }

      const payloadParsed = jwtPayloadSchema.safeParse(JSON.parse(payloadText.value));

      if (!payloadParsed.success) {
        return err(AppError.unauthorized("Malformed token claims."));
      }

      const claims = payloadParsed.data;

      if (claims.iss !== this.#config.issuer || claims.aud !== this.#config.audience) {
        return err(AppError.unauthorized("Token issuer or audience mismatch."));
      }

      const nowSeconds = Math.floor(this.#clock.nowMs() / 1000);

      if (claims.exp <= nowSeconds) {
        return err(AppError.unauthorized("Access token has expired."));
      }

      return ok({
        walletId: claims.sub,
        publicKey: claims.pub,
        tokenId: claims.jti,
        issuedAtSeconds: claims.iat,
        expiresAtSeconds: claims.exp,
      });
    } catch {
      return err(AppError.unauthorized("Failed to decode token claims."));
    }
  }
}
