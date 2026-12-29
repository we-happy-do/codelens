import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EVIDENCE_ROUTE_IDS, type EvidenceRouteId } from "../tests/e2e/evidence-routes";

export interface VerifyEvidenceArgs {
  screenshotsOnly: boolean;
  skipScreenshots: boolean;
  routes: EvidenceRouteId[];
  help: boolean;
}

const VALID_ROUTE_SET = new Set<string>(EVIDENCE_ROUTE_IDS);

export function parseVerifyEvidenceArgs(argv: readonly string[]): VerifyEvidenceArgs {
  let screenshotsOnly = false;
  let skipScreenshots = false;
  let help = false;
  let routes: EvidenceRouteId[] = [...EVIDENCE_ROUTE_IDS];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--screenshots-only") {
      screenshotsOnly = true;
      continue;
    }
    if (arg === "--skip-screenshots") {
      skipScreenshots = true;
      continue;
    }
    if (arg === "--routes" || arg.startsWith("--routes=")) {
      const rawValue = arg === "--routes" ? argv[++i] : arg.slice("--routes=".length);
      if (!rawValue || rawValue.startsWith("--")) {
        throw new Error("Missing route list after --routes");
      }
      const parsed = rawValue
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
      if (parsed.length === 0) {
        throw new Error("--routes must specify at least one valid route");
      }
      for (const route of parsed) {
        if (!VALID_ROUTE_SET.has(route)) {
          throw new Error(
            `Unknown evidence route "${route}". Valid routes: ${EVIDENCE_ROUTE_IDS.join(", ")}`,
          );
        }
      }
      routes = Array.from(new Set(parsed)) as EvidenceRouteId[];
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }

  if (screenshotsOnly && skipScreenshots) {
    throw new Error(
      "Conflicting options: --screenshots-only and --skip-screenshots cannot be combined",
    );
  }

  return {
    screenshotsOnly,
    skipScreenshots,
    routes,
    help,
  };
}

function printHelp(): void {
  process.stdout.write(
    [
      "Usage: npm run verify:evidence -- [options]",
      "",
      "Options:",
      "  --screenshots-only      Skip static/unit checks and capture dual-viewport UI evidence only",
      "  --skip-screenshots      Run static/unit checks only without launching Playwright",
      `  --routes <list>         Comma-separated subset of routes (${EVIDENCE_ROUTE_IDS.join(",")})`,
      "  -h, --help              Show this help message",
      "",
    ].join("\n"),
  );
}

function runNpmScript(scriptName: string): void {
  const res = spawnSync("npm", ["run", scriptName], {
    stdio: "inherit",
    shell: false,
  });
  if (res.status !== 0) {
    throw new Error(`npm run ${scriptName} failed with exit code ${res.status ?? 1}`);
  }
}

async function main(): Promise<void> {
  const args = parseVerifyEvidenceArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  if (!args.screenshotsOnly) {
    runNpmScript("typecheck");
    runNpmScript("lint");
    runNpmScript("test:unit");
  }

  if (!args.skipScreenshots) {
    const { captureUiEvidence } = await import("../tests/e2e/evidence.capture");
    const summary = await captureUiEvidence({ routes: args.routes });
    process.stdout.write(
      `[verify-evidence] captured ${summary.records.length} screenshots -> ${path.join(summary.outputDir, "summary.md")} (overallPassed=${summary.overallPassed})\n`,
    );
    if (!summary.overallPassed) {
      process.exitCode = 1;
    }
  }
}

const isMainModule =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  main().catch((err) => {
    process.stderr.write(
      `[verify-evidence] error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
