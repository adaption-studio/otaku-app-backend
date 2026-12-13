const HOOK_FILES = [".githooks/pre-commit", ".githooks/pre-push"];

function isContinuousIntegration(): boolean {
  const ciFlag = Bun.env["CI"];

  return ciFlag === "true" || ciFlag === "1";
}

function hasGitDirectory(): boolean {
  const check = Bun.spawnSync(["git", "rev-parse", "--git-dir"], {
    stdio: ["ignore", "pipe", "ignore"],
  });

  return check.exitCode === 0;
}

function ensurePosixExecutableBits(): void {
  if (process.platform === "win32") {
    return;
  }

  Bun.spawnSync(["chmod", "+x", ...HOOK_FILES], {
    stdio: ["ignore", "inherit", "inherit"],
  });
}

function configureGitHooksPath(): number {
  if (isContinuousIntegration() || !hasGitDirectory()) {
    return 0;
  }

  const result = Bun.spawnSync(["git", "config", "core.hooksPath", ".githooks"], {
    stdio: ["ignore", "inherit", "inherit"],
  });

  if (result.exitCode !== 0) {
    return result.exitCode;
  }

  ensurePosixExecutableBits();

  return 0;
}

process.exit(configureGitHooksPath());
