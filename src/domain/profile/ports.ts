import type { AppError } from "@/shared/errors.ts";
import type { Option, Result } from "@/shared/result.ts";

export type AllowedAvatarContentType = "image/jpeg" | "image/png" | "image/webp";

export interface UserProfileRecord {
  readonly walletId: string;
  readonly publicKey: string;
  readonly username: string;
  readonly displayName: Option<string>;
  readonly avatarUrl: Option<string>;
  readonly language: string;
  readonly currency: string;
  readonly transactionAlerts: boolean;
  readonly marketAlerts: boolean;
  readonly securityAlerts: boolean;
  readonly updatedAtIso: string;
}

export interface ProfileUpdatePatch {
  readonly walletId: string;
  readonly username?: string | undefined;
  readonly displayName?: Option<string> | undefined;
  readonly language?: string | undefined;
  readonly currency?: string | undefined;
  readonly transactionAlerts?: boolean | undefined;
  readonly marketAlerts?: boolean | undefined;
  readonly securityAlerts?: boolean | undefined;
}

export interface GamificationStatsRecord {
  readonly totalPoints: number;
  readonly totalTransactions: number;
  readonly rank: number;
  readonly tier: string;
  readonly transactionBreakdown: Readonly<Record<string, number>>;
  readonly lastUpdatedMs: number;
}

export interface GamificationRankRecord {
  readonly rank: number;
  readonly totalUsers: number;
}

export interface LeaderboardEntryRecord {
  readonly rank: number;
  readonly username: string;
  readonly avatarUrl: Option<string>;
  readonly totalPoints: number;
  readonly tier: string;
}

export interface UserProfileRepository {
  findProfileByWalletId(walletId: string): Promise<Option<UserProfileRecord>>;
  isUsernameAvailable(username: string, excludeWalletId?: string): Promise<boolean>;
  updateProfile(patch: ProfileUpdatePatch): Promise<Result<UserProfileRecord, AppError>>;
  updateAvatarUrl(walletId: string, avatarUrl: string): Promise<Result<UserProfileRecord, AppError>>;
  getGamificationStats(walletId: string): Promise<Option<GamificationStatsRecord>>;
  getGamificationRank(walletId: string): Promise<Option<GamificationRankRecord>>;
  getLeaderboard(limit: number): Promise<readonly LeaderboardEntryRecord[]>;
}

export interface AvatarPresignRequest {
  readonly objectKey: string;
  readonly contentType: AllowedAvatarContentType;
  readonly expiresInSeconds: number;
}

export interface UploadedAvatarMetadata {
  readonly exists: boolean;
  readonly sizeBytes: number;
}

export interface AvatarObjectStorage {
  presignUploadUrl(request: AvatarPresignRequest): string;
  inspectUploadedObject(objectKey: string): Promise<UploadedAvatarMetadata>;
  deleteObject(objectKey: string): Promise<void>;
  buildPublicUrl(objectKey: string): string;
  extractOwnedObjectKey(publicUrl: string, walletId: string): Option<string>;
}
