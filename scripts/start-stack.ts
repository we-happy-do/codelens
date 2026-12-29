import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateOpaqueToken } from "@/security/crypto";
import type { AdapterBackendConfig } from "@/services/inference/types";

export interface StackLogEntry {
  service: "retrieval" | "inference" | "web";
  stream: "stdout" | "stderr";
  chunk: string;
}

export interface StartStackOptions {
  databaseUrl: string;
  policyPath: string;
  adapterConfig?: AdapterBackendConfig[];
  forbiddenProbePaths?: string[];
  isolationVerified?: boolean;
  retrievalPort?: number;
  inferencePort?: number;
  webPort?: number;
  webMode?: "next-start" | "next-dev" | "none";
  cookieSecure?: boolean;
  extraInferenceEnv?: Record<string, string>;
  startupTimeoutMs?: number;
  onLog?: (entry: StackLogEntry) => void;
}

export interface RunningStack {
  retrievalUrl: string;
  inferenceUrl: string;
  webUrl: string | null;
  retrievalAuthToken: string;
  inferenceAuthToken: string;
  pids: {
    retrieval: number;
    inference: number;
    web: number | null;
  };
  envAudit: {
    retrievalEnvKeys: string[];
    inferenceEnvKeys: string[];
    webEnvKeys: string[];
  };
  getLogs: () => {
    retrieval: string;
    inference: string;
    web: string;
  };
  stop: () => Promise<void>;
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAX_RING_BUFFER_BYTES = 256 * 1024;

class BoundedLogBuffer {
  private chunks: string[] = [];
  private totalBytes = 0;

  append(text: string): void {
    const bytes = Buffer.byteLength(text, "utf8");
    this.chunks.push(text);
    this.totalBytes += bytes;
    while (this.totalBytes > MAX_RING_BUFFER_BYTES && this.chunks.length > 1) {
      const removed = this.chunks.shift();
      if (removed) {
        this.totalBytes -= Buffer.byteLength(removed, "utf8");
      }
    }
  }

  toString(): string {
    return this.chunks.join("");
  }
}

function attachLogDrain(
  child: ChildProcess,
  service: StackLogEntry["service"],
  buffer: BoundedLogBuffer,
  onLog?: (entry: StackLogEntry) => void,
): void {
  const handleStream = (streamName: "stdout" | "stderr", data: Buffer): void => {
    const chunk = data.toString("utf8");
    buffer.append(chunk);
    if (onLog) {
      onLog({ service, stream: streamName, chunk });
    }
  };
  child.stdout?.on("data", (d: Buffer) => handleStream("stdout", d));
  child.stderr?.on("data", (d: Buffer) => handleStream("stderr", d));
}

function allocatePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        reject(new Error("Failed to allocate port"));
        return;
      }
      const { port } = addr;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function httpGetStatus(
  url: string,
  headers?: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers, timeout: 2_000 }, (res) => {
      const chunks: Buffer[] = [];
      res.once("error", reject);
      res.once("close", () => {
        if (!res.complete) reject(new Error("incomplete response"));
      });
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

async function waitForHealth(
  url: string,
  opts: {
    headers?: Record<string, string>;
    child: ChildProcess;
    label: string;
    timeoutMs: number;
  },
): Promise<void> {
  const deadline = Date.now() + opts.timeoutMs;
  while (Date.now() < deadline) {
    if (opts.child.exitCode !== null) {
      throw new Error(`${opts.label} exited prematurely with code ${opts.child.exitCode}`);
    }
    try {
      const res = await httpGetStatus(url, opts.headers);
      if (res.status === 200) {
        return;
      }
    } catch {
      // Not ready yet
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`${opts.label} failed to become healthy within ${opts.timeoutMs}ms`);
}

function extractBackendsFromPolicy(policyPath: string): AdapterBackendConfig[] {
  const raw = JSON.parse(fs.readFileSync(policyPath, "utf8")) as {
    backends?: AdapterBackendConfig[];
  };
  if (!Array.isArray(raw.backends) || raw.backends.length === 0) {
    throw new Error("Policy file does not contain any backends");
  }
  return raw.backends.map((b) => ({
    id: b.id,
    displayName: b.displayName,
    binaryPath: b.binaryPath,
    defaultDestination: b.defaultDestination,
    route: b.route,
    timeoutMs: b.timeoutMs,
  }));
}

async function terminateProcess(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.killed) {
    return;
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore
      }
      resolve();
    }, 3_000);

    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });

    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

export async function startIsolatedStack(opts: StartStackOptions): Promise<RunningStack> {
  const retrievalPort = opts.retrievalPort ?? (await allocatePort());
  const inferencePort = opts.inferencePort ?? (await allocatePort());
  const webMode = opts.webMode ?? "next-start";
  const webPort = webMode === "none" ? null : (opts.webPort ?? (await allocatePort()));
  const timeoutMs = opts.startupTimeoutMs ?? 25_000;

  const retrievalAuthToken = generateOpaqueToken(24);
  const inferenceAuthToken = generateOpaqueToken(24);
  const hashSecret = generateOpaqueToken(24);

  const retrievalUrl = `http://127.0.0.1:${retrievalPort}`;
  const inferenceUrl = `http://127.0.0.1:${inferencePort}`;
  const webUrl = webPort !== null ? `http://127.0.0.1:${webPort}` : null;

  const tsxBin = path.join(REPO_ROOT, "node_modules", ".bin", "tsx");
  const nextBin = path.join(REPO_ROOT, "node_modules", ".bin", "next");

  const baseEnv: Record<string, string> = {
    PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env["HOME"] ?? "/tmp",
    TMPDIR: process.env["TMPDIR"] ?? "/tmp",
    LANG: process.env["LANG"] ?? "C.UTF-8",
  };

  // 1. Retrieval Process Env: HAS policy path + retrieval token, NO DATABASE_URL, NO inference token
  const retrievalEnv: Record<string, string> = {
    ...baseEnv,
    CODELENS_POLICY_PATH: opts.policyPath,
    CODELENS_INTERNAL_AUTH_TOKEN: retrievalAuthToken,
    CODELENS_HASH_SECRET: hashSecret,
    CODELENS_RETRIEVAL_PORT: String(retrievalPort),
  };

  // 2. Inference Process Env: HAS adapter config + inference token + forbidden probe paths, NO DATABASE_URL, NO CODELENS_POLICY_PATH
  const backends = opts.adapterConfig ?? extractBackendsFromPolicy(opts.policyPath);
  const inferenceEnv: Record<string, string> = {
    ...baseEnv,
    CODELENS_ADAPTER_CONFIG_JSON: JSON.stringify(backends),
    CODELENS_INFERENCE_AUTH_TOKEN: inferenceAuthToken,
    CODELENS_INFERENCE_PORT: String(inferencePort),
    CODELENS_FORBIDDEN_PROBE_PATHS: (opts.forbiddenProbePaths ?? []).join(","),
    ...(opts.isolationVerified !== undefined
      ? { CODELENS_ISOLATION_VERIFIED: String(opts.isolationVerified) }
      : {}),
    ...(opts.extraInferenceEnv ?? {}),
  };

  // 3. Web Process Env: HAS DATABASE_URL + service URLs + tokens, NO CODELENS_POLICY_PATH
  const webEnv: Record<string, string> = {
    ...baseEnv,
    NODE_ENV: webMode === "next-dev" ? "development" : "production",
    DATABASE_URL: opts.databaseUrl,
    CODELENS_FINGERPRINT_SALT: generateOpaqueToken(32),
    CODELENS_ALLOWED_ORIGINS: "http://127.0.0.1:" + webPort,
    CODELENS_RETRIEVAL_URL: retrievalUrl,
    CODELENS_INFERENCE_URL: inferenceUrl,
    CODELENS_INTERNAL_AUTH_TOKEN: retrievalAuthToken,
    CODELENS_INFERENCE_AUTH_TOKEN: inferenceAuthToken,
    CODELENS_COOKIE_SECURE: String(opts.cookieSecure ?? false),
  };

  let retrievalProc: ChildProcess | null = null;
  let inferenceProc: ChildProcess | null = null;
  let webProc: ChildProcess | null = null;

  const retrievalLogs = new BoundedLogBuffer();
  const inferenceLogs = new BoundedLogBuffer();
  const webLogs = new BoundedLogBuffer();

  const stopAll = async (): Promise<void> => {
    await Promise.all([
      terminateProcess(webProc),
      terminateProcess(inferenceProc),
      terminateProcess(retrievalProc),
    ]);
  };

  try {
    const startedRetrieval = spawn(
      tsxBin,
      [path.join(REPO_ROOT, "scripts", "retrieval-server.ts")],
      {
        cwd: REPO_ROOT,
        env: retrievalEnv as unknown as NodeJS.ProcessEnv,
        stdio: "pipe",
      },
    );
    retrievalProc = startedRetrieval;
    attachLogDrain(startedRetrieval, "retrieval", retrievalLogs, opts.onLog);

    const startedInference = spawn(
      tsxBin,
      [path.join(REPO_ROOT, "scripts", "inference-server.ts")],
      {
        cwd: REPO_ROOT,
        env: inferenceEnv as unknown as NodeJS.ProcessEnv,
        stdio: "pipe",
      },
    );
    inferenceProc = startedInference;
    attachLogDrain(startedInference, "inference", inferenceLogs, opts.onLog);

    await Promise.all([
      waitForHealth(`${retrievalUrl}/health`, {
        headers: { "x-codelens-internal-token": retrievalAuthToken },
        child: startedRetrieval,
        label: "retrieval-server",
        timeoutMs,
      }),
      waitForHealth(`${inferenceUrl}/health`, {
        headers: { "x-codelens-internal-token": inferenceAuthToken },
        child: startedInference,
        label: "inference-server",
        timeoutMs,
      }),
    ]);

    let startedWeb: ChildProcess | null = null;
    if (webMode !== "none" && webPort !== null) {
      const nextSubcommand = webMode === "next-dev" ? "dev" : "start";
      startedWeb = spawn(nextBin, [nextSubcommand, "-H", "127.0.0.1", "-p", String(webPort)], {
        cwd: REPO_ROOT,
        env: webEnv as unknown as NodeJS.ProcessEnv,
        stdio: "pipe",
      });
      webProc = startedWeb;
      attachLogDrain(startedWeb, "web", webLogs, opts.onLog);

      await waitForHealth(`${webUrl}/api/health`, {
        child: startedWeb,
        label: "web-server",
        timeoutMs,
      });
    }

    return {
      retrievalUrl,
      inferenceUrl,
      webUrl,
      retrievalAuthToken,
      inferenceAuthToken,
      pids: {
        retrieval: startedRetrieval.pid ?? -1,
        inference: startedInference.pid ?? -1,
        web: startedWeb?.pid ?? null,
      },
      envAudit: {
        retrievalEnvKeys: Object.keys(retrievalEnv).sort(),
        inferenceEnvKeys: Object.keys(inferenceEnv).sort(),
        webEnvKeys: Object.keys(webEnv).sort(),
      },
      getLogs: () => ({
        retrieval: retrievalLogs.toString(),
        inference: inferenceLogs.toString(),
        web: webLogs.toString(),
      }),
      stop: stopAll,
    };
  } catch (err) {
    await stopAll();
    throw err;
  }
}
