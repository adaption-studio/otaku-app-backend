import { resolve } from "node:path";

const EXTRA_NODE_FLAGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];

function buildNodeOptions(existingOptions: string | undefined): string {
  const current = existingOptions ?? "";
  const additions: string[] = [];

  for (const flag of EXTRA_NODE_FLAGS) {
    if (!current.includes(flag)) {
      additions.push(flag);
    }
  }

  if (additions.length === 0) {
    return current;
  }

  return `${current} ${additions.join(" ")}`.trim();
}

function resolveOxlintExecutable(): string {
  const executable = Bun.which("oxlint");

  if (executable !== null) {
    return executable;
  }

  if (process.platform === "win32") {
    return resolve(process.cwd(), "node_modules", ".bin", "oxlint.exe");
  }

  return resolve(process.cwd(), "node_modules", ".bin", "oxlint");
}

function runOxlint(): number {
  const cliArgs = Bun.argv.slice(2);
  const executable = resolveOxlintExecutable();
  const nodeOptions = buildNodeOptions(Bun.env["NODE_OPTIONS"]);

  const child = Bun.spawnSync([executable, ...cliArgs], {
    stdio: ["inherit", "inherit", "inherit"],
    env: {
      ...Bun.env,
      NODE_OPTIONS: nodeOptions,
    },
  });

  return child.exitCode;
}

process.exit(runOxlint());
