import type { SQL } from "bun";
import { z } from "zod";

import type {
  AuthWalletRepository,
  CreateAuthSessionCommand,
  CreateWalletWithSessionCommand,
  RotateAuthSessionCommand,
  RotateSessionOutcome,
  WalletSummary,
} from "@/domain/auth/ports.ts";
import { AppError } from "@/shared/errors.ts";
import { err, fromNullable, none, ok, some, type Option, type Result } from "@/shared/result.ts";

const walletSummaryRowSchema = z.object({
  id: z.string(),
  public_key: z.string(),
  referral_code: z.string(),
  username: z.string(),
  display_name: z.string().nullable(),
  avatar_url: z.string().nullable(),
});

const walletSummaryRowsSchema = z.array(walletSummaryRowSchema);

const lockedSessionRowSchema = z.object({
  id: z.string(),
  wallet_id: z.string(),
  family_id: z.string(),
  replaced_by_session_id: z.string().nullable(),
  revoked_at: z.coerce.date().nullable(),
  expires_at: z.coerce.date(),
});

const lockedSessionRowsSchema = z.array(lockedSessionRowSchema);

const countRowSchema = z.array(
  z.object({
    affected: z.coerce.number(),
  }),
);

function mapWalletRow(row: z.infer<typeof walletSummaryRowSchema>): WalletSummary {
  return {
    id: row.id,
    publicKey: row.public_key,
    referralCode: row.referral_code,
    username: row.username,
    displayName: fromNullable(row.display_name),
    avatarUrl: fromNullable(row.avatar_url),
  };
}

export class PostgresAuthWalletRepository implements AuthWalletRepository {
  readonly #sql: SQL;

  constructor(sql: SQL) {
    this.#sql = sql;
  }

  async findWalletByPublicKey(publicKey: string): Promise<Option<WalletSummary>> {
    const rows = walletSummaryRowsSchema.parse(
      await this.#sql`
        SELECT
          w.id,
          w.public_key,
          w.referral_code,
          wp.username,
          wp.display_name,
          wp.avatar_url
        FROM wallets w
        INNER JOIN wallet_profiles wp ON wp.wallet_id = w.id
        WHERE w.public_key = ${publicKey}
        LIMIT 1
      `,
    );

    const first = rows[0];

    if (first === undefined) {
      return none();
    }

    return some(mapWalletRow(first));
  }

  async createWalletAndInitialSession(
    command: CreateWalletWithSessionCommand,
  ): Promise<WalletSummary> {
    return await this.#sql.begin(async (tx) => {
      const existingRows = walletSummaryRowsSchema.parse(
        await tx`
          SELECT
            w.id,
            w.public_key,
            w.referral_code,
            wp.username,
            wp.display_name,
            wp.avatar_url
          FROM wallets w
          INNER JOIN wallet_profiles wp ON wp.wallet_id = w.id
          WHERE w.public_key = ${command.publicKey}
          FOR UPDATE
        `,
      );

      const existing = existingRows[0];

      if (existing !== undefined) {
        await tx`
          INSERT INTO auth_sessions (
            id,
            wallet_id,
            family_id,
            refresh_token_hash,
            expires_at
          ) VALUES (
            ${command.sessionId},
            ${existing.id},
            ${command.familyId},
            ${command.refreshTokenHash},
            ${command.sessionExpiresAt}
          )
        `;

        return mapWalletRow(existing);
      }

      await tx`
        INSERT INTO wallets (id, public_key, referral_code)
        VALUES (${command.walletId}, ${command.publicKey}, ${command.referralCode})
      `;

      await tx`
        INSERT INTO wallet_profiles (wallet_id, username, avatar_url)
        VALUES (${command.walletId}, ${command.username}, ${command.avatarUrl})
      `;

      await tx`
        INSERT INTO gamification_stats (wallet_id)
        VALUES (${command.walletId})
      `;

      await tx`
        INSERT INTO auth_sessions (
          id,
          wallet_id,
          family_id,
          refresh_token_hash,
          expires_at
        ) VALUES (
          ${command.sessionId},
          ${command.walletId},
          ${command.familyId},
          ${command.refreshTokenHash},
          ${command.sessionExpiresAt}
        )
      `;

      return {
        id: command.walletId,
        publicKey: command.publicKey,
        referralCode: command.referralCode,
        username: command.username,
        displayName: none(),
        avatarUrl: some(command.avatarUrl),
      };
    });
  }

  async createSessionForExistingWallet(command: CreateAuthSessionCommand): Promise<void> {
    await this.#sql`
      INSERT INTO auth_sessions (
        id,
        wallet_id,
        family_id,
        refresh_token_hash,
        expires_at
      ) VALUES (
        ${command.sessionId},
        ${command.walletId},
        ${command.familyId},
        ${command.refreshTokenHash},
        ${command.sessionExpiresAt}
      )
    `;
  }

  async rotateRefreshTokenSession(command: RotateAuthSessionCommand): Promise<RotateSessionOutcome> {
    return await this.#sql.begin(async (tx): Promise<RotateSessionOutcome> => {
      const sessionRows = lockedSessionRowsSchema.parse(
        await tx`
          SELECT
            id,
            wallet_id,
            family_id,
            replaced_by_session_id,
            revoked_at,
            expires_at
          FROM auth_sessions
          WHERE refresh_token_hash = ${command.currentRefreshTokenHash}
          FOR UPDATE
        `,
      );

      const session = sessionRows[0];

      if (session === undefined) {
        return { kind: "invalid_or_expired" };
      }

      if (session.replaced_by_session_id !== null) {
        await tx`
          UPDATE auth_sessions
          SET revoked_at = ${command.now}
          WHERE family_id = ${session.family_id}
            AND revoked_at IS NULL
        `;

        return {
          kind: "reuse_detected",
          walletId: session.wallet_id,
          familyId: session.family_id,
        };
      }

      if (session.revoked_at !== null || session.expires_at.getTime() <= command.now.getTime()) {
        return { kind: "invalid_or_expired" };
      }

      const walletRows = walletSummaryRowsSchema.parse(
        await tx`
          SELECT
            w.id,
            w.public_key,
            w.referral_code,
            wp.username,
            wp.display_name,
            wp.avatar_url
          FROM wallets w
          INNER JOIN wallet_profiles wp ON wp.wallet_id = w.id
          WHERE w.id = ${session.wallet_id}
          LIMIT 1
        `,
      );

      const wallet = walletRows[0];

      if (wallet === undefined) {
        return { kind: "invalid_or_expired" };
      }

      await tx`
        INSERT INTO auth_sessions (
          id,
          wallet_id,
          family_id,
          refresh_token_hash,
          expires_at
        ) VALUES (
          ${command.nextSessionId},
          ${session.wallet_id},
          ${session.family_id},
          ${command.nextRefreshTokenHash},
          ${command.nextExpiresAt}
        )
      `;

      await tx`
        UPDATE auth_sessions
        SET
          replaced_by_session_id = ${command.nextSessionId},
          revoked_at = ${command.now}
        WHERE id = ${session.id}
      `;

      return {
        kind: "rotated",
        wallet: mapWalletRow(wallet),
      };
    });
  }

  async revokeSessionFamilyByRefreshTokenHash(
    walletId: string,
    refreshTokenHash: string,
    now: Date,
  ): Promise<boolean> {
    const rows = countRowSchema.parse(
      await this.#sql`
        WITH target AS (
          SELECT family_id
          FROM auth_sessions
          WHERE wallet_id = ${walletId}
            AND refresh_token_hash = ${refreshTokenHash}
          LIMIT 1
        ),
        revoked AS (
          UPDATE auth_sessions
          SET revoked_at = ${now}
          WHERE family_id IN (SELECT family_id FROM target)
            AND revoked_at IS NULL
          RETURNING 1
        )
        SELECT count(*)::int AS affected FROM revoked
      `,
    );

    const first = rows[0];

    return first !== undefined && first.affected > 0;
  }

  async deleteWalletAccount(
    walletId: string,
    refreshTokenHash: string,
    now: Date,
  ): Promise<Result<true, AppError>> {
    return await this.#sql.begin(async (tx) => {
      const sessionRows = lockedSessionRowsSchema.parse(
        await tx`
          SELECT
            id,
            wallet_id,
            family_id,
            replaced_by_session_id,
            revoked_at,
            expires_at
          FROM auth_sessions
          WHERE wallet_id = ${walletId}
            AND refresh_token_hash = ${refreshTokenHash}
          FOR UPDATE
        `,
      );

      const session = sessionRows[0];

      if (
        session === undefined ||
        session.revoked_at !== null ||
        session.expires_at.getTime() <= now.getTime()
      ) {
        return err(AppError.unauthorized("Valid active refresh token is required to delete account."));
      }

      await tx`
        DELETE FROM wallets
        WHERE id = ${walletId}
      `;

      return ok(true);
    });
  }
}
