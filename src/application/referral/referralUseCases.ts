import type {
  ApplyReferralOutcome,
  ReferralRepository,
  ReferralSelfStats,
  ReferrerSummary,
} from "@/domain/referral/ports.ts";
import type { KeyValueCache } from "@/domain/shared/ports.ts";
import { AppError } from "@/shared/errors.ts";
import { err, ok, type Result } from "@/shared/result.ts";

const REFERRAL_CODE_PATTERN = /^[A-Z0-9]{6,20}$/u;

const REFERRER_BONUS_POINTS = 250;

const REFERRED_BONUS_POINTS = 100;

const VALIDATE_CACHE_TTL_SECONDS = 300;

export interface ReferralUseCaseDependencies {
  readonly referralRepository: ReferralRepository;
  readonly cache: KeyValueCache;
}

export class ReferralApplicationService {
  readonly #deps: ReferralUseCaseDependencies;

  constructor(deps: ReferralUseCaseDependencies) {
    this.#deps = deps;
  }

  async validateCode(rawCode: string): Promise<Result<ReferrerSummary, AppError>> {
    const normalized = rawCode.trim().toUpperCase();

    if (!REFERRAL_CODE_PATTERN.test(normalized)) {
      return err(AppError.validation("Validation Error"));
    }

    const cacheKey = `referral:code:${normalized}`;
    const cached = await this.#deps.cache.readString(cacheKey);

    if (cached.present) {
      const parts = cached.value.split("|");
      const walletId = parts[0] ?? "";
      const referralCode = parts[1] ?? "";
      const publicKey = parts[2] ?? "";

      if (walletId.length > 0 && referralCode.length > 0 && publicKey.length > 0) {
        return ok({ walletId, referralCode, publicKey });
      }
    }

    const referrerOption = await this.#deps.referralRepository.findReferrerByCode(normalized);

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

    await this.#deps.cache.writeString({
      key: cacheKey,
      value: `${referrer.walletId}|${referrer.referralCode}|${referrer.publicKey}`,
      ttlSeconds: VALIDATE_CACHE_TTL_SECONDS,
    });

    return ok(referrer);
  }

  async registerReferral(
    referredWalletId: string,
    rawCode: string,
  ): Promise<Result<ApplyReferralOutcome, AppError>> {
    const normalized = rawCode.trim().toUpperCase();

    if (!REFERRAL_CODE_PATTERN.test(normalized)) {
      return err(AppError.validation("Enter a valid referral code."));
    }

    const outcome = await this.#deps.referralRepository.applyReferralAttribution({
      referredWalletId,
      referralCode: normalized,
      referrerBonusPoints: REFERRER_BONUS_POINTS,
      referredBonusPoints: REFERRED_BONUS_POINTS,
    });

    if (outcome.ok) {
      await this.#deps.cache.remove(`referral:me:${referredWalletId}`);
      await this.#deps.cache.remove(`referral:me:${outcome.value.referrer.walletId}`);
    }

    return outcome;
  }

  async getMyStats(walletId: string): Promise<Result<ReferralSelfStats, AppError>> {
    const statsOption = await this.#deps.referralRepository.getReferralSelfStats(walletId);

    if (!statsOption.present) {
      return err(AppError.notFound("Wallet profile not found."));
    }

    return ok(statsOption.value);
  }
}
