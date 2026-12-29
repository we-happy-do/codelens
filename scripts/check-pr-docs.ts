import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateWikiHealth } from "./wiki-index";

export interface EvaluatePrDocsOptions {
  repoRoot: string;
  changedFiles?: readonly string[];
  allowDraftRfc?: boolean;
  wikiOnly?: boolean;
}

export interface EvaluatePrDocsResult {
  ok: boolean;
  errors: string[];
}

const EPHEMERAL_DOC_PREFIXES = ["docs/superpowers/", "docs/research/"];
function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

function walkRelativeFiles(dir: string, repoRoot: string, acc: string[] = []): string[] {
  if (!fs.existsSync(dir)) {
    return acc;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkRelativeFiles(abs, repoRoot, acc);
    } else if (entry.isFile()) {
      acc.push(toPosix(path.relative(repoRoot, abs)));
    }
  }
  return acc;
}

function hasDraftRfcStatus(absPath: string): boolean {
  if (!fs.existsSync(absPath)) {
    return false;
  }
  const content = fs.readFileSync(absPath, "utf8").replace(/\r\n/g, "\n");
  if (!content.startsWith("---\n")) {
    return false;
  }
  const endIdx = content.indexOf("\n---\n", 4);
  if (endIdx === -1) {
    return false;
  }
  const fm = content.slice(4, endIdx);
  return /^status:\s*["']?draft-rfc["']?\s*$/m.test(fm);
}

function isCodeFile(relPath: string): boolean {
  return !/^(?:docs\/.+|README|AGENTS|DESIGN)\.md$/.test(relPath);
}

export function evaluatePrDocs(options: EvaluatePrDocsOptions): EvaluatePrDocsResult {
  const errors: string[] = [];
  const allowDraftRfc = options.allowDraftRfc ?? false;
  const wikiOnly = options.wikiOnly ?? false;

  const wikiResult = evaluateWikiHealth(options.repoRoot);
  if (!wikiResult.ok) {
    errors.push(...wikiResult.errors);
  }

  if (wikiOnly) {
    return { ok: errors.length === 0, errors };
  }

  const ephemeralFiles = new Set<string>();
  for (const prefix of EPHEMERAL_DOC_PREFIXES) {
    const dir = path.join(options.repoRoot, prefix);
    for (const rel of walkRelativeFiles(dir, options.repoRoot)) {
      ephemeralFiles.add(rel);
    }
  }

  const changedFiles = (options.changedFiles ?? []).map(toPosix);
  if (ephemeralFiles.size > 0) {
    if (!allowDraftRfc) {
      for (const rel of Array.from(ephemeralFiles).sort()) {
        errors.push(
          `Lingering ephemeral doc forbidden without --allow-draft-rfc: ${rel} (distill into docs/wiki/ and delete)`,
        );
      }
    } else {
      const codeChanges = changedFiles.filter(isCodeFile);
      if (codeChanges.length > 0) {
        errors.push(
          `--allow-draft-rfc requires zero code changes, but found: ${codeChanges.join(", ")}`,
        );
      }
      for (const rel of Array.from(ephemeralFiles).sort()) {
        const absPath = path.join(options.repoRoot, rel);
        if (!hasDraftRfcStatus(absPath)) {
          errors.push(
            `Ephemeral doc ${rel} missing required frontmatter "status: draft-rfc" for --allow-draft-rfc`,
          );
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}

function collectGitChangedFiles(repoRoot: string, baseRef?: string): string[] {
  const args = baseRef
    ? ["diff", "--no-renames", "--name-only", "-z", "--end-of-options", baseRef + "...HEAD", "--"]
    : ["status", "--porcelain", "--no-renames", "-z", "-uall"];
  const result = spawnSync("git", args, { cwd: repoRoot, encoding: "utf8" });
  if (result.status !== 0) throw Error("Cannot determine changed paths");
  return result.stdout
    .split("\0")
    .filter(Boolean)
    .map((s) => (baseRef ? s : s.slice(3)));
}

function main(): void {
  const argv = process.argv.slice(2);
  const wikiOnly = argv.includes("--wiki-only");
  const allowDraftRfc = argv.includes("--allow-draft-rfc");
  const baseIdx = argv.indexOf("--base");
  const baseRef = baseIdx !== -1 ? argv[baseIdx + 1] : undefined;

  if (baseIdx !== -1 && !baseRef) throw Error("Missing base");
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const changedFiles = wikiOnly ? [] : collectGitChangedFiles(repoRoot, baseRef);
  const result = evaluatePrDocs({
    repoRoot,
    changedFiles,
    allowDraftRfc,
    wikiOnly,
  });

  if (!result.ok) {
    for (const err of result.errors) {
      process.stderr.write(`[check:pr-docs] ${err}\n`);
    }
    process.exit(1);
  }
  process.stdout.write("[check:pr-docs] Documentation and wiki checks passed.\n");
}

const isMainModule =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  main();
}
