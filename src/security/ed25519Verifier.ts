import type {
  ChallengeMessageParameters,
  RawSignatureVerificationQuery,
  SignatureVerificationQuery,
  SignatureVerifier,
} from "@/domain/auth/ports.ts";
import { decodeSolanaPublicKey, decodeSolanaSignature } from "@/security/base58.ts";

const MAX_VERIFY_MESSAGE_BYTES = 4096;

export class WebCryptoEd25519Verifier implements SignatureVerifier {
  isValidPublicKey(publicKeyBase58: string): boolean {
    return decodeSolanaPublicKey(publicKeyBase58).ok;
  }

  async verifyMessageSignature(input: SignatureVerificationQuery): Promise<boolean> {
    if (input.messageText.length === 0) {
      return false;
    }

    const messageBytes = new TextEncoder().encode(input.messageText);

    return this.verifyMessageBytesSignature({
      publicKeyBase58: input.publicKeyBase58,
      messageBytes,
      signatureBase58: input.signatureBase58,
    });
  }

  async verifyMessageBytesSignature(input: RawSignatureVerificationQuery): Promise<boolean> {
    if (
      input.messageBytes.byteLength === 0 ||
      input.messageBytes.byteLength > MAX_VERIFY_MESSAGE_BYTES
    ) {
      return false;
    }

    const publicKeyResult = decodeSolanaPublicKey(input.publicKeyBase58);

    if (!publicKeyResult.ok) {
      return false;
    }

    const signatureResult = decodeSolanaSignature(input.signatureBase58);

    if (!signatureResult.ok) {
      return false;
    }

    try {
      const cryptoKey = await crypto.subtle.importKey(
        "raw",
        publicKeyResult.value,
        { name: "Ed25519" },
        false,
        ["verify"],
      );

      const messageCopy = Uint8Array.from(input.messageBytes);

      return await crypto.subtle.verify(
        { name: "Ed25519" },
        cryptoKey,
        signatureResult.value,
        messageCopy,
      );
    } catch {
      return false;
    }
  }
}

export interface ExpectedSiwsMessageFields {
  readonly signedMessageText: string;
  readonly expectedPublicKey: string;
  readonly expectedDomain: string;
  readonly expectedUri: string;
  readonly expectedStatement: string;
  readonly expectedNonce: string;
  readonly expectedIssuedAt: string;
  readonly expectedExpirationTime: string;
  readonly expectedChainId: string;
}

function hasUniqueExactLine(lines: readonly string[], prefix: string, expectedValue: string): boolean {
  const matching = lines.filter((line) => line.startsWith(prefix));

  return matching.length === 1 && matching[0] === `${prefix}${expectedValue}`;
}

export function validateSignedSiwsMessage(input: ExpectedSiwsMessageFields): boolean {
  const lines = input.signedMessageText.replaceAll("\r\n", "\n").split("\n");

  if (lines.length < 7) {
    return false;
  }

  if (lines[0] !== `${input.expectedDomain} wants you to sign in with your Solana account:`) {
    return false;
  }

  if (lines[1] !== input.expectedPublicKey) {
    return false;
  }

  if (!lines.some((line) => line.includes(input.expectedStatement))) {
    return false;
  }

  if (
    !hasUniqueExactLine(lines, "URI: ", input.expectedUri) ||
    !hasUniqueExactLine(lines, "Version: ", "1") ||
    !hasUniqueExactLine(lines, "Nonce: ", input.expectedNonce) ||
    !hasUniqueExactLine(lines, "Issued At: ", input.expectedIssuedAt) ||
    !hasUniqueExactLine(lines, "Expiration Time: ", input.expectedExpirationTime)
  ) {
    return false;
  }

  const chainLines = lines.filter((line) => line.startsWith("Chain ID: "));

  if (chainLines.length > 1) {
    return false;
  }

  if (chainLines.length === 1) {
    const chainValue = chainLines[0]?.slice("Chain ID: ".length).trim() ?? "";

    if (
      chainValue !== input.expectedChainId &&
      chainValue !== `solana:${input.expectedChainId}`
    ) {
      return false;
    }
  }

  return true;
}

export function formatSiwsChallengeMessage(input: ChallengeMessageParameters): string {
  return [
    `${input.domain} wants you to sign in with your Solana account:`,
    input.publicKey,
    "",
    "Sign in to Otaku Wallet.",
    "",
    `URI: ${input.publicBaseUrl}`,
    "Version: 1",
    "Chain ID: mainnet",
    `Nonce: ${input.nonce}`,
    `Issued At: ${input.issuedAtIso}`,
    `Expiration Time: ${input.expiresAtIso}`,
  ].join("\n");
}
