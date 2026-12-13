import { timingSafeEqual } from "node:crypto";

export function computeHmacSha256Hex(secret: string, payload: string | Uint8Array): string {
  const hasher = new Bun.CryptoHasher("sha256", secret);

  hasher.update(payload);

  return hasher.digest("hex");
}

export interface HmacVerificationInput {
  readonly secret: string;
  readonly payload: string | Uint8Array;
  readonly providedHexSignature: string;
}

const HEX_SHA256_PATTERN = /^[\da-fA-F]{64}$/u;

export function verifyHmacSha256Hex(input: HmacVerificationInput): boolean {
  const normalizedProvided = input.providedHexSignature.trim().toLowerCase();

  if (!HEX_SHA256_PATTERN.test(normalizedProvided)) {
    return false;
  }

  const expectedHex = computeHmacSha256Hex(input.secret, input.payload);
  const encoder = new TextEncoder();
  const expectedBytes = encoder.encode(expectedHex);
  const providedBytes = encoder.encode(normalizedProvided);

  if (expectedBytes.byteLength !== providedBytes.byteLength) {
    return false;
  }

  return timingSafeEqual(expectedBytes, providedBytes);
}
