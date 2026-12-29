import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_PATH = "/usr/local/bin:/usr/bin:/bin";
const DEFAULT_MAX_STDOUT_BYTES = 256 * 1024;
const DEFAULT_KILL_GRACE_MS = 200;

const HARD_DENIED_ENV_VARS = new Set([
  "DATABASE_URL",
  "PGPASSWORD",
  "PGUSER",
  "PGHOST",
  "CODELENS_INTERNAL_TOKEN",
  "CODELENS_INTERNAL_AUTH_TOKEN",
  "CODELENS_SESSION_SECRET",
  "CODELENS_HASH_SECRET",
  "CODELENS_POLICY_PATH",
]);

export interface MinimalEnvOptions {
  workdir: string;
  extraAllowedEnvVars?: readonly string[];
  staticOverrides?: Readonly<Record<string, string>>;
  sourceEnv?: NodeJS.ProcessEnv;
}

export interface SubprocessOptions {
  socketPath?: string;
  binaryPath: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  stdin?: string;
  timeoutMs: number;
  maxStdoutBytes?: number;
  killGraceMs?: number;
}

export interface SubprocessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  timedOut: boolean;
  stdoutTruncated: boolean;
  spawnFailed: boolean;
  durationMs: number;
}

export interface IsolationProbeOptions {
  isolationVerified?: boolean;
  forbiddenProbePaths?: readonly string[];
  env?: NodeJS.ProcessEnv;
}

export interface IsolationProbeResult {
  verified: boolean;
  reason?: string;
}

export async function withIsolatedWorkdir<T>(fn: (workdir: string) => Promise<T>): Promise<T> {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "codelens-inf-"));
  fs.chmodSync(workdir, 0o700);
  try {
    return await fn(workdir);
  } finally {
    try {
      fs.rmSync(workdir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup; never throw secrets or paths
    }
  }
}

export function buildMinimalAdapterEnv(opts: MinimalEnvOptions): Record<string, string> {
  const source = opts.sourceEnv ?? process.env;
  const xdgConfig = path.join(opts.workdir, ".config");
  const xdgCache = path.join(opts.workdir, ".cache");
  const xdgData = path.join(opts.workdir, ".local", "share");
  const xdgState = path.join(opts.workdir, ".local", "state");

  const env: Record<string, string> = {
    PATH: source["PATH"] ?? DEFAULT_PATH,
    LANG: source["LANG"] ?? "C.UTF-8",
    LC_ALL: source["LC_ALL"] ?? "C.UTF-8",
    HOME: opts.workdir,
    TMPDIR: opts.workdir,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_CACHE_HOME: xdgCache,
    XDG_DATA_HOME: xdgData,
    XDG_STATE_HOME: xdgState,
    NO_COLOR: "1",
  };

  if (opts.extraAllowedEnvVars) {
    for (const rawName of opts.extraAllowedEnvVars) {
      const name = rawName.trim();
      if (
        !/^(?:FAKE_[A-Z_]+|[A-Z0-9_]+_(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN))$/.test(name) ||
        name.startsWith("CODELENS_") ||
        HARD_DENIED_ENV_VARS.has(name)
      ) {
        continue;
      }
      const val = source[name];
      if (typeof val === "string") {
        env[name] = val;
      }
    }
  }

  if (opts.staticOverrides) {
    for (const [k, v] of Object.entries(opts.staticOverrides)) {
      if (!HARD_DENIED_ENV_VARS.has(k)) {
        env[k] = v;
      }
    }
  }

  return env;
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Process already exited
    }
  }
}

function isProcessGroupAlive(pid: number | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function waitForProcessGroupExit(pid: number | undefined, maxWaitMs = 1000): Promise<void> {
  if (!pid || pid <= 0) return;
  const deadline = Date.now() + maxWaitMs;
  while (isProcessGroupAlive(pid) && Date.now() < deadline) {
    killProcessGroup(pid, "SIGKILL");
    await new Promise<void>((r) => setTimeout(r, 20));
  }
}

export function runIsolatedSubprocess(opts: SubprocessOptions): Promise<SubprocessResult> {
  const startedAt = Date.now();
  const maxStdoutBytes = opts.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES;
  const killGraceMs = opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS;

  return new Promise<SubprocessResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdoutTruncated = false;
    let totalStdoutBytes = 0;
    const stdoutChunks: Buffer[] = [];

    let timeoutTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    let child: ReturnType<typeof spawn>;
    try {
      if (!opts.socketPath || !path.isAbsolute(opts.binaryPath)) throw new Error("route_denied");
      const launcher = fileURLToPath(new URL("./route-launcher.py", import.meta.url));
      child = spawn(
        "/usr/bin/python3",
        ["-IS", launcher, opts.socketPath, opts.binaryPath, ...opts.args],
        {
          cwd: opts.cwd,
          env: opts.env as NodeJS.ProcessEnv,
          shell: false,
          detached: true,
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
    } catch {
      resolve({
        exitCode: null,
        signal: null,
        stdout: "",
        timedOut: false,
        stdoutTruncated: false,
        spawnFailed: true,
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    const cleanupTimers = (): void => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };

    const terminateGroup = (): void => {
      killProcessGroup(child.pid, "SIGTERM");
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killProcessGroup(child.pid, "SIGKILL");
          child.stdout?.destroy();
          child.stderr?.destroy();
        }, killGraceMs);
        killTimer.unref();
      }
    };

    const finish = (
      exitCode: number | null,
      signal: NodeJS.Signals | null,
      spawnFailed: boolean,
    ): void => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      // Ensure no orphan grandchild remains in the child's process group
      killProcessGroup(child.pid, "SIGKILL");
      const resolveNow = (): void => {
        resolve({
          exitCode,
          signal,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          timedOut,
          stdoutTruncated,
          spawnFailed,
          durationMs: Date.now() - startedAt,
        });
      };

      if (child.pid && isProcessGroupAlive(child.pid)) {
        void waitForProcessGroupExit(child.pid).finally(resolveNow);
      } else {
        resolveNow();
      }
    };

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminateGroup();
    }, opts.timeoutMs);
    timeoutTimer.unref();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutTruncated) return;
      if (totalStdoutBytes + chunk.length > maxStdoutBytes) {
        const remaining = Math.max(0, maxStdoutBytes - totalStdoutBytes);
        if (remaining > 0) {
          stdoutChunks.push(chunk.subarray(0, remaining));
          totalStdoutBytes += remaining;
        }
        stdoutTruncated = true;
        terminateGroup();
        return;
      }
      stdoutChunks.push(chunk);
      totalStdoutBytes += chunk.length;
    });

    // Drain stderr without ever storing, logging, or returning its contents
    child.stderr?.on("data", () => {
      // Intentionally discarded to guarantee zero stderr/credential leakage
    });

    child.stdin?.on("error", () => {
      // Ignore EPIPE if child exits before consuming stdin
    });

    if (opts.stdin !== undefined) {
      child.stdin?.end(opts.stdin, "utf8");
    } else {
      child.stdin?.end();
    }

    child.on("error", () => {
      finish(null, null, true);
    });

    child.on("close", (code, signal) => {
      finish(code, signal, false);
    });
  });
}

export function probeInferenceIsolation(opts?: IsolationProbeOptions): IsolationProbeResult {
  const env = opts?.env ?? process.env;
  const isolationVerified =
    opts?.isolationVerified !== undefined
      ? opts.isolationVerified
      : env["CODELENS_INFERENCE_ISOLATION_VERIFIED"] === "1" ||
        env["CODELENS_ISOLATION_VERIFIED"]?.trim().toLowerCase() === "true";

  if (!isolationVerified) {
    return { verified: false, reason: "isolation_not_verified" };
  }

  const probePaths: string[] = [];
  if (opts?.forbiddenProbePaths) {
    probePaths.push(...opts.forbiddenProbePaths);
  } else if (env["CODELENS_FORBIDDEN_PROBE_PATHS"]) {
    probePaths.push(
      ...env["CODELENS_FORBIDDEN_PROBE_PATHS"]
        .split(/[,:]/)
        .map((p) => p.trim())
        .filter((p) => p.length > 0),
    );
  }

  for (const forbiddenPath of probePaths) {
    try {
      fs.accessSync(forbiddenPath, fs.constants.R_OK);
      // Readable forbidden path violates inference process isolation
      return { verified: false, reason: "forbidden_path_readable" };
    } catch {
      // Not readable (ENOENT / EACCES) — expected for isolated inference process
    }
  }

  return { verified: true };
}
