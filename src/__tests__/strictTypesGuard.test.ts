import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("Mechanical Oxlint anti-slop & strict-types enforcement", () => {
  test("rejects any, unknown, type assertions, non-null assertions, and ts-ignore directives", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "otaku-lint-guard-"));
    const violatingFile = join(tempDir, "violation.ts");

    try {
      const badSource = [
        "// @ts-ignore",
        "export function cheat(a: any, b: unknown, c?: string): number {",
        "  const forced = c!;",
        "  return (forced as string).length + Number(a) + Number(b);",
        "}",
        "",
      ].join("\n");

      await Bun.write(violatingFile, badSource);

      const configPath = join(process.cwd(), ".oxlintrc.json");

      const run = Bun.spawnSync(
        ["bun", "./scripts/lint.ts", "-c", configPath, violatingFile],
        {
          cwd: process.cwd(),
          stdout: "pipe",
          stderr: "pipe",
        },
      );

      const output = `${run.stdout.toString()}\n${run.stderr.toString()}`;

      expect(run.exitCode).not.toBe(0);
      expect(output).toContain("strict-types(no-any)");
      expect(output).toContain("strict-types(no-unknown)");
      expect(output).toContain("strict-types(no-type-assertions)");
      expect(output).toContain("strict-types(no-non-null-assertion)");
      expect(output).toContain("strict-types(no-suppression-directives)");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 20_000);
});
