import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadConfig, type AppConfig, type EnvSource } from "./config";
import type { ErrorCode, HealthResponse } from "./schemas";

const MAX_STDOUT_BYTES = 512 * 1024;
const HEALTH_CHECK_TIMEOUT_MS = 3_000;

export type OpenCodeRunResult =
  | { ok: true; stdout: string }
  | { ok: false; code: ErrorCode; message: string };

function buildRestrictedEnv(
  sourceEnv: EnvSource = process.env,
): NodeJS.ProcessEnv {
  const restricted: Record<string, string> = {
    PATH: sourceEnv.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    LANG: sourceEnv.LANG ?? "C.UTF-8",
    NODE_ENV: sourceEnv.NODE_ENV ?? "production",
    OPENCODE_READONLY: "1",
    OPENCODE_PERMISSION: JSON.stringify({
      edit: "deny",
      bash: "deny",
      webfetch: "deny",
    }),
  };
  if (sourceEnv.HOME) {
    restricted.HOME = sourceEnv.HOME;
  }
  if (sourceEnv.LC_ALL) {
    restricted.LC_ALL = sourceEnv.LC_ALL;
  }
  return restricted as NodeJS.ProcessEnv;
}

export async function runOpenCode(
  config: AppConfig,
  prompt: string,
): Promise<OpenCodeRunResult> {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdoutBytes = 0;
    const chunks: Buffer[] = [];

    const finish = (result: OpenCodeRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      resolve(result);
    };

    const child = spawn(config.opencodeBin, config.opencodeArgs, {
      cwd: config.homeRepoDir,
      env: buildRestrictedEnv(),
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => {
        if (!child.killed) {
          child.kill("SIGKILL");
        }
      }, 500).unref();
    }, config.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        child.kill("SIGTERM");
        finish({
          ok: false,
          code: "OUTPUT_POLICY_VIOLATION",
          message: "后端分析输出超出安全长度限制，已自动拦截。",
        });
        return;
      }
      chunks.push(chunk);
    });

    // Drain stderr without ever exposing raw stderr to callers
    child.stderr.on("data", () => {});

    child.on("error", () => {
      finish({
        ok: false,
        code: "BACKEND_UNAVAILABLE",
        message: "后端分析引擎当前不可用，请稍后重试。",
      });
    });

    child.on("close", (code) => {
      if (timedOut) {
        finish({
          ok: false,
          code: "TIMEOUT",
          message: "后端分析超时，请精简问题描述或稍后重试。",
        });
        return;
      }
      if (code !== 0) {
        finish({
          ok: false,
          code: "BACKEND_UNAVAILABLE",
          message: "后端分析引擎执行异常，请稍后重试。",
        });
        return;
      }
      const stdout = Buffer.concat(chunks).toString("utf8");
      finish({ ok: true, stdout });
    });

    child.stdin.on("error", () => {});
    child.stdin.end(prompt, "utf8");
  });
}

function checkBinaryReady(config: AppConfig): Promise<boolean> {
  if (
    config.opencodeArgs.length > 0 &&
    path.isAbsolute(config.opencodeArgs[0]) &&
    !fs.existsSync(config.opencodeArgs[0])
  ) {
    return Promise.resolve(false);
  }

  return new Promise((resolve) => {
    execFile(
      config.opencodeBin,
      ["--version"],
      {
        cwd: config.homeRepoDir,
        env: buildRestrictedEnv(),
        timeout: HEALTH_CHECK_TIMEOUT_MS,
      },
      (error) => {
        resolve(!error);
      },
    );
  });
}

export async function checkOpenCodeHealth(
  env: EnvSource = process.env,
): Promise<HealthResponse> {
  const timestamp = new Date().toISOString();
  const configResult = loadConfig(env);
  if (!configResult.ok) {
    return {
      status: "degraded",
      opencodeReady: false,
      repoReady: false,
      timestamp,
    };
  }

  const opencodeReady = await checkBinaryReady(configResult.config);
  return {
    status: opencodeReady ? "ok" : "degraded",
    opencodeReady,
    repoReady: true,
    timestamp,
  };
}
