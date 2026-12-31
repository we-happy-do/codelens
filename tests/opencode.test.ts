import type { ChildProcess } from "node:child_process";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const spawnedChildren: ChildProcess[] = [];

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      const child = actual.spawn(...args);
      spawnedChildren.push(child);
      return child;
    },
  };
});

import { checkOpenCodeHealth, runOpenCode } from "@/lib/opencode";
import type { AppConfig } from "@/lib/config";

function waitForStderrMarker(
  child: ChildProcess,
  marker: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (buffer.includes(marker)) {
        cleanup();
        resolve();
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(
        new Error(
          `Child exited (code=${code}, signal=${signal}) before emitting ${marker}`,
        ),
      );
    };
    const cleanup = () => {
      child.stderr?.off("data", onData);
      child.off("exit", onExit);
    };
    child.stderr?.on("data", onData);
    child.once("exit", onExit);
  });
}

function waitForChildExit(
  child: ChildProcess,
  timeoutMs = 2_000,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({
      code: child.exitCode,
      signal: child.signalCode,
    });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for child PID ${child.pid} to exit`));
    }, timeoutMs);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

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
  beforeEach(() => {
    spawnedChildren.length = 0;
  });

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

  it("settles promptly on timeout and SIGKILLs a child that ignores SIGTERM", async () => {
    let child: ChildProcess | undefined;
    vi.useFakeTimers();
    try {
      const runPromise = runOpenCode(
        { ...stubConfig, timeoutMs: 200 },
        "__TEST_IGNORE_SIGTERM__",
      );

      child = spawnedChildren.at(-1);
      expect(child).toBeDefined();
      await waitForStderrMarker(child!, "__TEST_SIGTERM_ARMED__");

      await vi.advanceTimersByTimeAsync(200);
      const res = await runPromise;
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("TIMEOUT");
      }

      await vi.advanceTimersByTimeAsync(500);
      vi.useRealTimers();

      const exit = await waitForChildExit(child!, 2_000);
      expect(exit.signal).toBe("SIGKILL");
    } finally {
      vi.useRealTimers();
      if (child && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Child may have exited concurrently.
        }
        await waitForChildExit(child, 2_000).catch(() => {});
      }
    }
  });

  it("preserves OUTPUT_POLICY_VIOLATION when stdout exceeds limit even if child ignores SIGTERM", async () => {
    const startedAt = Date.now();
    const res = await runOpenCode(
      { ...stubConfig, timeoutMs: 5_000 },
      "__TEST_OVERFLOW_IGNORE_SIGTERM__",
    );
    const elapsed = Date.now() - startedAt;
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("OUTPUT_POLICY_VIOLATION");
    }
    expect(elapsed).toBeLessThan(2000);

    const child = spawnedChildren.at(-1);
    expect(child).toBeDefined();
    const exit = await waitForChildExit(child!, 2_000);
    expect(exit.signal).toBe("SIGKILL");
  });

  it("parses multi-step run --format json NDJSON event stream and extracts final answer", async () => {
    const jsonStreamConfig: AppConfig = {
      ...stubConfig,
      opencodeArgs: [FAKE_OPENCODE_SCRIPT, "run", "--format", "json"],
    };
    const res = await runOpenCode(jsonStreamConfig, "支付回调超时原因？");
    expect(res.ok).toBe(true);
    if (res.ok) {
      const parsed = JSON.parse(res.stdout) as { status: string };
      expect(parsed.status).toBe("answered");
    }
  });

  it("rejects error, truncated, and ambiguous NDJSON event streams in --format json mode", async () => {
    const jsonStreamConfig: AppConfig = {
      ...stubConfig,
      opencodeArgs: [FAKE_OPENCODE_SCRIPT, "run", "--format", "json"],
    };

    const errRes = await runOpenCode(jsonStreamConfig, "__TEST_STREAM_ERROR__");
    expect(errRes.ok).toBe(false);

    const truncatedRes = await runOpenCode(
      jsonStreamConfig,
      "__TEST_STREAM_TRUNCATED__",
    );
    expect(truncatedRes.ok).toBe(false);
    if (!truncatedRes.ok) {
      expect(truncatedRes.code).toBe("OUTPUT_POLICY_VIOLATION");
    }

    const ambiguousRes = await runOpenCode(
      jsonStreamConfig,
      "__TEST_STREAM_AMBIGUOUS__",
    );
    expect(ambiguousRes.ok).toBe(false);
    if (!ambiguousRes.ok) {
      expect(ambiguousRes.code).toBe("OUTPUT_POLICY_VIOLATION");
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

  it("reports degraded when relative interpreter script is missing", async () => {
    const health = await checkOpenCodeHealth({
      CODELENS_HOME_REPO_DIR: FAKE_REPO_DIR,
      CODELENS_OPENCODE_BIN: process.execPath,
      CODELENS_OPENCODE_ARGS: JSON.stringify(["./does-not-exist-stub.mjs"]),
      CODELENS_TIMEOUT_MS: "5000",
    });
    expect(health.status).toBe("degraded");
    expect(health.repoReady).toBe(true);
    expect(health.opencodeReady).toBe(false);
  });

  it("reports degraded when interpreter script fails --version probe", async () => {
    const health = await checkOpenCodeHealth({
      CODELENS_HOME_REPO_DIR: FAKE_REPO_DIR,
      CODELENS_OPENCODE_BIN: process.execPath,
      CODELENS_OPENCODE_ARGS: JSON.stringify([
        FAKE_OPENCODE_SCRIPT,
        "--fail-version",
      ]),
      CODELENS_TIMEOUT_MS: "5000",
    });
    expect(health.status).toBe("degraded");
    expect(health.repoReady).toBe(true);
    expect(health.opencodeReady).toBe(false);
  });

  it("reports degraded without leaking paths when env is missing", async () => {
    const health = await checkOpenCodeHealth({});
    expect(health.status).toBe("degraded");
    expect(health.repoReady).toBe(false);
    expect(health.opencodeReady).toBe(false);
  });
});
