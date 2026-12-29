import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BackendId } from "@/domain/types";
import { createAdapterRegistry } from "@/services/inference/adapters/registry";
import { createInferenceClient, InferenceClientError } from "@/services/inference/client";
import { createInferenceServer } from "@/services/inference/server";
import type {
  AdapterBackendConfig,
  AdapterDiagnoseInput,
  InferenceRuntimeConfig,
} from "@/services/inference/types";

const FIXTURES_DIR = path.resolve(import.meta.dirname, "../fixtures/fake-adapters");

const FAKE_BINARIES: Record<BackendId, string> = {
  opencode: path.join(FIXTURES_DIR, "fake-opencode.mjs"),
  agy: path.join(FIXTURES_DIR, "fake-agy.mjs"),
  codex: path.join(FIXTURES_DIR, "fake-codex.mjs"),
};

const SAMPLE_INPUT: AdapterDiagnoseInput = {
  projectId: "demo-project",
  sanitizedQuestion: "为什么任务完成后进度汇总没有自动更新？",
  allowedModuleAliases: ["进度汇总模块", "状态流转模块"],
  snippets: [
    {
      id: "EV-1",
      kind: "wiki",
      moduleAlias: "进度汇总模块",
      title: "进度汇总规则",
      excerpt: "子任务完成后应自动触发进度汇总重算。",
      hasConflictHint: false,
    },
    {
      id: "EV-2",
      kind: "source",
      moduleAlias: "进度汇总模块",
      title: "状态变更处理线索",
      excerpt: "状态变更回调未触发重算任务队列。",
      hasConflictHint: false,
    },
  ],
};

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code !== "ESRCH";
  }
}

describe("Inference Adapters & Isolated Local IPC Server", () => {
  const tempDirs: string[] = [];
  const savedEnv: Record<string, string | undefined> = {};

  function setEnv(key: string, value: string | undefined): void {
    if (!(key in savedEnv)) {
      savedEnv[key] = process.env[key];
    }
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function buildRuntimeConfig(
    overrides?: Partial<InferenceRuntimeConfig> & {
      backendOverrides?: Partial<Record<BackendId, Partial<AdapterBackendConfig>>>;
    },
  ): InferenceRuntimeConfig {
    const backends: AdapterBackendConfig[] = (["opencode", "agy", "codex"] as const).map((id) => ({
      id,
      displayName: `Fake ${id}`,
      binaryPath: FAKE_BINARIES[id],
      defaultDestination: "local-test",
      timeoutMs: 5000,
      authEnvVarNames: ["FAKE_MODE", "FAKE_CAPTURE_FILE", "FAKE_GRANDCHILD_PID_FILE"],
      ...overrides?.backendOverrides?.[id],
    }));

    return {
      backends,
      isolationVerified: true,
      forbiddenProbePaths: [],
      probeTimeoutMs: 3000,
      ...overrides,
    };
  }

  afterEach(() => {
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
      delete savedEnv[key];
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  describe.each(["opencode", "agy", "codex"] as const)("adapter contract: %s", (backendId) => {
    it("runs in isolated 0700 temp workdir, strips host secrets, passes restricted flags & stdin, and cleans up workdir", async () => {
      const testDir = makeTempDir(`codelens-test-${backendId}-`);
      const captureFile = path.join(testDir, "capture.json");

      setEnv("FAKE_MODE", "ok");
      setEnv("FAKE_CAPTURE_FILE", captureFile);
      setEnv("DATABASE_URL", "postgres://super-secret-db/prod");
      setEnv("CODELENS_INTERNAL_AUTH_TOKEN", "internal-secret-token-999");
      setEnv("CODELENS_INTERNAL_TOKEN", "internal-token-888");
      setEnv("UNRELATED_HOST_SECRET", "do-not-leak-me");

      const registry = createAdapterRegistry(buildRuntimeConfig());
      const probeResults = await registry.probeAll();
      const probe = probeResults.find((p) => p.backendId === backendId);
      expect(probe?.available).toBe(true);
      expect(probe?.isolationVerified).toBe(true);
      expect(probe?.version).toContain("fake");

      const result = await registry.diagnose(backendId, SAMPLE_INPUT);
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.backendId).toBe(backendId);
      expect(result.output).toEqual({
        outcome: "likely_cause",
        confidence: "high",
        moduleAlias: "进度汇总模块",
        categoryCode: "recalculation_not_triggered",
        actionCode: "verify_state_change_events",
        evidenceIds: ["EV-1", "EV-2"],
      });

      const captured = JSON.parse(fs.readFileSync(captureFile, "utf8")) as {
        argv: string[];
        cwd: string;
        cwdMode: number;
        envKeys: string[];
        stdinText: string;
        opencodeConfigContent?: string | null;
        settingsContent?: string | null;
        schemaContent?: string | null;
      };

      // Isolated 0700 workdir was used and deleted after return
      expect(captured.cwdMode).toBe(0o700);
      expect(fs.existsSync(captured.cwd)).toBe(false);

      // Prompt passed via stdin
      expect(captured.stdinText).toContain("EV-1");
      expect(captured.stdinText).toContain("进度汇总模块");

      // Host secrets NOT present in child env
      expect(captured.envKeys).not.toContain("DATABASE_URL");
      expect(captured.envKeys).not.toContain("CODELENS_INTERNAL_AUTH_TOKEN");
      expect(captured.envKeys).not.toContain("CODELENS_INTERNAL_TOKEN");
      expect(captured.envKeys).not.toContain("UNRELATED_HOST_SECRET");

      // Adapter-specific restricted flags
      if (backendId === "codex") {
        expect(captured.argv).toEqual(
          expect.arrayContaining([
            "exec",
            "--sandbox",
            "read-only",
            "--ephemeral",
            "--ignore-user-config",
            "--ignore-rules",
            "--web-search",
            "disabled",
            "--no-read-memories",
            "--no-subagents",
            "--skip-git-repo-check",
            "-C",
            "--output-schema",
            "-o",
            "-",
          ]),
        );
        expect(captured.schemaContent).toContain("recalculation_not_triggered");
      } else if (backendId === "agy") {
        expect(captured.argv).toEqual(
          expect.arrayContaining([
            "--print",
            "--no-server",
            "--sandbox",
            "--disable-slash-commands",
            "--output-format",
            "json",
            "--json-schema",
            "--settings",
            "--print-timeout",
          ]),
        );
        expect(captured.settingsContent).toBeTruthy();
        expect(captured.schemaContent).toContain("recalculation_not_triggered");
      } else if (backendId === "opencode") {
        expect(captured.argv).toEqual(["run", "--format", "json"]);
        expect(captured.opencodeConfigContent).toBeTruthy();
        const ocCfg = JSON.parse(captured.opencodeConfigContent ?? "{}") as Record<string, unknown>;
        expect(ocCfg["autoupdate"]).toBe(false);
        expect(ocCfg["mcp"]).toEqual({});
      }
    });

    it("kills entire process group (child + grandchild), deletes temp workdir, and leaks zero stderr on timeout (RF-5)", async () => {
      const testDir = makeTempDir(`codelens-rf5-${backendId}-`);
      const captureFile = path.join(testDir, "capture.json");
      const pidFile = path.join(testDir, "pids.json");

      setEnv("FAKE_MODE", "hang_with_child");
      setEnv("FAKE_CAPTURE_FILE", captureFile);
      setEnv("FAKE_GRANDCHILD_PID_FILE", pidFile);

      const registry = createAdapterRegistry(
        buildRuntimeConfig({
          backendOverrides: {
            [backendId]: { timeoutMs: 600 },
          },
        }),
      );

      const result = await registry.diagnose(backendId, { ...SAMPLE_INPUT, timeoutMs: 600 });
      expect(result.ok).toBe(false);
      if (result.ok) return;

      expect(result.status).toBe("backend_unavailable");
      expect(result.errorCode).toBe("timeout");

      // Returned object must contain ZERO stderr text or secret token
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain("FAKE_SECRET_TOKEN_XYZ");
      expect(serialized).not.toContain("FATAL");

      // Both child and grandchild PIDs must be dead (ESRCH)
      const pids = JSON.parse(fs.readFileSync(pidFile, "utf8")) as {
        childPid: number;
        grandchildPid: number;
      };
      expect(isProcessAlive(pids.childPid)).toBe(false);
      expect(isProcessAlive(pids.grandchildPid)).toBe(false);

      // Temp workdir cleaned up
      const captured = JSON.parse(fs.readFileSync(captureFile, "utf8")) as { cwd: string };
      expect(fs.existsSync(captured.cwd)).toBe(false);
    });

    it("rejects malformed, extra_field, and prompt_leak outputs without returning raw model text", async () => {
      for (const mode of ["malformed", "extra_field", "prompt_leak"] as const) {
        setEnv("FAKE_MODE", mode);
        const registry = createAdapterRegistry(buildRuntimeConfig());
        const result = await registry.diagnose(backendId, SAMPLE_INPUT);

        expect(result.ok).toBe(false);
        if (result.ok) continue;

        expect(result.status).toBe("insufficient_evidence");
        expect(result.errorCode).toBe("invalid_model_output");
        const serialized = JSON.stringify(result);
        expect(serialized).not.toContain("leaked");
        expect(serialized).not.toContain("/srv/");
        expect(serialized).not.toContain("recalcProgress");
        expect(serialized).not.toContain("/etc/passwd");
      }
    });

    it("leaks zero stderr secret on non-zero exit (stderr_secret)", async () => {
      setEnv("FAKE_MODE", "stderr_secret");
      const registry = createAdapterRegistry(buildRuntimeConfig());
      const result = await registry.diagnose(backendId, SAMPLE_INPUT);

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.status).toBe("backend_unavailable");
      expect(JSON.stringify(result)).not.toContain("FAKE_SECRET_TOKEN_XYZ");
    });
  });

  describe("capability & isolation pre-flight (fail closed, no silent fallback)", () => {
    it("fails closed when binary is missing and never falls back to another healthy adapter", async () => {
      setEnv("FAKE_MODE", "ok");
      const registry = createAdapterRegistry(
        buildRuntimeConfig({
          backendOverrides: {
            codex: { binaryPath: "/nonexistent/codelens-missing-codex-bin" },
          },
        }),
      );

      const probes = await registry.probeAll();
      expect(probes.find((p) => p.backendId === "codex")?.available).toBe(false);
      expect(probes.find((p) => p.backendId === "agy")?.available).toBe(true);

      const res = await registry.diagnose("codex", SAMPLE_INPUT);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.backendId).toBe("codex");
        expect(res.status).toBe("backend_unavailable");
      }
    });

    it("fails closed when required restriction flag is missing from --help", async () => {
      setEnv("FAKE_MODE", "missing_flag");
      const registry = createAdapterRegistry(buildRuntimeConfig());

      const probes = await registry.probeAll();
      for (const p of probes) {
        expect(p.available).toBe(false);
      }

      const res = await registry.diagnose("agy", SAMPLE_INPUT);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.status).toBe("backend_unavailable");
        expect(res.errorCode).toBe("capability_unsupported");
      }
    });

    it("fails closed when isolation check detects a readable forbidden path or unverified isolation", async () => {
      const forbiddenDir = makeTempDir("codelens-forbidden-");
      const forbiddenFile = path.join(forbiddenDir, "secret-code.ts");
      fs.writeFileSync(forbiddenFile, "export const secret = 1;", "utf8");

      setEnv("FAKE_MODE", "ok");

      const registryReadable = createAdapterRegistry(
        buildRuntimeConfig({
          isolationVerified: true,
          forbiddenProbePaths: [forbiddenFile],
        }),
      );
      const probes1 = await registryReadable.probeAll();
      expect(probes1.every((p) => !p.available && !p.isolationVerified)).toBe(true);

      const res1 = await registryReadable.diagnose("opencode", SAMPLE_INPUT);
      expect(res1.ok).toBe(false);
      if (!res1.ok) {
        expect(res1.status).toBe("backend_unavailable");
        expect(res1.errorCode).toBe("isolation_failed");
      }

      const registryUnverified = createAdapterRegistry(
        buildRuntimeConfig({
          isolationVerified: false,
        }),
      );
      const res2 = await registryUnverified.diagnose("opencode", SAMPLE_INPUT);
      expect(res2.ok).toBe(false);
      if (!res2.ok) {
        expect(res2.status).toBe("backend_unavailable");
        expect(res2.errorCode).toBe("isolation_failed");
      }
    });
  });

  describe("Inference HTTP-over-UDS server & client", () => {
    it("enforces internal auth token (401 on invalid), serves /health, /backends, and /diagnose over UDS", async () => {
      const sockDir = makeTempDir("codelens-inf-sock-");
      const socketPath = path.join(sockDir, "inference.sock");
      const authToken = "test-inference-internal-token-abc123";

      setEnv("FAKE_MODE", "ok");
      const registry = createAdapterRegistry(buildRuntimeConfig());
      const server = createInferenceServer({
        registry,
        authToken,
        listenTarget: socketPath,
      });

      await server.start();
      try {
        // Socket permissions must be 0600
        const mode = fs.statSync(socketPath).mode & 0o777;
        expect(mode).toBe(0o600);

        // Unauthorized client receives 401
        const badClient = createInferenceClient({
          target: socketPath,
          authToken: "wrong-token",
        });
        await expect(badClient.health()).rejects.toSatisfy(
          (err: unknown) => err instanceof InferenceClientError && err.statusCode === 401,
        );
        await expect(badClient.listBackends()).rejects.toSatisfy(
          (err: unknown) => err instanceof InferenceClientError && err.statusCode === 401,
        );

        // Authorized client succeeds
        const client = createInferenceClient({
          target: socketPath,
          authToken,
        });

        const health = await client.health();
        expect(health).toEqual({
          status: "ok",
          service: "inference",
          backendCount: 3,
        });

        const backends = await client.listBackends();
        expect(backends.backends).toHaveLength(3);
        expect(backends.backends.every((b) => b.available && b.isolationVerified)).toBe(true);

        const diag = await client.diagnose({
          backendId: "codex",
          ...SAMPLE_INPUT,
        });
        expect(diag.ok).toBe(true);
        if (diag.ok) {
          expect(diag.backendId).toBe("codex");
          expect(diag.output.moduleAlias).toBe("进度汇总模块");
        }
      } finally {
        await server.close();
      }
    });
  });
});
