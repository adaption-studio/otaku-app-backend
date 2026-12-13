import type { SQL } from "bun";
import { z } from "zod";

import type {
  ApplyReferralCommand,
  ApplyReferralOutcome,
  ReferralRepository,
  ReferralSelfStats,
  ReferrerSummary,
} from "@/domain/referral/ports.ts";
import { AppError } from "@/shared/errors.ts";
import { err, none, ok, some, type Option, type Result } from "@/shared/result.ts";

const referrerRowSchema = z.object({
  id: z.string(),
  referral_code: z.string(),
  public_key: z.string(),
});

const referrerRowsSchema = z.array(referrerRowSchema);

const existingAttributionRowsSchema = z.array(
  z.object({
    referrer_wallet_id: z.string(),
  }),
);

const statsRowSchema = z.array(
  z.object({
    referral_code: z.string(),
    total_referrals: z.coerce.number(),
    earned_points: z.coerce.number(),
    referrer_id: z.string().nullable(),
    referrer_code: z.string().nullable(),
    referrer_public_key: z.string().nullable(),
  }),
);

function mapReferrer(row: z.infer<typeof referrerRowSchema>): ReferrerSummary {
  return {
    walletId: row.id,
    referralCode: row.referral_code,
    publicKey: row.public_key,
  };
}

export class PostgresReferralRepository implements ReferralRepository {
  readonly #sql: SQL;

  constructor(sql: SQL) {
    this.#sql = sql;
  }

  async findReferrerByCode(code: string): Promise<Option<ReferrerSummary>> {
    const normalized = code.trim().toUpperCase();

    const rows = referrerRowsSchema.parse(
      await this.#sql`
        SELECT id, referral_code, public_key
        FROM wallets
        WHERE upper(referral_code) = ${normalized}
        LIMIT 1
      `,
    );

    const first = rows[0];

    if (first === undefined) {
      return none();
    }

    return some(mapReferrer(first));
  }

  async applyReferralAttribution(
    command: ApplyReferralCommand,
  ): Promise<Result<ApplyReferralOutcome, AppError>> {
    const normalized = command.referralCode.trim().toUpperCase();

    return await this.#sql.begin(async (tx) => {
      const referrerRows = referrerRowsSchema.parse(
        await tx`
          SELECT id, referral_code, public_key
          FROM wallets
          WHERE upper(referral_code) = ${normalized}
          LIMIT 1
        `,
      );

      const referrerRow = referrerRows[0];

      if (referrerRow === undefined) {
        return err(
          new AppError({
            code: "INVALID_CODE",
            httpStatus: 404,
            publicMessage: "Invalid referral code",
          }),
        );
      }

      if (referrerRow.id === command.referredWalletId) {
        return err(AppError.validation("You cannot apply your own referral code."));
      }

      const existingRows = existingAttributionRowsSchema.parse(
        await tx`
          SELECT referrer_wallet_id
          FROM referral_attributions
          WHERE referred_wallet_id = ${command.referredWalletId}
          FOR UPDATE
        `,
      );

      const existing = existingRows[0];

      if (existing !== undefined) {
        if (existing.referrer_wallet_id === referrerRow.id) {
          return ok({
            referrer: mapReferrer(referrerRow),
            alreadyAppliedSameReferrer: true,
          });
        }

        return err(AppError.conflict("A referral code has already been registered for this wallet."));
      }

      await tx`
        INSERT INTO referral_attributions (
          referred_wallet_id,
          referrer_wallet_id,
          referral_code
        ) VALUES (
          ${command.referredWalletId},
          ${referrerRow.id},
          ${referrerRow.referral_code}
        )
      `;

      const referrerEventId = Bun.randomUUIDv7();
      const referredEventId = Bun.randomUUIDv7();
      const referrerEventKey = `referral:referrer:${referrerRow.id}:${command.referredWalletId}`;
      const referredEventKey = `referral:referred:${command.referredWalletId}`;

      await tx`
        INSERT INTO gamification_events (id, wallet_id, event_key, kind, points)
        VALUES
          (${referrerEventId}, ${referrerRow.id}, ${referrerEventKey}, 'referral_bonus', ${command.referrerBonusPoints}),
          (${referredEventId}, ${command.referredWalletId}, ${referredEventKey}, 'referral_welcome', ${command.referredBonusPoints})
        ON CONFLICT (event_key) DO NOTHING
      `;

      await tx`
        UPDATE gamification_stats
        SET total_points = total_points + ${command.referrerBonusPoints}, updated_at = now()
        WHERE wallet_id = ${referrerRow.id}
      `;

      await tx`
        UPDATE gamification_stats
        SET total_points = total_points + ${command.referredBonusPoints}, updated_at = now()
        WHERE wallet_id = ${command.referredWalletId}
      `;

      return ok({
        referrer: mapReferrer(referrerRow),
        alreadyAppliedSameReferrer: false,
      });
    });
  }

  async getReferralSelfStats(walletId: string): Promise<Option<ReferralSelfStats>> {
    const rows = statsRowSchema.parse(
      await this.#sql`
        SELECT
          w.referral_code,
          (
            SELECT count(*)::int
            FROM referral_attributions ra
            WHERE ra.referrer_wallet_id = w.id
          ) AS total_referrals,
          coalesce((
            SELECT sum(ge.points)::bigint
            FROM gamification_events ge
            WHERE ge.wallet_id = w.id
              AND ge.kind IN ('referral_bonus', 'referral_welcome')
          ), 0)::int AS earned_points,
          ref_w.id AS referrer_id,
          ref_w.referral_code AS referrer_code,
          ref_w.public_key AS referrer_public_key
        FROM wallets w
        LEFT JOIN referral_attributions my_attr ON my_attr.referred_wallet_id = w.id
        LEFT JOIN wallets ref_w ON ref_w.id = my_attr.referrer_wallet_id
        WHERE w.id = ${walletId}
        LIMIT 1
      `,
    );

    const row = rows[0];

    if (row === undefined) {
      return none();
    }

    const referredBy: Option<ReferrerSummary> =
      row.referrer_id !== null && row.referrer_code !== null && row.referrer_public_key !== null
        ? some({
            walletId: row.referrer_id,
            referralCode: row.referrer_code,
            publicKey: row.referrer_public_key,
          })
        : none();

    return some({
      referralCode: row.referral_code,
      totalReferrals: row.total_referrals,
      earnedPoints: row.earned_points,
      referredBy,
    });
  }
}
