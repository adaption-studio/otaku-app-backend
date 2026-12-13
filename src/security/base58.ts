import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

const ALPHABET_MAP = buildAlphabetLookup();

const SOLANA_PUBLIC_KEY_BYTES = 32;

const SOLANA_SIGNATURE_BYTES = 64;

function buildAlphabetLookup(): Int16Array {
  const table = new Int16Array(128);

  table.fill(-1);

  for (let index = 0; index < BASE58_ALPHABET.length; index += 1) {
    const code = BASE58_ALPHABET.charCodeAt(index);

    table[code] = index;
  }

  return table;
}

export function encodeBase58(bytes: Uint8Array): string {
  if (bytes.length === 0) {
    return "";
  }

  let leadingZeroes = 0;

  while (leadingZeroes < bytes.length && bytes[leadingZeroes] === 0) {
    leadingZeroes += 1;
  }

  const digits: number[] = [0];

  for (let index = leadingZeroes; index < bytes.length; index += 1) {
    let carry = bytes[index] ?? 0;

    for (let digitIdx = 0; digitIdx < digits.length; digitIdx += 1) {
      carry += (digits[digitIdx] ?? 0) << 8;
      digits[digitIdx] = carry % 58;
      carry = (carry / 58) | 0;
    }

    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }

  let encoded = "1".repeat(leadingZeroes);

  const hasNonZeroInput = leadingZeroes < bytes.length;

  if (hasNonZeroInput) {
    for (let digitIdx = digits.length - 1; digitIdx >= 0; digitIdx -= 1) {
      const value = digits[digitIdx] ?? 0;

      encoded += BASE58_ALPHABET[value] ?? "";
    }
  }

  return encoded;
}

export function decodeBase58(input: string): Result<Uint8Array<ArrayBuffer>, AppError> {
  if (input.length === 0 || input.length > 256) {
    return err(AppError.validation("Invalid Base58 value length."));
  }

  let leadingOnes = 0;

  while (leadingOnes < input.length && input[leadingOnes] === "1") {
    leadingOnes += 1;
  }

  const bytes: number[] = [0];

  for (let index = leadingOnes; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    const digit = code < 128 ? (ALPHABET_MAP[code] ?? -1) : -1;

    if (digit < 0) {
      return err(AppError.validation("Invalid character in Base58 payload."));
    }

    let carry = digit;

    for (let byteIdx = 0; byteIdx < bytes.length; byteIdx += 1) {
      carry += (bytes[byteIdx] ?? 0) * 58;
      bytes[byteIdx] = carry & 0xff;
      carry >>= 8;
    }

    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }

  const hasNonZeroDigits = leadingOnes < input.length;
  const significantLength = hasNonZeroDigits ? bytes.length : 0;
  const output = new Uint8Array(new ArrayBuffer(leadingOnes + significantLength));

  for (let idx = 0; idx < significantLength; idx += 1) {
    output[leadingOnes + idx] = bytes[significantLength - 1 - idx] ?? 0;
  }

  return ok(output);
}

export function decodeSolanaPublicKey(publicKeyBase58: string): Result<Uint8Array<ArrayBuffer>, AppError> {
  const trimmed = publicKeyBase58.trim();
  const decoded = decodeBase58(trimmed);

  if (!decoded.ok) {
    return err(AppError.validation("Invalid Solana public key encoding."));
  }

  if (decoded.value.byteLength !== SOLANA_PUBLIC_KEY_BYTES) {
    return err(AppError.validation("Solana public key must decode to 32 bytes."));
  }

  return decoded;
}

export function decodeSolanaSignature(signatureBase58: string): Result<Uint8Array<ArrayBuffer>, AppError> {
  const trimmed = signatureBase58.trim();
  const decoded = decodeBase58(trimmed);

  if (!decoded.ok) {
    return err(AppError.validation("Invalid Ed25519 signature encoding."));
  }

  if (decoded.value.byteLength !== SOLANA_SIGNATURE_BYTES) {
    return err(AppError.validation("Ed25519 signature must decode to 64 bytes."));
  }

  return decoded;
}
