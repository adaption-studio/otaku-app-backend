import type {
  AccessTokenRevocationStore,
  AuthWalletRepository,
  ChallengeNonceStore,
  CreateAuthSessionCommand,
  CreateWalletWithSessionCommand,
  RotateAuthSessionCommand,
  RotateSessionOutcome,
  StoredChallenge,
  WalletSummary,
} from "@/domain/auth/ports.ts";
import type {
  ApplyReferralCommand,
  ApplyReferralOutcome,
  ReferralRepository,
  ReferralSelfStats,
  ReferrerSummary,
} from "@/domain/referral/ports.ts";
import type { Clock } from "@/domain/shared/ports.ts";
import { AppError } from "@/shared/errors.ts";
import { err, none, ok, some, type Option, type Result } from "@/shared/result.ts";

export class InMemoryChallengeNonceStore implements ChallengeNonceStore {
  readonly #clock: Clock;
  readonly #challenges = new Map<string, { challenge: StoredChallenge; expiresAtMs: number }>();

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  async saveChallenge(challenge: StoredChallenge, ttlSeconds: number): Promise<void> {
    this.#challenges.set(challenge.nonce, {
      challenge,
      expiresAtMs: this.#clock.nowMs() + ttlSeconds * 1000,
    });
  }

  async consumeChallenge(nonce: string): Promise<Option<StoredChallenge>> {
    const entry = this.#challenges.get(nonce);

    this.#challenges.delete(nonce);

    if (entry === undefined || entry.expiresAtMs <= this.#clock.nowMs()) {
      return none();
    }

    return some(entry.challenge);
  }
}

export class InMemoryAccessTokenRevocationStore implements AccessTokenRevocationStore {
  readonly #clock: Clock;
  readonly #revoked = new Map<string, number>();

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  async revokeTokenId(tokenId: string, ttlSeconds: number): Promise<void> {
    if (ttlSeconds <= 0) {
      return;
    }

    this.#revoked.set(tokenId, this.#clock.nowMs() + ttlSeconds * 1000);
  }

  async isTokenRevoked(tokenId: string): Promise<boolean> {
    const expiresAtMs = this.#revoked.get(tokenId);

    if (expiresAtMs === undefined) {
      return false;
    }

    if (expiresAtMs <= this.#clock.nowMs()) {
      this.#revoked.delete(tokenId);

      return false;
    }

    return true;
  }
}

interface MemorySessionRecord {
  readonly id: string;
  readonly walletId: string;
  readonly familyId: string;
  readonly refreshTokenHash: string;
  replacedBySessionId: string | null;
  revokedAt: Date | null;
  readonly expiresAt: Date;
}

interface MemoryAttributionRecord {
  readonly referredWalletId: string;
  readonly referrerWalletId: string;
  readonly referralCode: string;
}

export class InMemoryWalletAndReferralStore implements AuthWalletRepository, ReferralRepository {
  readonly #walletsById = new Map<string, WalletSummary>();
  readonly #walletIdByPubkey = new Map<string, string>();
  readonly #sessionsByHash = new Map<string, MemorySessionRecord>();
  readonly #attributionsByReferred = new Map<string, MemoryAttributionRecord>();
  readonly #referralPointsByWallet = new Map<string, number>();

  async findWalletByPublicKey(publicKey: string): Promise<Option<WalletSummary>> {
    const walletId = this.#walletIdByPubkey.get(publicKey);

    if (walletId === undefined) {
      return none();
    }

    const wallet = this.#walletsById.get(walletId);

    return wallet === undefined ? none() : some(wallet);
  }

  async createWalletAndInitialSession(
    command: CreateWalletWithSessionCommand,
  ): Promise<WalletSummary> {
    const existingId = this.#walletIdByPubkey.get(command.publicKey);
    const existingWallet = existingId === undefined ? undefined : this.#walletsById.get(existingId);

    if (existingWallet !== undefined) {
      this.#sessionsByHash.set(command.refreshTokenHash, {
        id: command.sessionId,
        walletId: existingWallet.id,
        familyId: command.familyId,
        refreshTokenHash: command.refreshTokenHash,
        replacedBySessionId: null,
        revokedAt: null,
        expiresAt: command.sessionExpiresAt,
      });

      return existingWallet;
    }

    const wallet: WalletSummary = {
      id: command.walletId,
      publicKey: command.publicKey,
      referralCode: command.referralCode,
      username: command.username,
      displayName: none(),
      avatarUrl: none(),
    };

    this.#walletsById.set(wallet.id, wallet);
    this.#walletIdByPubkey.set(wallet.publicKey, wallet.id);

    this.#sessionsByHash.set(command.refreshTokenHash, {
      id: command.sessionId,
      walletId: wallet.id,
      familyId: command.familyId,
      refreshTokenHash: command.refreshTokenHash,
      replacedBySessionId: null,
      revokedAt: null,
      expiresAt: command.sessionExpiresAt,
    });

    return wallet;
  }

  async createSessionForExistingWallet(command: CreateAuthSessionCommand): Promise<void> {
    this.#sessionsByHash.set(command.refreshTokenHash, {
      id: command.sessionId,
      walletId: command.walletId,
      familyId: command.familyId,
      refreshTokenHash: command.refreshTokenHash,
      replacedBySessionId: null,
      revokedAt: null,
      expiresAt: command.sessionExpiresAt,
    });
  }

  async rotateRefreshTokenSession(command: RotateAuthSessionCommand): Promise<RotateSessionOutcome> {
    const session = this.#sessionsByHash.get(command.currentRefreshTokenHash);

    if (session === undefined) {
      return { kind: "invalid_or_expired" };
    }

    if (session.replacedBySessionId !== null) {
      for (const candidate of this.#sessionsByHash.values()) {
        if (candidate.familyId === session.familyId && candidate.revokedAt === null) {
          candidate.revokedAt = command.now;
        }
      }

      return {
        kind: "reuse_detected",
        walletId: session.walletId,
        familyId: session.familyId,
      };
    }

    if (session.revokedAt !== null || session.expiresAt.getTime() <= command.now.getTime()) {
      return { kind: "invalid_or_expired" };
    }

    const wallet = this.#walletsById.get(session.walletId);

    if (wallet === undefined) {
      return { kind: "invalid_or_expired" };
    }

    session.replacedBySessionId = command.nextSessionId;
    session.revokedAt = command.now;

    this.#sessionsByHash.set(command.nextRefreshTokenHash, {
      id: command.nextSessionId,
      walletId: wallet.id,
      familyId: session.familyId,
      refreshTokenHash: command.nextRefreshTokenHash,
      replacedBySessionId: null,
      revokedAt: null,
      expiresAt: command.nextExpiresAt,
    });

    return {
      kind: "rotated",
      wallet,
    };
  }

  async revokeSessionFamilyByRefreshTokenHash(
    walletId: string,
    refreshTokenHash: string,
    now: Date,
  ): Promise<boolean> {
    const target = this.#sessionsByHash.get(refreshTokenHash);

    if (target === undefined || target.walletId !== walletId) {
      return false;
    }

    let revokedAny = false;

    for (const session of this.#sessionsByHash.values()) {
      if (session.familyId === target.familyId && session.revokedAt === null) {
        session.revokedAt = now;
        revokedAny = true;
      }
    }

    return revokedAny;
  }

  async deleteWalletAccount(
    walletId: string,
    refreshTokenHash: string,
    now: Date,
  ): Promise<Result<true, AppError>> {
    const session = this.#sessionsByHash.get(refreshTokenHash);

    if (
      session === undefined ||
      session.walletId !== walletId ||
      session.revokedAt !== null ||
      session.expiresAt.getTime() <= now.getTime()
    ) {
      return err(AppError.unauthorized("Valid active refresh token is required to delete account."));
    }

    const wallet = this.#walletsById.get(walletId);

    if (wallet !== undefined) {
      this.#walletIdByPubkey.delete(wallet.publicKey);
      this.#walletsById.delete(walletId);
    }

    for (const [hash, record] of this.#sessionsByHash.entries()) {
      if (record.walletId === walletId) {
        this.#sessionsByHash.delete(hash);
      }
    }

    this.#attributionsByReferred.delete(walletId);

    for (const [referredId, attr] of this.#attributionsByReferred.entries()) {
      if (attr.referrerWalletId === walletId) {
        this.#attributionsByReferred.delete(referredId);
      }
    }

    this.#referralPointsByWallet.delete(walletId);

    return ok(true);
  }

  async findReferrerByCode(code: string): Promise<Option<ReferrerSummary>> {
    const normalized = code.trim().toUpperCase();

    for (const wallet of this.#walletsById.values()) {
      if (wallet.referralCode.toUpperCase() === normalized) {
        return some({
          walletId: wallet.id,
          referralCode: wallet.referralCode,
          publicKey: wallet.publicKey,
        });
      }
    }

    return none();
  }

  async applyReferralAttribution(
    command: ApplyReferralCommand,
  ): Promise<Result<ApplyReferralOutcome, AppError>> {
    const referrerOption = await this.findReferrerByCode(command.referralCode);

    if (!referrerOption.present) {
      return err(
        new AppError({
          code: "INVALID_CODE",
          httpStatus: 404,
          publicMessage: "Invalid referral code",
        }),
      );
    }

    const referrer = referrerOption.value;

    if (referrer.walletId === command.referredWalletId) {
      return err(AppError.validation("You cannot apply your own referral code."));
    }

    const existing = this.#attributionsByReferred.get(command.referredWalletId);

    if (existing !== undefined) {
      if (existing.referrerWalletId === referrer.walletId) {
        return ok({
          referrer,
          alreadyAppliedSameReferrer: true,
        });
      }

      return err(AppError.conflict("A referral code has already been registered for this wallet."));
    }

    this.#attributionsByReferred.set(command.referredWalletId, {
      referredWalletId: command.referredWalletId,
      referrerWalletId: referrer.walletId,
      referralCode: referrer.referralCode,
    });

    const currentReferrerPts = this.#referralPointsByWallet.get(referrer.walletId) ?? 0;
    const currentReferredPts = this.#referralPointsByWallet.get(command.referredWalletId) ?? 0;

    this.#referralPointsByWallet.set(
      referrer.walletId,
      currentReferrerPts + command.referrerBonusPoints,
    );
    this.#referralPointsByWallet.set(
      command.referredWalletId,
      currentReferredPts + command.referredBonusPoints,
    );

    return ok({
      referrer,
      alreadyAppliedSameReferrer: false,
    });
  }

  async getReferralSelfStats(walletId: string): Promise<Option<ReferralSelfStats>> {
    const wallet = this.#walletsById.get(walletId);

    if (wallet === undefined) {
      return none();
    }

    let totalReferrals = 0;

    for (const attr of this.#attributionsByReferred.values()) {
      if (attr.referrerWalletId === walletId) {
        totalReferrals += 1;
      }
    }

    const myAttr = this.#attributionsByReferred.get(walletId);

    const referrerWallet = myAttr === undefined
      ? undefined
      : this.#walletsById.get(myAttr.referrerWalletId);

    const referredBy: Option<ReferrerSummary> = referrerWallet === undefined
      ? none()
      : some({
          walletId: referrerWallet.id,
          referralCode: referrerWallet.referralCode,
          publicKey: referrerWallet.publicKey,
        });

    return some({
      referralCode: wallet.referralCode,
      totalReferrals,
      earnedPoints: this.#referralPointsByWallet.get(walletId) ?? 0,
      referredBy,
    });
  }
}
