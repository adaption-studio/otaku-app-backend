import { describe, expect, test } from "bun:test";

import { ManualClock } from "@/infrastructure/memory/inMemoryStores.ts";
import {
  computeMigrationChecksum,
  loadBundledMigrations,
} from "@/infrastructure/postgres/migrator.ts";
import {
  decodeBase58,
  decodeSolanaPublicKey,
  decodeSolanaSignature,
  encodeBase58,
} from "@/security/base58.ts";
import {
  formatSiwsChallengeMessage,
  WebCryptoEd25519Verifier,
} from "@/security/ed25519Verifier.ts";
import { JwtAccessService } from "@/security/jwtService.ts";

async function generateTestSolanaSigner() {
  const keyPair = await crypto.subtle.generateKey(
    "Ed25519",
    true,
    ["sign", "verify"],
  );

  if (!("publicKey" in keyPair)) {
    throw new Error("Expected Ed25519 CryptoKeyPair");
  }

  const rawPubKey = new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey));
  const publicKeyBase58 = encodeBase58(rawPubKey);

  return {
    publicKeyBase58,
    async signText(message: string): Promise<string> {
      const messageBytes = new TextEncoder().encode(message);

      const rawSig = new Uint8Array(
        await crypto.subtle.sign({ name: "Ed25519" }, keyPair.privateKey, messageBytes),
      );

      return encodeBase58(rawSig);
    },
  };
}

describe("Base58 codec & Solana key/signature bounds", () => {
  test("round-trips binary buffers with leading zeroes accurately", () => {
    const original = new Uint8Array([0, 0, 0, 1, 2, 3, 254, 255]);
    const encoded = encodeBase58(original);

    expect(encoded.startsWith("111")).toBe(true);

    const decoded = decodeBase58(encoded);

    expect(decoded.ok).toBe(true);

    if (decoded.ok) {
      expect(Array.from(decoded.value)).toEqual(Array.from(original));
    }
  });

  test("rejects forbidden Base58 characters and wrong byte lengths", () => {
    expect(decodeBase58("0OIl").ok).toBe(false);
    expect(decodeSolanaPublicKey(encodeBase58(new Uint8Array(16))).ok).toBe(false);
    expect(decodeSolanaSignature(encodeBase58(new Uint8Array(32))).ok).toBe(false);
  });
});

describe("WebCrypto Ed25519 SIWS signature verification", () => {
  const verifier = new WebCryptoEd25519Verifier();

  test("verifies genuine detached Ed25519 signatures and rejects tampering", async () => {
    const walletA = await generateTestSolanaSigner();
    const walletB = await generateTestSolanaSigner();

    const message = formatSiwsChallengeMessage({
      domain: "api.otakufinance.trade",
      publicBaseUrl: "https://api.otakufinance.trade",
      publicKey: walletA.publicKeyBase58,
      nonce: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
      issuedAtIso: "2026-12-13T20:00:00.000Z",
      expiresAtIso: "2026-12-13T20:05:00.000Z",
    });

    const signatureBase58 = await walletA.signText(message);

    expect(verifier.isValidPublicKey(walletA.publicKeyBase58)).toBe(true);

    expect(
      await verifier.verifyMessageSignature({
        publicKeyBase58: walletA.publicKeyBase58,
        messageText: message,
        signatureBase58,
      }),
    ).toBe(true);

    expect(
      await verifier.verifyMessageSignature({
        publicKeyBase58: walletB.publicKeyBase58,
        messageText: message,
        signatureBase58,
      }),
    ).toBe(false);

    expect(
      await verifier.verifyMessageSignature({
        publicKeyBase58: walletA.publicKeyBase58,
        messageText: `${message}\ntampered`,
        signatureBase58,
      }),
    ).toBe(false);
  });
});

describe("Pure-Bun HS256 JWT service", () => {
  test("issues, verifies, and expires access tokens deterministically", () => {
    const clock = new ManualClock(1_700_000_000_000);

    const jwt = new JwtAccessService(
      {
        secret: "jwt_test_secret_with_minimum_32_characters_entropy!",
        issuer: "https://api.otakufinance.trade",
        audience: "io.hellootaku.app",
        ttlSeconds: 900,
      },
      clock,
    );

    const walletId = Bun.randomUUIDv7();
    const publicKey = encodeBase58(new Uint8Array(32).fill(7));

    const issued = jwt.issueAccessToken({ walletId, publicKey });
    const verified = jwt.verifyAccessToken(issued.accessToken);

    expect(verified.ok).toBe(true);

    if (verified.ok) {
      expect(verified.value.walletId).toBe(walletId);
      expect(verified.value.publicKey).toBe(publicKey);
      expect(verified.value.tokenId).toBe(issued.tokenId);
    }

    clock.advanceByMs(901_000);
    expect(jwt.verifyAccessToken(issued.accessToken).ok).toBe(false);
  });
});

describe("Bundled PostgreSQL Phase 1 migrations", () => {
  test("loads 001_phase1_auth_and_referrals.sql with CRLF-normalized SHA-256 checksum", async () => {
    const migrations = await loadBundledMigrations();

    expect(migrations.length).toBeGreaterThanOrEqual(1);
    const first = migrations[0];

    expect(first?.version).toBe("001_phase1_auth_and_referrals.sql");
    expect(first?.sqlText).toContain("create table if not exists wallets");
    expect(first?.sqlText).toContain("create table if not exists auth_sessions");
    expect(first?.sqlText).toContain("create table if not exists referral_attributions");
    expect(computeMigrationChecksum("SELECT 1;\r\n")).toBe(computeMigrationChecksum("SELECT 1;\n"));
  });
});
