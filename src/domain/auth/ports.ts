import type { AppError } from "@/shared/errors.ts";
import type { Option, Result } from "@/shared/result.ts";

export interface StoredChallenge {
  readonly nonce: string;
  readonly publicKey: string;
  readonly timestamp: number;
  readonly expiresAtIso: string;
  readonly message: string;
}

export interface SignatureVerificationQuery {
  readonly publicKeyBase58: string;
  readonly messageText: string;
  readonly signatureBase58: string;
}

export interface RawSignatureVerificationQuery {
  readonly publicKeyBase58: string;
  readonly messageBytes: Uint8Array;
  readonly signatureBase58: string;
}

export interface SignatureVerifier {
  isValidPublicKey(publicKeyBase58: string): boolean;
  verifyMessageSignature(query: SignatureVerificationQuery): Promise<boolean>;
  verifyMessageBytesSignature(query: RawSignatureVerificationQuery): Promise<boolean>;
}

export interface SiwsChallengePayload {
  readonly domain: string;
  readonly statement: string;
  readonly uri: string;
  readonly version: string;
  readonly chainId: string;
  readonly nonce: string;
  readonly issuedAt: string;
  readonly expirationTime: string;
}

export interface AccessTokenClaims {
  readonly walletId: string;
  readonly publicKey: string;
  readonly tokenId: string;
  readonly issuedAtSeconds: number;
  readonly expiresAtSeconds: number;
}

export interface IssuedAccessToken {
  readonly accessToken: string;
  readonly tokenId: string;
  readonly expiresInSeconds: number;
  readonly expiresAtSeconds: number;
}

export interface IssueAccessTokenInput {
  readonly walletId: string;
  readonly publicKey: string;
}

export interface AccessTokenService {
  issueAccessToken(input: IssueAccessTokenInput): IssuedAccessToken;
  verifyAccessToken(rawToken: string): Result<AccessTokenClaims, AppError>;
}

export interface ChallengeMessageParameters {
  readonly domain: string;
  readonly publicBaseUrl: string;
  readonly publicKey: string;
  readonly nonce: string;
  readonly issuedAtIso: string;
  readonly expiresAtIso: string;
}

export interface TokenMaterialGenerator {
  nextId(): string;
  generateChallengeNonce(): string;
  formatChallengeMessage(params: ChallengeMessageParameters): string;
  generateOpaqueRefreshToken(): string;
  hashRefreshToken(rawRefreshToken: string): string;
  generateReferralCode(): string;
  generateUsername(publicKey: string): string;
}

export interface WalletSummary {
  readonly id: string;
  readonly publicKey: string;
  readonly referralCode: string;
  readonly username: string;
  readonly displayName: Option<string>;
  readonly avatarUrl: Option<string>;
}

export interface ChallengeNonceStore {
  saveChallenge(challenge: StoredChallenge, ttlSeconds: number): Promise<void>;
  consumeChallenge(nonce: string): Promise<Option<StoredChallenge>>;
}

export interface AccessTokenRevocationStore {
  revokeTokenId(tokenId: string, ttlSeconds: number): Promise<void>;
  isTokenRevoked(tokenId: string): Promise<boolean>;
}

export interface CreateWalletWithSessionCommand {
  readonly walletId: string;
  readonly publicKey: string;
  readonly username: string;
  readonly avatarUrl: string;
  readonly referralCode: string;
  readonly sessionId: string;
  readonly familyId: string;
  readonly refreshTokenHash: string;
  readonly sessionExpiresAt: Date;
}

export interface CreateAuthSessionCommand {
  readonly sessionId: string;
  readonly walletId: string;
  readonly familyId: string;
  readonly refreshTokenHash: string;
  readonly sessionExpiresAt: Date;
}

export interface RotateAuthSessionCommand {
  readonly currentRefreshTokenHash: string;
  readonly nextSessionId: string;
  readonly nextRefreshTokenHash: string;
  readonly nextExpiresAt: Date;
  readonly now: Date;
}

export type RotateSessionOutcome =
  | { readonly kind: "rotated"; readonly wallet: WalletSummary }
  | { readonly kind: "reuse_detected"; readonly walletId: string; readonly familyId: string }
  | { readonly kind: "invalid_or_expired" };

export interface AuthWalletRepository {
  findWalletByPublicKey(publicKey: string): Promise<Option<WalletSummary>>;
  createWalletAndInitialSession(command: CreateWalletWithSessionCommand): Promise<WalletSummary>;
  createSessionForExistingWallet(command: CreateAuthSessionCommand): Promise<void>;
  rotateRefreshTokenSession(command: RotateAuthSessionCommand): Promise<RotateSessionOutcome>;
  revokeSessionFamilyByRefreshTokenHash(
    walletId: string,
    refreshTokenHash: string,
    now: Date,
  ): Promise<boolean>;
  deleteWalletAccount(walletId: string, refreshTokenHash: string, now: Date): Promise<Result<true, AppError>>;
}
