import { join } from "node:path";
import type { SQL } from "bun";
import { z } from "zod";

import { AppError } from "@/shared/errors.ts";

export interface MigrationDefinition {
  readonly version: string;
  readonly sqlText: string;
  readonly checksumHex: string;
}

export interface MigrationRunSummary {
  readonly appliedVersions: readonly string[];
  readonly skippedVersions: readonly string[];
}

const appliedMigrationRowSchema = z.object({
  version: z.string(),
  checksum_hex: z.string(),
});

const appliedMigrationsSchema = z.array(appliedMigrationRowSchema);

export function computeMigrationChecksum(sqlText: string): string {
  const hasher = new Bun.CryptoHasher("sha256");

  hasher.update(sqlText.replaceAll("\r\n", "\n"));

  return hasher.digest("hex");
}

export async function loadBundledMigrations(
  directoryPath = join(import.meta.dir, "migrations"),
): Promise<readonly MigrationDefinition[]> {
  const glob = new Bun.Glob("*.sql");
  const fileNames: string[] = [];

  for await (const fileName of glob.scan({ cwd: directoryPath })) {
    fileNames.push(fileName);
  }

  fileNames.sort((left, right) => left.localeCompare(right));

  const definitions: MigrationDefinition[] = [];

  for (const fileName of fileNames) {
    const fullPath = join(directoryPath, fileName);
    const sqlText = await Bun.file(fullPath).text();

    definitions.push({
      version: fileName,
      sqlText,
      checksumHex: computeMigrationChecksum(sqlText),
    });
  }

  return definitions;
}

export async function runMigrations(
  sql: SQL,
  migrations: readonly MigrationDefinition[],
): Promise<MigrationRunSummary> {
  const reserved = await sql.reserve();

  try {
    await reserved`SELECT pg_advisory_lock(hashtext('otaku_schema_migrations'))`;

    try {
      await reserved`
        create table if not exists schema_migrations (
          version text primary key,
          checksum_hex text not null,
          applied_at timestamptz not null default now()
        )
      `;

      const existingRows = appliedMigrationsSchema.parse(
        await reserved`SELECT version, checksum_hex FROM schema_migrations ORDER BY version ASC`,
      );

      const appliedByVersion = new Map<string, string>();

      for (const row of existingRows) {
        appliedByVersion.set(row.version, row.checksum_hex);
      }

      const appliedVersions: string[] = [];
      const skippedVersions: string[] = [];

      for (const migration of migrations) {
        const recordedChecksum = appliedByVersion.get(migration.version);

        if (recordedChecksum !== undefined) {
          if (recordedChecksum !== migration.checksumHex) {
            throw AppError.internal(
              `Migration checksum mismatch for ${migration.version}: expected ${recordedChecksum}, got ${migration.checksumHex}`,
            );
          }

          skippedVersions.push(migration.version);
          continue;
        }

        await reserved.begin(async (tx) => {
          await tx.unsafe(migration.sqlText);
          await tx`
            INSERT INTO schema_migrations (version, checksum_hex)
            VALUES (${migration.version}, ${migration.checksumHex})
          `;
        });

        appliedVersions.push(migration.version);
      }

      return {
        appliedVersions,
        skippedVersions,
      };
    } finally {
      await reserved`SELECT pg_advisory_unlock(hashtext('otaku_schema_migrations'))`;
    }
  } finally {
    await reserved.release();
  }
}
