import type {
  ChallengeMessageParameters,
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

    if (messageBytes.byteLength > MAX_VERIFY_MESSAGE_BYTES) {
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

      return await crypto.subtle.verify(
        { name: "Ed25519" },
        cryptoKey,
        signatureResult.value,
        messageBytes,
      );
    } catch {
      return false;
    }
  }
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
