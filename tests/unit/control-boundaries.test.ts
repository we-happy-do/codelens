import { it, expect, vi } from "vitest";
import fs from "node:fs";
import { sanitizeQuestion } from "@/domain/sanitization";
import { validateDeployerPolicy } from "@/domain/policy";
import { openConfinedRoot } from "@/security/fd-confined-fs";
import { buildPublicMetadata } from "@/services/retrieval/server";
import { retrieveProjectEvidence } from "@/services/retrieval/retriever";
import { loadWebConfigFromEnv } from "@/services/web/config";
import { verifySameOrigin } from "@/services/web/auth-service";
import { createDbPool } from "@/data/pool";
import { runStartupProbe } from "../../scripts/startup-probe";
const env = {
  NODE_ENV: "production",
  DATABASE_URL: "synthetic",
  CODELENS_INTERNAL_TOKEN: "synthetic",
} as const;
it("rejects weak production salt", () => expect(() => loadWebConfigFromEnv(env)).toThrow(/SALT/));
it("blocks missing production salt during probe", async () => {
  const res = await runStartupProbe({ env: { NODE_ENV: "production" } });
  expect(res.checks.separation.ok).toBe(false);
});
it("rejects short TTL", () =>
  expect(() =>
    loadWebConfigFromEnv({
      ...env,
      CODELENS_SESSION_TTL_MS: "30000",
      CODELENS_FINGERPRINT_SALT: "a".repeat(32),
    }),
  ).toThrow(/TTL/));
it("checks scheme", () =>
  expect(
    verifySameOrigin(
      new Request("https://local", { headers: { host: "local", origin: "http://local" } }),
    ),
  ).toBe(false));
it("handles idle pool errors without leaking messages", async () => {
  const pool = createDbPool("postgres://localhost/test");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(() => pool.emit("error", Error("marker"))).not.toThrow();
    expect(JSON.stringify(log.mock.calls)).not.toContain("marker");
  } finally {
    log.mockRestore();
    await pool.end();
  }
});
it("preserves ordinary percentages", () =>
  expect(sanitizeQuestion("进度为50%20分钟后仍未变化").normalized).toContain("20分钟"));
it("removes arbitrary relative paths", () =>
  expect(sanitizeQuestion("查看 modules/orders/report.ts").normalized).toBe("查看"));
it("rejects substituted root ancestors", () => {
  const d = fs.mkdtempSync("/tmp/root-");
  try {
    fs.mkdirSync(d + "/real/project", { recursive: true });
    fs.symlinkSync(d + "/real", d + "/alias");
    expect(() => openConfinedRoot(d + "/alias/project").close()).toThrow();
  } finally {
    fs.rmSync(d, { recursive: true });
  }
});
function policy(dir: string, count = 0) {
  return validateDeployerPolicy(
    {
      schemaVersion: 1,
      backends: [
        {
          id: "codex",
          displayName: "test",
          binaryPath: "/bin/missing",
          defaultDestination: "local",
          timeoutMs: 10000,
        },
      ],
      projects: [
        {
          id: "demo",
          displayName: "demo",
          allowedBackends: ["codex"],
          roots: [dir],
          moduleAliases: Array.from({ length: count }, (_, i) => ({
            alias: "module" + i,
            pathPrefixes: ["src/" + i],
          })),
        },
      ],
    },
    {
      appDirs: ["/opt/app"],
      statRoot: (realPath) => ({ exists: true, isDirectory: true, isSymlink: false, realPath }),
    },
  );
}
it("counts fallback alias against IPC limit", () => expect(policy("/srv/demo", 64).ok).toBe(false));
it("publishes fallback alias and accounts for decimal conflicts, titles and rejected reads", () => {
  const d = fs.mkdtempSync("/tmp/project-");
  try {
    const result = policy(d);
    if (!result.ok) throw Error(JSON.stringify(result));
    fs.mkdirSync(d + "/docs/wiki", { recursive: true });
    const page = "---\ntitle: " + "测试".repeat(120) + "\n---\nthreshold = 1.25";
    fs.writeFileSync(d + "/docs/wiki/page.md", page);
    fs.writeFileSync(d + "/docs/wiki/index.md", Buffer.alloc(5));
    fs.writeFileSync(d + "/binary.ts", Buffer.alloc(8));
    fs.writeFileSync(d + "/rule.ts", "threshold = 1.75");
    const r = retrieveProjectEvidence(
      result.policy,
      { projectId: "demo", sanitizedQuestion: "threshold" },
      { hashSecret: "synthetic" },
    );
    expect
      .soft(buildPublicMetadata(result.policy).projects[0]?.publicModules)
      .toContain("通用业务模块");
    expect.soft(r.stats.totalBytesRead).toBe(Buffer.byteLength(page) + 13 + 16);
    expect.soft(r.snippets.some((s) => s.hasConflictHint)).toBe(true);
    expect.soft(r.snippets.find((s) => s.kind === "wiki")?.title.length).toBeLessThanOrEqual(200);
    expect
      .soft(r.stats.snippetBytesTotal)
      .toBe(r.snippets.reduce((n, s) => n + Buffer.byteLength(s.title + s.excerpt), 0));
  } finally {
    fs.rmSync(d, { recursive: true });
  }
});
it("retains context around encoded paths and removes Unicode relative filenames", () => {
  expect
    .soft(sanitizeQuestion("进度异常，modules%252Fuser%252Ffile.ts，仍在加载").normalized)
    .toContain("仍在加载");
  expect.soft(sanitizeQuestion("检查 模块/订单/结算.ts").normalized).toBe("检查");
});
it("rejects explicit blank lifetime", () => {
  expect(() =>
    loadWebConfigFromEnv({
      ...env,
      CODELENS_SESSION_TTL_MS: " ",
      CODELENS_FINGERPRINT_SALT: "a".repeat(32),
    }),
  ).toThrow(/TTL/);
});
