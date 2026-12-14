import type {
  ChallengeMessageParameters,
  TokenMaterialGenerator,
} from "@/domain/auth/ports.ts";
import { formatSiwsChallengeMessage } from "@/security/ed25519Verifier.ts";

const REFERRAL_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function generateChallengeNonce(): string {
  const bytes = new Uint8Array(16);

  crypto.getRandomValues(bytes);

  return Buffer.from(bytes).toString("hex");
}

export function generateOpaqueRefreshToken(): string {
  const bytes = new Uint8Array(32);

  crypto.getRandomValues(bytes);

  return Buffer.from(bytes).toString("base64url");
}

export function hashRefreshToken(rawRefreshToken: string): string {
  const hasher = new Bun.CryptoHasher("sha256");

  hasher.update(rawRefreshToken);

  return hasher.digest("hex");
}

export function generateReferralCode(length = 8): string {
  const bytes = new Uint8Array(length);

  crypto.getRandomValues(bytes);

  let code = "";

  for (let idx = 0; idx < length; idx += 1) {
    const randomByte = bytes[idx] ?? 0;
    const alphabetIndex = randomByte % REFERRAL_ALPHABET.length;

    code += REFERRAL_ALPHABET[alphabetIndex] ?? "A";
  }

  return code;
}

const SHORT_HANDLE_WORDS: readonly string[] = [
  "kai",
  "ren",
  "zen",
  "sol",
  "neo",
  "fox",
  "jin",
  "ken",
  "ryu",
  "sora",
  "kuro",
  "hiro",
  "yumi",
  "tako",
  "mizu",
  "nova",
];

const HANDLE_SUFFIX_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

export function generateWalletUsername(_publicKey: string): string {
  const randomBytes = new Uint8Array(4);

  crypto.getRandomValues(randomBytes);

  const wordIndex = (randomBytes[0] ?? 0) % SHORT_HANDLE_WORDS.length;
  const word = SHORT_HANDLE_WORDS[wordIndex] ?? "sol";
  let suffix = "";

  for (let idx = 1; idx < 4; idx += 1) {
    const charIndex = (randomBytes[idx] ?? 0) % HANDLE_SUFFIX_ALPHABET.length;

    suffix += HANDLE_SUFFIX_ALPHABET[charIndex] ?? "x";
  }

  return `${word}_${suffix}`;
}

export class CryptoTokenMaterialGenerator implements TokenMaterialGenerator {
  nextId(): string {
    return Bun.randomUUIDv7();
  }

  generateChallengeNonce(): string {
    return generateChallengeNonce();
  }

  formatChallengeMessage(params: ChallengeMessageParameters): string {
    return formatSiwsChallengeMessage(params);
  }

  generateOpaqueRefreshToken(): string {
    return generateOpaqueRefreshToken();
  }

  hashRefreshToken(rawRefreshToken: string): string {
    return hashRefreshToken(rawRefreshToken);
  }

  generateReferralCode(): string {
    return generateReferralCode();
  }

  generateUsername(publicKey: string): string {
    return generateWalletUsername(publicKey);
  }
}
