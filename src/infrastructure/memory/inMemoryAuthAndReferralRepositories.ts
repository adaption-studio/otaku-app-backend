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
  BalanceHistoryPointRecord,
  BalanceSnapshotRepository,
  HeliusWebhookShardRecord,
  WebhookAddressRegistryRepository,
} from "@/domain/portfolio/ports.ts";
import type {
  GamificationRankRecord,
  GamificationStatsRecord,
  LeaderboardEntryRecord,
  ProfileUpdatePatch,
  UserProfileRecord,
  UserProfileRepository,
} from "@/domain/profile/ports.ts";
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

interface MemoryProfilePreferences {
  language: string;
  currency: string;
  transactionAlerts: boolean;
  marketAlerts: boolean;
  securityAlerts: boolean;
  updatedAtIso: string;
}

export class InMemoryWalletAndReferralStore
  implements
    AuthWalletRepository,
    ReferralRepository,
    UserProfileRepository,
    BalanceSnapshotRepository,
    WebhookAddressRegistryRepository
{
  readonly #walletsById = new Map<string, WalletSummary>();
  readonly #profilePrefsByWallet = new Map<string, MemoryProfilePreferences>();
  readonly #walletIdByPubkey = new Map<string, string>();
  readonly #sessionsByHash = new Map<string, MemorySessionRecord>();
  readonly #attributionsByReferred = new Map<string, MemoryAttributionRecord>();
  readonly #referralPointsByWallet = new Map<string, number>();
  readonly #snapshotsByWallet = new Map<string, BalanceHistoryPointRecord[]>();
  readonly #webhookShards = new Map<number, HeliusWebhookShardRecord>();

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
      avatarUrl: some(command.avatarUrl),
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

  #getOrDefaultPrefs(walletId: string): MemoryProfilePreferences {
    const existing = this.#profilePrefsByWallet.get(walletId);

    if (existing !== undefined) {
      return existing;
    }

    const defaults: MemoryProfilePreferences = {
      language: "en",
      currency: "USD",
      transactionAlerts: true,
      marketAlerts: true,
      securityAlerts: true,
      updatedAtIso: new Date().toISOString(),
    };

    this.#profilePrefsByWallet.set(walletId, defaults);

    return defaults;
  }

  async findProfileByWalletId(walletId: string): Promise<Option<UserProfileRecord>> {
    const wallet = this.#walletsById.get(walletId);

    if (wallet === undefined) {
      return none();
    }

    const prefs = this.#getOrDefaultPrefs(walletId);

    return some({
      walletId: wallet.id,
      publicKey: wallet.publicKey,
      username: wallet.username,
      displayName: wallet.displayName,
      avatarUrl: wallet.avatarUrl,
      language: prefs.language,
      currency: prefs.currency,
      transactionAlerts: prefs.transactionAlerts,
      marketAlerts: prefs.marketAlerts,
      securityAlerts: prefs.securityAlerts,
      updatedAtIso: prefs.updatedAtIso,
    });
  }

  async isUsernameAvailable(username: string, excludeWalletId?: string): Promise<boolean> {
    const targetLower = username.toLowerCase();

    for (const wallet of this.#walletsById.values()) {
      if (wallet.id !== excludeWalletId && wallet.username.toLowerCase() === targetLower) {
        return false;
      }
    }

    return true;
  }

  async updateProfile(patch: ProfileUpdatePatch): Promise<Result<UserProfileRecord, AppError>> {
    const wallet = this.#walletsById.get(patch.walletId);

    if (wallet === undefined) {
      return err(AppError.notFound("Wallet profile not found."));
    }

    if (
      patch.username !== undefined &&
      !(await this.isUsernameAvailable(patch.username, patch.walletId))
    ) {
      return err(AppError.conflict("Username is already taken."));
    }

    const nextWallet: WalletSummary = {
      ...wallet,
      username: patch.username ?? wallet.username,
      displayName: patch.displayName ?? wallet.displayName,
    };

    this.#walletsById.set(patch.walletId, nextWallet);

    const prefs = this.#getOrDefaultPrefs(patch.walletId);

    const updatedPrefs: MemoryProfilePreferences = {
      language: patch.language ?? prefs.language,
      currency: patch.currency ?? prefs.currency,
      transactionAlerts: patch.transactionAlerts ?? prefs.transactionAlerts,
      marketAlerts: patch.marketAlerts ?? prefs.marketAlerts,
      securityAlerts: patch.securityAlerts ?? prefs.securityAlerts,
      updatedAtIso: new Date().toISOString(),
    };

    this.#profilePrefsByWallet.set(patch.walletId, updatedPrefs);

    return ok({
      walletId: nextWallet.id,
      publicKey: nextWallet.publicKey,
      username: nextWallet.username,
      displayName: nextWallet.displayName,
      avatarUrl: nextWallet.avatarUrl,
      language: updatedPrefs.language,
      currency: updatedPrefs.currency,
      transactionAlerts: updatedPrefs.transactionAlerts,
      marketAlerts: updatedPrefs.marketAlerts,
      securityAlerts: updatedPrefs.securityAlerts,
      updatedAtIso: updatedPrefs.updatedAtIso,
    });
  }

  async updateAvatarUrl(
    walletId: string,
    avatarUrl: string,
  ): Promise<Result<UserProfileRecord, AppError>> {
    const wallet = this.#walletsById.get(walletId);

    if (wallet === undefined) {
      return err(AppError.notFound("Wallet profile not found."));
    }

    this.#walletsById.set(walletId, { ...wallet, avatarUrl: some(avatarUrl) });
    const prefs = this.#getOrDefaultPrefs(walletId);
    prefs.updatedAtIso = new Date().toISOString();

    const refreshed = await this.findProfileByWalletId(walletId);

    if (!refreshed.present) {
      return err(AppError.notFound("Wallet profile not found."));
    }

    return ok(refreshed.value);
  }

  #sortedPointRankings(): readonly { readonly wallet: WalletSummary; readonly points: number }[] {
    const entries: { readonly wallet: WalletSummary; readonly points: number }[] = [];

    for (const wallet of this.#walletsById.values()) {
      entries.push({
        wallet,
        points: this.#referralPointsByWallet.get(wallet.id) ?? 0,
      });
    }

    entries.sort((left, right) => {
      if (right.points !== left.points) {
        return right.points - left.points;
      }

      return left.wallet.id.localeCompare(right.wallet.id);
    });

    return entries;
  }

  async getGamificationStats(walletId: string): Promise<Option<GamificationStatsRecord>> {
    const rankings = this.#sortedPointRankings();
    const index = rankings.findIndex((entry) => entry.wallet.id === walletId);

    if (index === -1) {
      return none();
    }

    const target = rankings[index];

    if (target === undefined) {
      return none();
    }

    return some({
      totalPoints: target.points,
      totalTransactions: 0,
      rank: index + 1,
      tier: target.points >= 500 ? "explorer" : "newcomer",
      transactionBreakdown: {},
      lastUpdatedMs: Date.now(),
    });
  }

  async getGamificationRank(walletId: string): Promise<Option<GamificationRankRecord>> {
    const rankings = this.#sortedPointRankings();
    const index = rankings.findIndex((entry) => entry.wallet.id === walletId);

    if (index === -1) {
      return none();
    }

    return some({
      rank: index + 1,
      totalUsers: rankings.length,
    });
  }

  async getLeaderboard(limit: number): Promise<readonly LeaderboardEntryRecord[]> {
    const rankings = this.#sortedPointRankings().slice(0, limit);
    const result: LeaderboardEntryRecord[] = [];

    for (let index = 0; index < rankings.length; index += 1) {
      const entry = rankings[index];

      if (entry === undefined) {
        continue;
      }

      result.push({
        rank: index + 1,
        username: entry.wallet.username,
        avatarUrl: entry.wallet.avatarUrl,
        totalPoints: entry.points,
        tier: entry.points >= 500 ? "explorer" : "newcomer",
      });
    }

    return result;
  }

  async recordSnapshot(input: {
    readonly id: string;
    readonly walletId: string;
    readonly usdValue: number;
    readonly recordedAt: Date;
  }): Promise<void> {
    const current = this.#snapshotsByWallet.get(input.walletId) ?? [];

    current.push({
      timestamp: input.recordedAt.getTime(),
      usdValue: Number(input.usdValue.toFixed(2)),
    });
    this.#snapshotsByWallet.set(input.walletId, current);
  }

  async listSnapshotsSince(
    walletId: string,
    since: Date,
  ): Promise<readonly BalanceHistoryPointRecord[]> {
    const current = this.#snapshotsByWallet.get(walletId) ?? [];
    const sinceMs = since.getTime();
    const filtered: BalanceHistoryPointRecord[] = [];

    for (const point of current) {
      if (point.timestamp >= sinceMs) {
        filtered.push(point);
      }
    }

    return filtered;
  }

  async listAllWalletPublicKeys(): Promise<readonly string[]> {
    const keys: string[] = [];

    for (const wallet of this.#walletsById.values()) {
      keys.push(wallet.publicKey);
    }

    return keys;
  }

  async findWalletIdByPublicKey(publicKey: string): Promise<Option<string>> {
    const found = this.#walletIdByPubkey.get(publicKey);

    return found === undefined ? none() : some(found);
  }

  async listWebhookShards(): Promise<readonly HeliusWebhookShardRecord[]> {
    return [...this.#webhookShards.values()].sort((a, b) => a.shardIndex - b.shardIndex);
  }

  async upsertWebhookShard(shard: HeliusWebhookShardRecord): Promise<void> {
    this.#webhookShards.set(shard.shardIndex, shard);
  }

  async deleteWebhookShard(shardIndex: number): Promise<void> {
    this.#webhookShards.delete(shardIndex);
  }
}
