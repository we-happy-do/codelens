import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkOpenCodeHealth, runOpenCode } from "@/lib/opencode";
import type { AppConfig } from "@/lib/config";

const FAKE_REPO_DIR = path.resolve(
  process.cwd(),
  "tests/fixtures/fake-home-repo",
);
const FAKE_OPENCODE_SCRIPT = path.resolve(
  process.cwd(),
  "tests/fixtures/fake-opencode.mjs",
);

const stubConfig: AppConfig = {
  homeRepoDir: FAKE_REPO_DIR,
  opencodeBin: process.execPath,
  opencodeArgs: [FAKE_OPENCODE_SCRIPT],
  timeoutMs: 5_000,
};

describe("runOpenCode", () => {
  it("runs stub with array args and returns stdout", async () => {
    const res = await runOpenCode(stubConfig, "支付回调超时原因？");
    expect(res.ok).toBe(true);
    if (res.ok) {
      const parsed = JSON.parse(res.stdout) as { status: string };
      expect(parsed.status).toBe("answered");
    }
  });

  it("returns TIMEOUT when process exceeds timeoutMs", async () => {
    const res = await runOpenCode(
      { ...stubConfig, timeoutMs: 250 },
      "__TEST_TIMEOUT__",
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("TIMEOUT");
    }
  });

  it("returns BACKEND_UNAVAILABLE on non-zero exit without leaking stderr", async () => {
    const res = await runOpenCode(stubConfig, "__TEST_EXIT_ERROR__");
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("BACKEND_UNAVAILABLE");
      expect(res.message).not.toContain("/secret/internal/path");
    }
  });
});

describe("checkOpenCodeHealth", () => {
  it("reports ok when HomeRepo and OpenCode CLI are ready", async () => {
    const health = await checkOpenCodeHealth({
      CODELENS_HOME_REPO_DIR: FAKE_REPO_DIR,
      CODELENS_OPENCODE_BIN: process.execPath,
      CODELENS_OPENCODE_ARGS: JSON.stringify([FAKE_OPENCODE_SCRIPT]),
      CODELENS_TIMEOUT_MS: "5000",
    });
    expect(health.status).toBe("ok");
    expect(health.repoReady).toBe(true);
    expect(health.opencodeReady).toBe(true);
    const serialized = JSON.stringify(health);
    expect(serialized).not.toContain(FAKE_REPO_DIR);
    expect(serialized).not.toContain(FAKE_OPENCODE_SCRIPT);
  });

  it("reports degraded without leaking paths when env is missing", async () => {
    const health = await checkOpenCodeHealth({});
    expect(health.status).toBe("degraded");
    expect(health.repoReady).toBe(false);
    expect(health.opencodeReady).toBe(false);
  });
});
