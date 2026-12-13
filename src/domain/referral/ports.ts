import type { AppError } from "@/shared/errors.ts";
import type { Option, Result } from "@/shared/result.ts";

export interface ReferrerSummary {
  readonly walletId: string;
  readonly referralCode: string;
  readonly publicKey: string;
}

export interface ReferralSelfStats {
  readonly referralCode: string;
  readonly totalReferrals: number;
  readonly earnedPoints: number;
  readonly referredBy: Option<ReferrerSummary>;
}

export interface ApplyReferralCommand {
  readonly referredWalletId: string;
  readonly referralCode: string;
  readonly referrerBonusPoints: number;
  readonly referredBonusPoints: number;
}

export interface ApplyReferralOutcome {
  readonly referrer: ReferrerSummary;
  readonly alreadyAppliedSameReferrer: boolean;
}

export interface ReferralRepository {
  findReferrerByCode(code: string): Promise<Option<ReferrerSummary>>;
  applyReferralAttribution(command: ApplyReferralCommand): Promise<Result<ApplyReferralOutcome, AppError>>;
  getReferralSelfStats(walletId: string): Promise<Option<ReferralSelfStats>>;
}
