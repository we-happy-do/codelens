import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export interface ArchitectureGuardResult {
  ok: boolean;
  violations: string[];
}

type LayerName = "domain" | "security" | "data" | "services" | "app" | "components";

const LAYER_RANK: Record<LayerName, number> = {
  domain: 0,
  security: 1,
  data: 2,
  services: 3,
  app: 4,
  components: 4,
};

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  "out",
  ".worktrees",
  ".factory",
  ".csr",
  ".superpowers",
  ".agents",
  "coverage",
  "test-results",
  "playwright-report",
]);

const DOCKER_HYPHEN_COMPOSE = ["docker", "compose"].join("-");

const FORBIDDEN_CONTAINER_FILENAME_PATTERNS: RegExp[] = [
  /^dockerfile(\..+)?$/i,
  /\.dockerfile$/i,
  /^containerfile(\..+)?$/i,
  /^compose(\..+)?\.ya?ml$/i,
  new RegExp(`^${DOCKER_HYPHEN_COMPOSE}(\\..+)?\\.ya?ml$`, "i"),
  /^podman-compose(\..+)?\.ya?ml$/i,
];

const FORBIDDEN_CONTAINER_COMMAND_REGEX = new RegExp(
  `\\b(?:docker|podman)\\s+(?:compose|run|build|buildx)\\b|\\b${DOCKER_HYPHEN_COMPOSE}\\b`,
  "i",
);

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

function walkFiles(dir: string, repoRoot: string, results: string[] = []): string[] {
  if (!fs.existsSync(dir)) {
    return results;
  }
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(fullPath, repoRoot, results);
    } else if (entry.isFile()) {
      results.push(toPosix(path.relative(repoRoot, fullPath)));
    }
  }
  return results;
}

function getLayer(relPath: string): LayerName | null {
  const parts = relPath.split("/");
  if (parts[0] !== "src" || parts.length < 2) {
    return null;
  }
  const second = parts[1];
  if (second && second in LAYER_RANK) {
    return second as LayerName;
  }
  return null;
}

function extractImportSpecifiers(source: string): string[] {
  const preProcessed = ts.preProcessFile(source, true, true);
  return preProcessed.importedFiles.map((item) => item.fileName);
}

function resolveImportToRepoRelative(
  fromRel: string,
  specifier: string,
  repoRoot: string,
): string | null {
  let candidateBase: string | null = null;

  if (specifier.startsWith("@/")) {
    candidateBase = path.join(repoRoot, "src", specifier.slice(2));
  } else if (specifier.startsWith("./") || specifier.startsWith("../")) {
    candidateBase = path.resolve(path.dirname(path.join(repoRoot, fromRel)), specifier);
  } else {
    return null;
  }

  // Strip .js/.mjs extension if TypeScript ESM specifier points to .ts/.tsx
  const strippedBase = candidateBase.replace(/\.(?:m?js|cjs)$/, "");
  const bases = strippedBase === candidateBase ? [candidateBase] : [candidateBase, strippedBase];

  for (const base of bases) {
    if (fs.existsSync(base) && fs.statSync(base).isFile()) {
      return toPosix(path.relative(repoRoot, base));
    }
    for (const ext of SOURCE_EXTENSIONS) {
      const withExt = `${base}${ext}`;
      if (fs.existsSync(withExt) && fs.statSync(withExt).isFile()) {
        return toPosix(path.relative(repoRoot, withExt));
      }
    }
    for (const ext of SOURCE_EXTENSIONS) {
      const indexFile = path.join(base, `index${ext}`);
      if (fs.existsSync(indexFile) && fs.statSync(indexFile).isFile()) {
        return toPosix(path.relative(repoRoot, indexFile));
      }
    }
  }

  // Even if target file doesn't exist yet, infer relative path for boundary checks
  const inferred = toPosix(path.relative(repoRoot, candidateBase));
  return inferred.startsWith("src/") ? inferred : null;
}

function checkProcessBoundaries(fromRel: string, toRel: string, violations: string[]): void {
  const isWeb =
    fromRel.startsWith("src/app/") ||
    fromRel.startsWith("src/components/") ||
    fromRel.startsWith("src/services/web/");

  if (isWeb) {
    if (
      toRel.startsWith("src/security/fd-confined-fs") ||
      toRel.startsWith("src/services/retrieval/retriever") ||
      toRel.startsWith("src/services/retrieval/wiki-parser") ||
      toRel.startsWith("src/services/retrieval/network-guard") ||
      toRel.startsWith("src/services/retrieval/server") ||
      toRel.startsWith("src/services/inference/adapters") ||
      toRel.startsWith("src/services/inference/isolation") ||
      toRel.startsWith("src/services/inference/server")
    ) {
      violations.push(`Web boundary violation: ${fromRel} must not import ${toRel}`);
    }
  }

  if (fromRel.startsWith("src/data/")) {
    if (toRel.startsWith("src/security/fd-confined-fs")) {
      violations.push(`Data boundary violation: ${fromRel} must not import ${toRel}`);
    }
  }

  if (fromRel.startsWith("src/services/retrieval/")) {
    if (
      toRel.startsWith("src/data/") ||
      toRel.startsWith("src/services/inference/") ||
      toRel.startsWith("src/services/web/")
    ) {
      violations.push(`Retrieval boundary violation: ${fromRel} must not import ${toRel}`);
    }
  }

  if (fromRel.startsWith("src/services/inference/")) {
    if (
      toRel.startsWith("src/data/") ||
      toRel.startsWith("src/services/retrieval/") ||
      toRel.startsWith("src/services/web/")
    ) {
      violations.push(`Inference boundary violation: ${fromRel} must not import ${toRel}`);
    }
  }
}

function detectImportCycles(graph: Map<string, string[]>, violations: string[]): void {
  const state = new Map<string, "visiting" | "visited">();
  const stack: string[] = [];
  const reported = new Set<string>();

  function dfs(node: string): void {
    state.set(node, "visiting");
    stack.push(node);

    const neighbors = graph.get(node) ?? [];
    for (const next of neighbors) {
      const nextState = state.get(next);
      if (nextState === "visiting") {
        const cycleStart = stack.indexOf(next);
        const cyclePath = [...stack.slice(cycleStart), next].join(" -> ");
        if (!reported.has(cyclePath)) {
          reported.add(cyclePath);
          violations.push(`Import cycle detected: ${cyclePath}`);
        }
      } else if (!nextState && graph.has(next)) {
        dfs(next);
      }
    }

    stack.pop();
    state.set(node, "visited");
  }

  for (const node of graph.keys()) {
    if (!state.has(node)) {
      dfs(node);
    }
  }
}

function checkZeroContainers(repoRoot: string, violations: string[]): void {
  const allRepoFiles = walkFiles(repoRoot, repoRoot);
  const commandScanSet = new Set<string>();

  for (const relPath of allRepoFiles) {
    const baseName = path.basename(relPath);
    if (FORBIDDEN_CONTAINER_FILENAME_PATTERNS.some((re) => re.test(baseName))) {
      violations.push(`Forbidden container artifact: ${relPath}`);
      continue;
    }

    if (
      /^(?:\.env|.*\.config\.json$|credentials|secrets?|id_rsa|id_ed25519)|\.(pem|key|p12|pfx)$/i.test(
        baseName,
      )
    )
      continue;
    if (
      !/\.(?:[cm]?[jt]sx?|sh|bash|py|ya?ml|json)$/i.test(baseName) &&
      !relPath.startsWith(".husky/")
    )
      continue;
    const topDir = relPath.includes("/") ? relPath.split("/")[0] : "";
    if (
      topDir === "tests" ||
      (topDir === "" &&
        /^(?:package\.json|(?:[a-z-]+\.)?config\.[cm]?[jt]s|.*\.(?:sh|bash|py|[cm]?[jt]s))$/i.test(
          baseName,
        )) ||
      topDir === "src" ||
      topDir === "scripts" ||
      topDir === ".github" ||
      topDir === "config" ||
      topDir === ".husky"
    ) {
      commandScanSet.add(relPath);
    }
  }

  for (const relPath of commandScanSet) {
    if (relPath.endsWith(".md")) {
      continue;
    }

    const absPath = path.join(repoRoot, relPath);
    const stat = fs.statSync(absPath);
    if (stat.size > 512 * 1024) {
      continue;
    }
    const content = fs.readFileSync(absPath, "utf8");
    if (FORBIDDEN_CONTAINER_COMMAND_REGEX.test(content)) {
      violations.push(`Forbidden container command invocation in ${relPath}`);
    }
  }
}

function checkRatchetBaseline(repoRoot: string, violations: string[]): void {
  const baselineRel = "tests/arch/ratchet-baseline.json";
  const baselineAbs = path.join(repoRoot, baselineRel);

  if (!fs.existsSync(baselineAbs)) {
    violations.push(`Missing ratchet baseline file: ${baselineRel}`);
    return;
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(baselineAbs, "utf8")) as {
      schemaVersion?: unknown;
      exemptions?: unknown;
    };

    if (parsed.schemaVersion !== 1) {
      violations.push(`Invalid schemaVersion in ${baselineRel}: expected 1`);
    }

    if (
      typeof parsed.exemptions !== "object" ||
      parsed.exemptions === null ||
      Array.isArray(parsed.exemptions)
    ) {
      violations.push(`Invalid exemptions map in ${baselineRel}: expected object`);
      return;
    }

    const keys = Object.keys(parsed.exemptions);
    if (keys.length > 0) {
      violations.push(`Unauthorized architecture exemptions in ${baselineRel}: ${keys.join(", ")}`);
    }
  } catch (error) {
    violations.push(
      `Malformed JSON in ${baselineRel}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function evaluateArchitectureGuards(repoRoot: string): ArchitectureGuardResult {
  const violations: string[] = [];
  const srcRoot = path.join(repoRoot, "src");
  const srcFiles = walkFiles(srcRoot, repoRoot).filter(
    (relPath) =>
      !relPath.split("/").some((name) => name.startsWith(".env")) &&
      SOURCE_EXTENSIONS.some((ext) => relPath.endsWith(ext)),
  );

  const runtimeGraph = new Map<string, string[]>();
  const importGraph = new Map<string, string[]>();

  for (const fromRel of srcFiles) {
    const absPath = path.join(repoRoot, fromRel);
    const content = fs.readFileSync(absPath, "utf8");
    const runtime = ts.transpileModule(content, {
      fileName: fromRel,
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ESNext,
        jsx: ts.JsxEmit.Preserve,
        verbatimModuleSyntax: true,
      },
    }).outputText;
    runtimeGraph.set(
      fromRel,
      extractImportSpecifiers(runtime)
        .map((s) => resolveImportToRepoRelative(fromRel, s, repoRoot))
        .filter((s): s is string => s !== null),
    );
    const specifiers = extractImportSpecifiers(content);
    const resolvedTargets: string[] = [];
    const fromLayer = getLayer(fromRel);

    for (const specifier of specifiers) {
      const toRel = resolveImportToRepoRelative(fromRel, specifier, repoRoot);
      if (!toRel) {
        continue;
      }
      resolvedTargets.push(toRel);

      const toLayer = getLayer(toRel);
      if (fromLayer && toLayer && LAYER_RANK[fromLayer] < LAYER_RANK[toLayer]) {
        violations.push(`Upward layer import: ${fromRel} (${fromLayer}) -> ${toRel} (${toLayer})`);
      }
    }

    importGraph.set(fromRel, resolvedTargets);
  }

  for (const [root, edges] of runtimeGraph) {
    const seen = new Set<string>(edges);
    for (const target of seen) {
      checkProcessBoundaries(root, target, violations);
      for (const child of runtimeGraph.get(target) ?? []) seen.add(child);
    }
  }
  detectImportCycles(importGraph, violations);
  checkZeroContainers(repoRoot, violations);
  checkRatchetBaseline(repoRoot, violations);

  return {
    ok: violations.length === 0,
    violations,
  };
}

const isDirectExecution =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const result = evaluateArchitectureGuards(repoRoot);
  if (!result.ok) {
    for (const violation of result.violations) {
      console.error(`[arch-guard] ${violation}`);
    }
    process.exit(1);
  }
  console.log("[arch-guard] All architecture guards passed.");
}
