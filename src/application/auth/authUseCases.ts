import type {
  AccessTokenClaims,
  AccessTokenRevocationStore,
  AccessTokenService,
  AuthWalletRepository,
  ChallengeNonceStore,
  SignatureVerifier,
  StoredChallenge,
  TokenMaterialGenerator,
  WalletSummary,
} from "@/domain/auth/ports.ts";
import { pickDefaultAvatarUrl } from "@/domain/profile/defaultAvatars.ts";
import type { Clock } from "@/domain/shared/ports.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

export interface AuthPolicyConfig {
  readonly siwsDomain: string;
  readonly publicBaseUrl: string;
  readonly challengeTtlSeconds: number;
  readonly refreshTokenTtlSeconds: number;
}

export interface SecurityAuditSink {
  onAuthFailure(reason: string): void;
  onRefreshTokenReuseDetected(walletId: string, familyId: string): void;
}

export interface WalletLifecycleHook {
  onWalletRegistered(publicKey: string): void;
  onWalletDeleted(publicKey: string): void;
}

export interface AuthUseCaseDependencies {
  readonly policy: AuthPolicyConfig;
  readonly clock: Clock;
  readonly nonceStore: ChallengeNonceStore;
  readonly revocationStore: AccessTokenRevocationStore;
  readonly walletRepository: AuthWalletRepository;
  readonly signatureVerifier: SignatureVerifier;
  readonly accessTokenService: AccessTokenService;
  readonly tokenMaterial: TokenMaterialGenerator;
  readonly auditSink: SecurityAuditSink;
  readonly walletLifecycleHook?: WalletLifecycleHook | undefined;
}

export interface SignedChallengeProof {
  readonly publicKey: string;
  readonly signature: string;
  readonly nonce: string;
}

export interface EstablishedAuthSession {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresInSeconds: number;
  readonly wallet: WalletSummary;
}

export interface LogoutCommand {
  readonly claims: AccessTokenClaims;
  readonly refreshToken: string;
}

export interface DeleteAccountCommand {
  readonly claims: AccessTokenClaims;
  readonly refreshToken: string;
}

async function consumeAndVerifyProof(
  deps: AuthUseCaseDependencies,
  proof: SignedChallengeProof,
): Promise<Result<StoredChallenge, AppError>> {
  const publicKey = proof.publicKey.trim();

  if (!deps.signatureVerifier.isValidPublicKey(publicKey)) {
    return err(AppError.validation("Invalid Solana public key."));
  }

  const consumed = await deps.nonceStore.consumeChallenge(proof.nonce.trim());

  if (!consumed.present) {
    deps.auditSink.onAuthFailure("nonce_missing_or_expired");

    return err(AppError.invalidNonce());
  }

  const challenge = consumed.value;

  if (challenge.publicKey !== publicKey) {
    deps.auditSink.onAuthFailure("nonce_public_key_mismatch");

    return err(AppError.invalidNonce("Challenge nonce does not match wallet public key."));
  }

  const expiresAtMs = Date.parse(challenge.expiresAtIso);

  if (Number.isNaN(expiresAtMs) || expiresAtMs <= deps.clock.nowMs()) {
    deps.auditSink.onAuthFailure("challenge_expired");

    return err(AppError.invalidNonce("Challenge has expired."));
  }

  const verified = await deps.signatureVerifier.verifyMessageSignature({
    publicKeyBase58: publicKey,
    messageText: challenge.message,
    signatureBase58: proof.signature.trim(),
  });

  if (!verified) {
    deps.auditSink.onAuthFailure("invalid_ed25519_signature");

    return err(AppError.unauthorized("Invalid wallet signature."));
  }

  return ok(challenge);
}

export class AuthApplicationService {
  readonly #deps: AuthUseCaseDependencies;

  constructor(deps: AuthUseCaseDependencies) {
    this.#deps = deps;
  }

  async requestChallenge(rawPublicKey: string): Promise<Result<StoredChallenge, AppError>> {
    const publicKey = rawPublicKey.trim();

    if (!this.#deps.signatureVerifier.isValidPublicKey(publicKey)) {
      return err(AppError.validation("Invalid Solana public key."));
    }

    const nowMs = this.#deps.clock.nowMs();
    const issuedAtIso = new Date(nowMs).toISOString();

    const expiresAtIso = new Date(
      nowMs + this.#deps.policy.challengeTtlSeconds * 1000,
    ).toISOString();

    const nonce = this.#deps.tokenMaterial.generateChallengeNonce();

    const message = this.#deps.tokenMaterial.formatChallengeMessage({
      domain: this.#deps.policy.siwsDomain,
      publicBaseUrl: this.#deps.policy.publicBaseUrl,
      publicKey,
      nonce,
      issuedAtIso,
      expiresAtIso,
    });

    const challenge: StoredChallenge = {
      nonce,
      publicKey,
      timestamp: nowMs,
      expiresAtIso,
      message,
    };

    await this.#deps.nonceStore.saveChallenge(
      challenge,
      this.#deps.policy.challengeTtlSeconds,
    );

    return ok(challenge);
  }

  async registerWallet(proof: SignedChallengeProof): Promise<Result<EstablishedAuthSession, AppError>> {
    const verifiedChallenge = await consumeAndVerifyProof(this.#deps, proof);

    if (!verifiedChallenge.ok) {
      return verifiedChallenge;
    }

    const publicKey = verifiedChallenge.value.publicKey;
    const rawRefreshToken = this.#deps.tokenMaterial.generateOpaqueRefreshToken();
    const refreshTokenHash = this.#deps.tokenMaterial.hashRefreshToken(rawRefreshToken);

    const sessionExpiresAt = new Date(
      this.#deps.clock.nowMs() + this.#deps.policy.refreshTokenTtlSeconds * 1000,
    );

    const wallet = await this.#deps.walletRepository.createWalletAndInitialSession({
      walletId: this.#deps.tokenMaterial.nextId(),
      publicKey,
      username: this.#deps.tokenMaterial.generateUsername(publicKey),
      avatarUrl: pickDefaultAvatarUrl(),
      referralCode: this.#deps.tokenMaterial.generateReferralCode(),
      sessionId: this.#deps.tokenMaterial.nextId(),
      familyId: this.#deps.tokenMaterial.nextId(),
      refreshTokenHash,
      sessionExpiresAt,
    });

    const issuedAccess = this.#deps.accessTokenService.issueAccessToken({
      walletId: wallet.id,
      publicKey: wallet.publicKey,
    });

    this.#deps.walletLifecycleHook?.onWalletRegistered(wallet.publicKey);

    return ok({
      accessToken: issuedAccess.accessToken,
      refreshToken: rawRefreshToken,
      expiresInSeconds: issuedAccess.expiresInSeconds,
      wallet,
    });
  }

  async verifyReturningWallet(
    proof: SignedChallengeProof,
  ): Promise<Result<EstablishedAuthSession, AppError>> {
    const verifiedChallenge = await consumeAndVerifyProof(this.#deps, proof);

    if (!verifiedChallenge.ok) {
      return verifiedChallenge;
    }

    const walletOption = await this.#deps.walletRepository.findWalletByPublicKey(
      verifiedChallenge.value.publicKey,
    );

    if (!walletOption.present) {
      return err(AppError.walletNotFound());
    }

    const wallet = walletOption.value;
    const rawRefreshToken = this.#deps.tokenMaterial.generateOpaqueRefreshToken();
    const refreshTokenHash = this.#deps.tokenMaterial.hashRefreshToken(rawRefreshToken);

    const sessionExpiresAt = new Date(
      this.#deps.clock.nowMs() + this.#deps.policy.refreshTokenTtlSeconds * 1000,
    );

    await this.#deps.walletRepository.createSessionForExistingWallet({
      sessionId: this.#deps.tokenMaterial.nextId(),
      walletId: wallet.id,
      familyId: this.#deps.tokenMaterial.nextId(),
      refreshTokenHash,
      sessionExpiresAt,
    });

    const issuedAccess = this.#deps.accessTokenService.issueAccessToken({
      walletId: wallet.id,
      publicKey: wallet.publicKey,
    });

    this.#deps.walletLifecycleHook?.onWalletRegistered(wallet.publicKey);

    return ok({
      accessToken: issuedAccess.accessToken,
      refreshToken: rawRefreshToken,
      expiresInSeconds: issuedAccess.expiresInSeconds,
      wallet,
    });
  }

  async refreshSession(rawRefreshToken: string): Promise<Result<EstablishedAuthSession, AppError>> {
    const trimmed = rawRefreshToken.trim();

    if (trimmed.length < 20) {
      return err(AppError.unauthorized("Invalid refresh token."));
    }

    const currentRefreshTokenHash = this.#deps.tokenMaterial.hashRefreshToken(trimmed);
    const nextRefreshToken = this.#deps.tokenMaterial.generateOpaqueRefreshToken();
    const nextRefreshTokenHash = this.#deps.tokenMaterial.hashRefreshToken(nextRefreshToken);
    const now = this.#deps.clock.nowDate();

    const nextExpiresAt = new Date(
      now.getTime() + this.#deps.policy.refreshTokenTtlSeconds * 1000,
    );

    const outcome = await this.#deps.walletRepository.rotateRefreshTokenSession({
      currentRefreshTokenHash,
      nextSessionId: this.#deps.tokenMaterial.nextId(),
      nextRefreshTokenHash,
      nextExpiresAt,
      now,
    });

    if (outcome.kind === "reuse_detected") {
      this.#deps.auditSink.onRefreshTokenReuseDetected(outcome.walletId, outcome.familyId);

      return err(AppError.unauthorized("Session has been revoked due to token replay."));
    }

    if (outcome.kind === "invalid_or_expired") {
      this.#deps.auditSink.onAuthFailure("invalid_or_expired_refresh_token");

      return err(AppError.unauthorized("Refresh token is invalid or expired."));
    }

    const issuedAccess = this.#deps.accessTokenService.issueAccessToken({
      walletId: outcome.wallet.id,
      publicKey: outcome.wallet.publicKey,
    });

    return ok({
      accessToken: issuedAccess.accessToken,
      refreshToken: nextRefreshToken,
      expiresInSeconds: issuedAccess.expiresInSeconds,
      wallet: outcome.wallet,
    });
  }

  async logout(command: LogoutCommand): Promise<Result<true, AppError>> {
    const nowSeconds = Math.floor(this.#deps.clock.nowMs() / 1000);
    const remainingAccessTtl = Math.max(1, command.claims.expiresAtSeconds - nowSeconds);

    await this.#deps.revocationStore.revokeTokenId(
      command.claims.tokenId,
      remainingAccessTtl,
    );

    const trimmedRefresh = command.refreshToken.trim();

    if (trimmedRefresh.length >= 20) {
      const refreshHash = this.#deps.tokenMaterial.hashRefreshToken(trimmedRefresh);

      await this.#deps.walletRepository.revokeSessionFamilyByRefreshTokenHash(
        command.claims.walletId,
        refreshHash,
        this.#deps.clock.nowDate(),
      );
    }

    return ok(true);
  }

  async deleteAccount(command: DeleteAccountCommand): Promise<Result<true, AppError>> {
    const trimmedRefresh = command.refreshToken.trim();

    if (trimmedRefresh.length < 20) {
      return err(AppError.validation("Refresh token is required to confirm account deletion."));
    }

    const refreshHash = this.#deps.tokenMaterial.hashRefreshToken(trimmedRefresh);

    const deleteOutcome = await this.#deps.walletRepository.deleteWalletAccount(
      command.claims.walletId,
      refreshHash,
      this.#deps.clock.nowDate(),
    );

    if (!deleteOutcome.ok) {
      return deleteOutcome;
    }

    const nowSeconds = Math.floor(this.#deps.clock.nowMs() / 1000);
    const remainingAccessTtl = Math.max(1, command.claims.expiresAtSeconds - nowSeconds);

    await this.#deps.revocationStore.revokeTokenId(
      command.claims.tokenId,
      remainingAccessTtl,
    );

    this.#deps.walletLifecycleHook?.onWalletDeleted(command.claims.publicKey);

    return ok(true);
  }
}
