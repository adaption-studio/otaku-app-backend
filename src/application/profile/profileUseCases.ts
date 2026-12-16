import type {
  AllowedAvatarContentType,
  AvatarObjectStorage,
  GamificationRankRecord,
  GamificationStatsRecord,
  LeaderboardEntryRecord,
  ProfileUpdatePatch,
  UserProfileRecord,
  UserProfileRepository,
} from "@/domain/profile/ports.ts";
import { normalizeAvatarUrl } from "@/domain/profile/defaultAvatars.ts";
import { isSupportedDisplayCurrency } from "@/domain/shared/currencies.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, some, type Result } from "@/shared/result.ts";

const USERNAME_PATTERN = /^[a-zA-Z0-9_]{3,14}$/u;

const MAX_AVATAR_BYTES = 5 * 1024 * 1024;

const AVATAR_PRESIGN_TTL_SECONDS = 120;

const ALLOWED_LANGUAGES = new Set([
  "en",
  "ar",
  "de",
  "es",
  "fr",
  "hi",
  "ko",
  "pt",
  "ru",
  "tr",
  "ur",
  "vi",
  "zh",
]);

const EXTENSION_BY_CONTENT_TYPE: Readonly<Record<AllowedAvatarContentType, string>> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

const SAFE_OBJECT_KEY_PATTERN = /^avatars\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.(jpg|png|webp)$/u;

export interface ProfileServiceDependencies {
  readonly profileRepository: UserProfileRepository;
  readonly avatarStorage: AvatarObjectStorage;
}

export interface PresignAvatarCommand {
  readonly walletId: string;
  readonly contentType: AllowedAvatarContentType;
  readonly contentLengthBytes: number;
}

export interface PresignedAvatarUpload {
  readonly uploadUrl: string;
  readonly objectKey: string;
  readonly publicUrl: string;
  readonly expiresInSeconds: number;
  readonly maxSizeBytes: number;
  readonly requiredContentType: AllowedAvatarContentType;
}

export interface ConfirmAvatarCommand {
  readonly walletId: string;
  readonly objectKey: string;
}

function withDefaultAvatar(profile: UserProfileRecord): UserProfileRecord {
  const raw = profile.avatarUrl.present ? profile.avatarUrl.value : undefined;
  const resolved = normalizeAvatarUrl(raw, profile.publicKey);

  if (profile.avatarUrl.present && profile.avatarUrl.value === resolved) {
    return profile;
  }

  return {
    ...profile,
    avatarUrl: some(resolved),
  };
}

export class ProfileApplicationService {
  readonly #profileRepository: UserProfileRepository;
  readonly #avatarStorage: AvatarObjectStorage;

  constructor(deps: ProfileServiceDependencies) {
    this.#profileRepository = deps.profileRepository;
    this.#avatarStorage = deps.avatarStorage;
  }

  async getProfile(walletId: string): Promise<Result<UserProfileRecord, AppError>> {
    const profile = await this.#profileRepository.findProfileByWalletId(walletId);

    if (!profile.present) {
      return err(AppError.notFound("Wallet profile not found."));
    }

    return ok(withDefaultAvatar(profile.value));
  }

  async checkUsernameAvailability(
    rawUsername: string,
    excludeWalletId?: string,
  ): Promise<Result<{ readonly username: string; readonly available: boolean }, AppError>> {
    const normalized = rawUsername.trim();

    if (!USERNAME_PATTERN.test(normalized)) {
      return err(
        AppError.validation(
          "Username must be 3 to 14 characters using only letters, numbers, and underscores.",
        ),
      );
    }

    const available = await this.#profileRepository.isUsernameAvailable(normalized, excludeWalletId);

    return ok({ username: normalized, available });
  }

  async updateProfile(patch: ProfileUpdatePatch): Promise<Result<UserProfileRecord, AppError>> {
    if (patch.username !== undefined) {
      const normalized = patch.username.trim();

      if (!USERNAME_PATTERN.test(normalized)) {
        return err(
          AppError.validation(
            "Username must be 3 to 14 characters using only letters, numbers, and underscores.",
          ),
        );
      }

      const available = await this.#profileRepository.isUsernameAvailable(normalized, patch.walletId);

      if (!available) {
        return err(AppError.conflict("Username is already taken."));
      }
    }

    if (patch.language !== undefined && !ALLOWED_LANGUAGES.has(patch.language.toLowerCase())) {
      return err(AppError.validation("Unsupported language code."));
    }

    if (patch.currency !== undefined && !isSupportedDisplayCurrency(patch.currency)) {
      return err(AppError.validation("Unsupported display currency."));
    }

    const updated = await this.#profileRepository.updateProfile({
      ...patch,
      username: patch.username?.trim(),
      language: patch.language?.toLowerCase(),
      currency: patch.currency?.toUpperCase(),
    });

    if (!updated.ok) {
      return updated;
    }

    return ok(withDefaultAvatar(updated.value));
  }

  presignAvatarUpload(command: PresignAvatarCommand): Result<PresignedAvatarUpload, AppError> {
    if (
      !Number.isInteger(command.contentLengthBytes) ||
      command.contentLengthBytes <= 0 ||
      command.contentLengthBytes > MAX_AVATAR_BYTES
    ) {
      return err(
        AppError.validation(`Avatar file size must be between 1 byte and ${MAX_AVATAR_BYTES} bytes.`),
      );
    }

    const extension = EXTENSION_BY_CONTENT_TYPE[command.contentType];
    const objectKey = `avatars/${command.walletId}/${Bun.randomUUIDv7()}.${extension}`;

    const uploadUrl = this.#avatarStorage.presignUploadUrl({
      objectKey,
      contentType: command.contentType,
      expiresInSeconds: AVATAR_PRESIGN_TTL_SECONDS,
    });

    return ok({
      uploadUrl,
      objectKey,
      publicUrl: this.#avatarStorage.buildPublicUrl(objectKey),
      expiresInSeconds: AVATAR_PRESIGN_TTL_SECONDS,
      maxSizeBytes: MAX_AVATAR_BYTES,
      requiredContentType: command.contentType,
    });
  }

  async confirmAvatarUpload(command: ConfirmAvatarCommand): Promise<Result<UserProfileRecord, AppError>> {
    const ownedPrefix = `avatars/${command.walletId}/`;

    if (
      !command.objectKey.startsWith(ownedPrefix) ||
      !SAFE_OBJECT_KEY_PATTERN.test(command.objectKey)
    ) {
      return err(AppError.forbidden("Avatar object key does not belong to the authenticated wallet."));
    }

    const metadata = await this.#avatarStorage.inspectUploadedObject(command.objectKey);

    if (!metadata.exists) {
      return err(AppError.notFound("Uploaded avatar object was not found in storage."));
    }

    if (metadata.sizeBytes <= 0 || metadata.sizeBytes > MAX_AVATAR_BYTES) {
      await this.#avatarStorage.deleteObject(command.objectKey);

      return err(
        AppError.validation(
          `Uploaded avatar exceeded maximum allowed size of ${MAX_AVATAR_BYTES} bytes and was removed.`,
        ),
      );
    }

    const previousProfile = await this.#profileRepository.findProfileByWalletId(command.walletId);
    const nextPublicUrl = this.#avatarStorage.buildPublicUrl(command.objectKey);

    const updatedResult = await this.#profileRepository.updateAvatarUrl(
      command.walletId,
      nextPublicUrl,
    );

    if (!updatedResult.ok) {
      return updatedResult;
    }

    if (previousProfile.present && previousProfile.value.avatarUrl.present) {
      const previousKey = this.#avatarStorage.extractOwnedObjectKey(
        previousProfile.value.avatarUrl.value,
        command.walletId,
      );

      if (previousKey.present && previousKey.value !== command.objectKey) {
        await this.#avatarStorage.deleteObject(previousKey.value);
      }
    }

    return updatedResult;
  }

  async getGamificationStats(walletId: string): Promise<Result<GamificationStatsRecord, AppError>> {
    const stats = await this.#profileRepository.getGamificationStats(walletId);

    if (!stats.present) {
      return err(AppError.notFound("Gamification stats not found for wallet."));
    }

    return ok(stats.value);
  }

  async getGamificationRank(walletId: string): Promise<Result<GamificationRankRecord, AppError>> {
    const rank = await this.#profileRepository.getGamificationRank(walletId);

    if (!rank.present) {
      return err(AppError.notFound("Gamification rank not found for wallet."));
    }

    return ok(rank.value);
  }

  async getLeaderboard(limit: number): Promise<readonly LeaderboardEntryRecord[]> {
    const bounded = Math.max(1, Math.min(100, Math.trunc(limit)));

    return await this.#profileRepository.getLeaderboard(bounded);
  }
}
