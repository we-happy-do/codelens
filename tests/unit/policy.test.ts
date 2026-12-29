import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadDeployerPolicyFromFile, pathsOverlap, validateDeployerPolicy } from "@/domain/policy";
import type { RootFsProbe } from "@/domain/types";

const tempDirs: string[] = [];

function createValidRawPolicy(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    allowedExtensions: [".ts", ".tsx", ".js", ".jsx", ".md"],
    backends: [
      {
        id: "opencode",
        displayName: "OpenCode CLI",
        binaryPath: "/usr/local/bin/opencode",
        defaultDestination: "internal-model-gateway",
        timeoutMs: 30000,
      },
      {
        id: "agy",
        displayName: "AGY CLI",
        binaryPath: "/usr/local/bin/agy",
        defaultDestination: "internal-model-gateway",
        timeoutMs: 30000,
      },
      {
        id: "codex",
        displayName: "Codex CLI",
        binaryPath: "/usr/local/bin/codex",
        defaultDestination: "internal-model-gateway",
        timeoutMs: 30000,
      },
    ],
    projects: [
      {
        id: "atlas-billing",
        displayName: "Atlas 计费中心",
        roots: ["/srv/codelens/readonly/app"],
        allowedBackends: ["opencode", "agy"],
        moduleAliases: [
          {
            alias: "计费调度模块",
            pathPrefixes: ["src/billing", "docs/wiki/billing.md"],
          },
        ],
      },
    ],
    ...overrides,
  };
}

function okDirProbe(p: string): RootFsProbe {
  return { exists: true, isDirectory: true, isSymlink: false, realPath: p };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("validateDeployerPolicy", () => {
  it("accepts a valid policy and defaults allowSnippetTransmission to false", () => {
    const result = validateDeployerPolicy(createValidRawPolicy(), {
      appDirs: ["/opt/codelens-app"],
      statRoot: okDirProbe,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.policy.projects).toHaveLength(1);
    const project = result.policy.projects[0];
    expect(project?.transmissionPolicy.allowSnippetTransmission).toBe(false);
    expect(project?.transmissionPolicy.approvedDestinations).toEqual([]);
  });

  it("validates config/codelens.policy.example.json cleanly", () => {
    const examplePath = path.resolve(
      import.meta.dirname,
      "../../config/codelens.policy.example.json",
    );
    const raw = JSON.parse(fs.readFileSync(examplePath, "utf8")) as unknown;
    const result = validateDeployerPolicy(raw, {
      appDirs: ["/opt/codelens-app"],
      statRoot: okDirProbe,
    });

    expect(result.ok).toBe(true);
  });

  it("rejects empty JSON, empty projects, and empty roots", () => {
    for (const bad of [
      null,
      {},
      createValidRawPolicy({ projects: [] }),
      createValidRawPolicy({
        projects: [
          {
            id: "empty-roots",
            displayName: "Empty Roots",
            roots: [],
            allowedBackends: ["opencode"],
          },
        ],
      }),
    ]) {
      const result = validateDeployerPolicy(bad, {
        appDirs: ["/opt/codelens-app"],
        statRoot: okDirProbe,
      });
      expect(result.ok).toBe(false);
    }
  });

  it("rejects wildcards, relative paths, dot-dot segments, double-encoded traversal, and Unicode slashes/dots", () => {
    const maliciousRoots = [
      "/srv/codelens/*",
      "/srv/codelens/app?",
      "relative/path/to/repo",
      "./local/repo",
      "../outside",
      "/srv/codelens/readonly/../etc",
      "/srv/codelens/readonly/%252e%252e%252fetc",
      "/srv/codelens/readonly/%2e%2e/etc",
      "/srv/codelens\uFF0Freadonly\uFF0Fapp",
      "/srv/codelens\u2215readonly\u2215app",
      "/srv/codelens/readonly/\uFF0E\uFF0E/etc",
      "/srv/codelens\\readonly\\app",
    ];

    for (const root of maliciousRoots) {
      const result = validateDeployerPolicy(
        createValidRawPolicy({
          projects: [
            {
              id: "bad-root",
              displayName: "Bad Root",
              roots: [root],
              allowedBackends: ["opencode"],
            },
          ],
        }),
        {
          appDirs: ["/opt/codelens-app"],
          statRoot: okDirProbe,
        },
      );

      expect(result.ok, `expected rejection for root: ${root}`).toBe(false);
    }
  });

  it("rejects / and system directories including /tmp itself", () => {
    const forbiddenRoots = [
      "/",
      "/etc",
      "/etc/nginx",
      "/proc",
      "/proc/self",
      "/sys",
      "/dev",
      "/usr",
      "/usr/local/src",
      "/var",
      "/var/log",
      "/root",
      "/root/repo",
      "/tmp",
    ];

    for (const root of forbiddenRoots) {
      const result = validateDeployerPolicy(
        createValidRawPolicy({
          projects: [
            {
              id: "sys-root",
              displayName: "System Root",
              roots: [root],
              allowedBackends: ["opencode"],
            },
          ],
        }),
        {
          appDirs: ["/opt/codelens-app"],
          statRoot: okDirProbe,
        },
      );

      expect(result.ok, `expected rejection for system root: ${root}`).toBe(false);
    }
  });

  it("rejects symlinks, ancestor symlinks, non-directories, and missing roots", () => {
    const probes: RootFsProbe[] = [
      { exists: false, isDirectory: false, isSymlink: false },
      {
        exists: true,
        isDirectory: false,
        isSymlink: false,
        realPath: "/srv/codelens/readonly/app",
      },
      { exists: true, isDirectory: true, isSymlink: true, realPath: "/srv/other/app" },
      { exists: true, isDirectory: true, isSymlink: false, realPath: "/srv/real-target/app" },
    ];

    for (const probe of probes) {
      const result = validateDeployerPolicy(createValidRawPolicy(), {
        appDirs: ["/opt/codelens-app"],
        statRoot: () => probe,
      });
      expect(result.ok).toBe(false);
    }
  });

  it("rejects overlap with self app install directories", () => {
    const result = validateDeployerPolicy(
      createValidRawPolicy({
        projects: [
          {
            id: "self-overlap",
            displayName: "Self Overlap",
            roots: ["/opt/codelens-app/src"],
            allowedBackends: ["opencode"],
          },
        ],
      }),
      {
        appDirs: ["/opt/codelens-app"],
        statRoot: okDirProbe,
      },
    );

    expect(result.ok).toBe(false);
  });

  it("rejects intra-project and cross-project parent/child overlaps while accepting sibling prefix non-collision", () => {
    // Sibling prefix non-collision MUST be accepted (RF-1)
    expect(pathsOverlap("/srv/codelens/readonly/app", "/srv/codelens/readonly/app-2")).toBe(false);
    expect(pathsOverlap("/srv/codelens/readonly/app", "/srv/codelens/readonly/app/sub")).toBe(true);

    const siblingResult = validateDeployerPolicy(
      createValidRawPolicy({
        projects: [
          {
            id: "proj-a",
            displayName: "Project A",
            roots: ["/srv/codelens/readonly/app"],
            allowedBackends: ["opencode"],
          },
          {
            id: "proj-b",
            displayName: "Project B",
            roots: ["/srv/codelens/readonly/app-2"],
            allowedBackends: ["opencode"],
          },
        ],
      }),
      {
        appDirs: ["/opt/codelens-app"],
        statRoot: okDirProbe,
      },
    );
    expect(siblingResult.ok).toBe(true);

    // Intra-project parent/child overlap MUST be rejected
    const intraOverlap = validateDeployerPolicy(
      createValidRawPolicy({
        projects: [
          {
            id: "proj-intra",
            displayName: "Intra Overlap",
            roots: ["/srv/codelens/readonly/app", "/srv/codelens/readonly/app/sub"],
            allowedBackends: ["opencode"],
          },
        ],
      }),
      {
        appDirs: ["/opt/codelens-app"],
        statRoot: okDirProbe,
      },
    );
    expect(intraOverlap.ok).toBe(false);

    // Cross-project parent/child overlap MUST be rejected
    const crossOverlap = validateDeployerPolicy(
      createValidRawPolicy({
        projects: [
          {
            id: "proj-a",
            displayName: "Project A",
            roots: ["/srv/codelens/readonly/app"],
            allowedBackends: ["opencode"],
          },
          {
            id: "proj-b",
            displayName: "Project B",
            roots: ["/srv/codelens/readonly/app/sub"],
            allowedBackends: ["opencode"],
          },
        ],
      }),
      {
        appDirs: ["/opt/codelens-app"],
        statRoot: okDirProbe,
      },
    );
    expect(crossOverlap.ok).toBe(false);
  });

  it("rejects unsafe extraSafeTextExtensions such as .env, .pem, .key, and .json", () => {
    for (const unsafeExt of [".env", ".pem", ".key", ".json", ".ENV", ".p12"]) {
      const result = validateDeployerPolicy(
        createValidRawPolicy({
          extraSafeTextExtensions: [unsafeExt],
        }),
        {
          appDirs: ["/opt/codelens-app"],
          statRoot: okDirProbe,
        },
      );
      expect(result.ok, `expected rejection for unsafe extension: ${unsafeExt}`).toBe(false);
    }
  });
});

describe("loadDeployerPolicyFromFile", () => {
  it("loads a valid policy file from disk and verifies real directories", () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "codelens-policy-test-"));
    tempDirs.push(baseDir);

    const repoDir = path.join(baseDir, "readonly-repo");
    fs.mkdirSync(repoDir, { recursive: true });
    const realRepoDir = fs.realpathSync(repoDir);

    const policyFile = path.join(baseDir, "policy.json");
    fs.writeFileSync(
      policyFile,
      JSON.stringify(
        createValidRawPolicy({
          projects: [
            {
              id: "fixture-proj",
              displayName: "Fixture Project",
              roots: [realRepoDir],
              allowedBackends: ["opencode"],
            },
          ],
        }),
      ),
      "utf8",
    );

    const policy = loadDeployerPolicyFromFile(policyFile, ["/opt/codelens-app"]);
    expect(policy.projects[0]?.roots).toEqual([realRepoDir]);
  });

  it("throws when policy file points to a symlinked root", () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "codelens-policy-symlink-"));
    tempDirs.push(baseDir);

    const targetDir = path.join(baseDir, "target");
    const linkDir = path.join(baseDir, "symlink-repo");
    fs.mkdirSync(targetDir, { recursive: true });
    fs.symlinkSync(targetDir, linkDir);

    const policyFile = path.join(baseDir, "policy.json");
    fs.writeFileSync(
      policyFile,
      JSON.stringify(
        createValidRawPolicy({
          projects: [
            {
              id: "symlink-proj",
              displayName: "Symlink Project",
              roots: [linkDir],
              allowedBackends: ["opencode"],
            },
          ],
        }),
      ),
      "utf8",
    );

    expect(() => loadDeployerPolicyFromFile(policyFile, ["/opt/codelens-app"])).toThrow();
  });
});
