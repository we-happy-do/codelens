import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateArchitectureGuards } from "../../scripts/arch-guards";

const tempDirs: string[] = [];

function createFixtureRepo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codelens-arch-fixture-"));
  tempDirs.push(dir);

  const defaultBaseline = JSON.stringify({ schemaVersion: 1, exemptions: {} }, null, 2);
  const allFiles: Record<string, string> = {
    "tests/arch/ratchet-baseline.json": defaultBaseline,
    ...files,
  };

  for (const [relPath, content] of Object.entries(allFiles)) {
    const absPath = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, "utf8");
  }

  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("evaluateArchitectureGuards", () => {
  it("passes cleanly on the current repository", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const result = evaluateArchitectureGuards(repoRoot);
    expect(result).toEqual({ ok: true, violations: [] });
  });

  it("rejects upward layer imports and import cycles in the 5-layer DAG", () => {
    const repo = createFixtureRepo({
      "src/domain/a.ts":
        'import { b } from "./b";\nimport { x } from "@/security/crypto";\nexport const a = b + x;\n',
      "src/domain/b.ts": 'import { a } from "./a";\nexport const b = a;\n',
      "src/security/crypto.ts": "export const x = 1;\n",
      "src/data/repo.ts": 'import { auth } from "@/services/web/auth";\nexport const r = auth;\n',
      "src/services/web/auth.ts": "export const auth = true;\n",
    });

    const result = evaluateArchitectureGuards(repo);
    expect(result.ok).toBe(false);
    expect(
      result.violations.some((v) => v.includes("src/domain/a.ts") && v.includes("security")),
    ).toBe(true);
    expect(
      result.violations.some((v) => v.includes("src/data/repo.ts") && v.includes("services")),
    ).toBe(true);
    expect(result.violations.some((v) => v.toLowerCase().includes("cycle"))).toBe(true);
  });

  it("rejects web process imports of confined-fs, retriever, or inference adapters", () => {
    const repo = createFixtureRepo({
      "src/security/fd-confined-fs.ts": "export const open = () => {};\n",
      "src/services/retrieval/retriever.ts": "export const retrieve = () => {};\n",
      "src/services/inference/adapters/opencode.ts": "export const run = () => {};\n",
      "src/app/api/diagnose/route.ts":
        'import { open } from "@/security/fd-confined-fs";\nexport const a = open;\n',
      "src/components/Panel.tsx":
        'import { retrieve } from "@/services/retrieval/retriever";\nexport const b = retrieve;\n',
      "src/services/web/diagnose-service.ts":
        'import { run } from "@/services/inference/adapters/opencode";\nexport const c = run;\n',
    });

    const result = evaluateArchitectureGuards(repo);
    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.includes("src/app/api/diagnose/route.ts"))).toBe(true);
    expect(result.violations.some((v) => v.includes("src/components/Panel.tsx"))).toBe(true);
    expect(result.violations.some((v) => v.includes("src/services/web/diagnose-service.ts"))).toBe(
      true,
    );
  });

  it("rejects retrieval importing data and inference importing data or retrieval", () => {
    const repo = createFixtureRepo({
      "src/data/pool.ts": "export const pool = {};\n",
      "src/services/retrieval/retriever.ts":
        'import { pool } from "@/data/pool";\nexport const r = pool;\n',
      "src/services/inference/server.ts":
        'import { pool } from "@/data/pool";\nimport { r } from "@/services/retrieval/retriever";\nexport const s = { pool, r };\n',
    });

    const result = evaluateArchitectureGuards(repo);
    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.includes("src/services/retrieval/retriever.ts"))).toBe(
      true,
    );
    expect(
      result.violations.some(
        (v) => v.includes("src/services/inference/server.ts") && v.includes("data"),
      ),
    ).toBe(true);
    expect(
      result.violations.some(
        (v) => v.includes("src/services/inference/server.ts") && v.includes("retrieval"),
      ),
    ).toBe(true);
  });

  it("rejects container files and prohibited commands outside documentation", () => {
    const repo = createFixtureRepo({
      Dockerfile: "FROM node:24\n",
      "compose.yaml": "services: {}\n",
      "scripts/bad.sh": ["docker", "compose up -d"].join(" "),
      "docs/deployment.md": "We never ship Dockerfile or use prohibited commands.\n",
    });

    const result = evaluateArchitectureGuards(repo);
    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.includes("Dockerfile"))).toBe(true);
    expect(result.violations.some((v) => v.includes("compose.yaml"))).toBe(true);
    expect(result.violations.some((v) => v.includes("scripts/bad.sh"))).toBe(true);
    expect(result.violations.some((v) => v.includes("docs/deployment.md"))).toBe(false);
  });

  it("rejects unauthorized exemptions in tests/arch/ratchet-baseline.json", () => {
    const repo = createFixtureRepo({
      "tests/arch/ratchet-baseline.json": JSON.stringify({
        schemaVersion: 1,
        exemptions: { "layer-dag": ["src/domain/a.ts"] },
      }),
    });

    const result = evaluateArchitectureGuards(repo);
    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.includes("ratchet-baseline.json"))).toBe(true);
  });

  it("blocks src/data from importing src/security/fd-confined-fs and ignores string literals", () => {
    const repo = createFixtureRepo({
      "src/security/fd-confined-fs.ts": "export const openConfined = () => {};\n",
      "src/data/bad-repo.ts":
        'import { openConfined } from "@/security/fd-confined-fs";\nexport const fn = openConfined;\n',
      "src/domain/safe-literal.ts":
        'export const msg = "import { x } from \\"@/security/fd-confined-fs\\"";\n',
    });

    const result = evaluateArchitectureGuards(repo);
    expect(result.ok).toBe(false);
    expect(
      result.violations.some(
        (v) => v.includes("src/data/bad-repo.ts") && v.includes("fd-confined-fs"),
      ),
    ).toBe(true);
    expect(result.violations.some((v) => v.includes("src/domain/safe-literal.ts"))).toBe(false);
  });

  it("scans all non-ignored directories for forbidden container filenames", () => {
    const repo = createFixtureRepo({
      "deploy/nested/Dockerfile": "FROM node:24\n",
      ["infra/docker" + "-compose.prod.yml"]: "services: {}\n",
    });

    const result = evaluateArchitectureGuards(repo);
    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.includes("deploy/nested/Dockerfile"))).toBe(true);
    expect(result.violations.some((v) => v.includes("infra/docker" + "-compose.prod.yml"))).toBe(
      true,
    );
  });
});
it("follows runtime reexports through shared services", () => {
  const repo = createFixtureRepo({
    "src/app/a.ts": "import '@/services/shared'",
    "src/services/shared.ts": "export * from './retrieval/server'",
  });
  expect(evaluateArchitectureGuards(repo).violations.join()).toContain("Web boundary");
});
it("scans test scripts and suffixed manifests", () => {
  const repo = createFixtureRepo({
    "tests/demo.ts": ["docker", "run"].join(" "),
    "compose.dev.yml": "",
  });
  expect(evaluateArchitectureGuards(repo).violations).toHaveLength(2);
});
it("excludes private keys from command scanning", () => {
  const repo = createFixtureRepo({ "synthetic.pem": ["docker", "run"].join(" ") });
  expect(evaluateArchitectureGuards(repo).ok).toBe(true);
});
it("limits root configuration scans to project manifests", () => {
  const repo = createFixtureRepo({ "local-account.json": ["docker", "run"].join(" ") });
  expect(evaluateArchitectureGuards(repo).ok).toBe(true);
});
