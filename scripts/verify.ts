import { spawnSync } from "node:child_process";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface WriteVerifyStampInput {
  gitDir: string;
  startedClean: boolean;
  stillClean: boolean;
  initialTree: string;
  currentTree: string;
}

export interface WriteVerifyStampResult {
  written: boolean;
  stampPath?: string;
  reason?: string;
}

export function writeVerifyStamp(input: WriteVerifyStampInput): WriteVerifyStampResult {
  if (!input.startedClean) {
    return { written: false, reason: "working_tree_started_dirty" };
  }
  if (!input.stillClean) {
    return { written: false, reason: "working_tree_became_dirty" };
  }
  if (!input.initialTree || input.initialTree !== input.currentTree) {
    return { written: false, reason: "head_tree_drifted" };
  }

  fs.mkdirSync(input.gitDir, { recursive: true });
  const stampPath = path.join(input.gitDir, "verify-pass-tree");
  fs.writeFileSync(stampPath, `${input.currentTree.trim()}\n`, "utf8");
  return { written: true, stampPath };
}

function runGit(repoRoot: string, args: string[]): string {
  const res = spawnSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    shell: false,
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr.trim()}`);
  }
  return res.stdout.trim();
}

function isWorkingTreeClean(repoRoot: string): boolean {
  const out = runGit(repoRoot, ["status", "--porcelain"]);
  return out.length === 0;
}

function runNpmStep(repoRoot: string, script: string): void {
  process.stdout.write(`\n[verify] ===> npm run ${script}\n`);
  const res = spawnSync("npm", ["run", script], {
    cwd: repoRoot,
    stdio: "inherit",
    shell: false,
  });
  if (res.status !== 0) {
    throw new Error(`npm run ${script} failed with exit code ${res.status ?? 1}`);
  }
}

export function withSnapshot(repo: string, revision: string, run: (dir: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codelens-verify-"));
  try {
    const paths = runGit(repo, ["ls-tree", "-rz", "--name-only", revision]).split("\0");
    if (
      paths.some(
        (p) =>
          /^(?:\.env.*|.*\.config\.json|.*\.(?:pem|key|p12|pfx))$/i.test(path.basename(p)) &&
          ![".env.example", ".env.sample"].includes(p),
      )
    )
      throw Error("Unsafe verification inputs");
    runGit(repo, ["clone", "--quiet", "--shared", "--no-checkout", repo, dir]);
    runGit(dir, ["checkout", "--quiet", "--detach", revision]);
    run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
function main(): void {
  const majorNode = Number(process.versions.node.split(".")[0]);
  if (majorNode !== 24) {
    throw new Error(`Node.js 24 LTS is required for verify, found v${process.versions.node}`);
  }

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const gitDir = path.resolve(repoRoot, runGit(repoRoot, ["rev-parse", "--git-dir"]));
  const startedClean = isWorkingTreeClean(repoRoot);
  const revision = runGit(repoRoot, ["rev-parse", "HEAD"]);
  const initialTree = runGit(repoRoot, ["rev-parse", revision + "^{tree}"]);
  function gates(dir: string) {
    for (const script of ["check", "build", "test:integration", "test:e2e"])
      runNpmStep(dir, script);
  }
  if (startedClean) {
    withSnapshot(repoRoot, revision, (dir) => {
      const install = spawnSync(
        "npm",
        ["ci", "--ignore-scripts", "--prefer-offline", "--no-audit"],
        { cwd: dir, stdio: "inherit" },
      );
      if (install.status !== 0) throw Error("Snapshot dependency installation failed");
      gates(dir);
      if (!isWorkingTreeClean(dir)) throw Error("Verification snapshot changed");
    });
  } else gates(repoRoot);
  const stillClean = isWorkingTreeClean(repoRoot);
  const currentTree = runGit(repoRoot, ["rev-parse", "HEAD^{tree}"]);
  const stamp = writeVerifyStamp({
    gitDir,
    startedClean,
    stillClean,
    initialTree,
    currentTree,
  });

  if (stamp.written) {
    process.stdout.write(
      `[verify] All gates passed. Recorded verify-pass-tree (${currentTree}) at ${stamp.stampPath}\n`,
    );
  } else {
    process.stdout.write(
      `[verify] All gates passed, but verify-pass-tree was NOT written (${stamp.reason}).\n`,
    );
  }
}

const isMainModule =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`[verify] FAILED: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
