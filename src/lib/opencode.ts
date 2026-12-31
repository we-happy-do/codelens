import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadConfig, type AppConfig, type EnvSource } from "./config";
import type { ErrorCode, HealthResponse } from "./schemas";

const MAX_STDOUT_BYTES = 512 * 1024;
const HEALTH_CHECK_TIMEOUT_MS = 3_000;
const KILL_GRACE_MS = 500;
const SCRIPT_INTERPRETERS = new Set([
  "node",
  "bun",
  "deno",
  "tsx",
  "ts-node",
  "python",
  "python3",
]);

export type OpenCodeRunResult =
  | { ok: true; stdout: string }
  | { ok: false; code: ErrorCode; message: string };

function isJsonEventStreamMode(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--format=json") return true;
    if (args[i] === "--format" && args[i + 1] === "json") return true;
  }
  return false;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseOpenCodeJsonEventStream(stdout: string): OpenCodeRunResult {
  const violation = (): OpenCodeRunResult => ({
    ok: false,
    code: "OUTPUT_POLICY_VIOLATION",
    message: "后端返回内容未通过安全与固定格式校验，系统已按 Fail-Closed 策略拦截。",
  });

  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    return violation();
  }

  let openSteps = 0;
  let completedSteps = 0;
  let currentStepTexts: string[] = [];
  let lastCompletedStepTexts: string[] = [];
  let lastFinishReason: string | undefined;

  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return violation();
    }
    if (!isPlainRecord(parsed) || typeof parsed.type !== "string" || !parsed.type) {
      return violation();
    }

    const eventType = parsed.type;
    if (eventType === "error") {
      return {
        ok: false,
        code: "BACKEND_UNAVAILABLE",
        message: "后端分析引擎执行异常，请稍后重试。",
      };
    }

    if (eventType === "step_start") {
      if (openSteps > 0) {
        return violation();
      }
      openSteps += 1;
      currentStepTexts = [];
      continue;
    }

    if (eventType === "text") {
      if (openSteps <= 0) {
        return violation();
      }
      const part = parsed.part;
      if (
        !isPlainRecord(part) ||
        typeof part.text !== "string" ||
        (part.type !== undefined && part.type !== "text")
      ) {
        return violation();
      }
      currentStepTexts.push(part.text);
      continue;
    }

    if (eventType === "step_finish") {
      if (openSteps <= 0) {
        return violation();
      }
      openSteps -= 1;
      completedSteps += 1;
      const part = parsed.part;
      const reason =
        isPlainRecord(part) && typeof part.reason === "string"
          ? part.reason
          : undefined;
      if (reason && !["stop", "end_turn", "tool-calls"].includes(reason)) {
        return violation();
      }
      lastFinishReason = reason;
      lastCompletedStepTexts = currentStepTexts;
      currentStepTexts = [];
    }
  }

  if (openSteps !== 0 || completedSteps === 0) {
    return violation();
  }
  if (lastFinishReason === "tool-calls") {
    return violation();
  }

  const finalTexts = lastCompletedStepTexts
    .map((text) => text.trim())
    .filter((text) => text.length > 0);
  if (finalTexts.length !== 1) {
    return violation();
  }

  return { ok: true, stdout: finalTexts[0] };
}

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
    let exited = false;
    let terminating = false;
    let killTimer: NodeJS.Timeout | undefined;
    let stdoutBytes = 0;
    const chunks: Buffer[] = [];
    const streamMode = isJsonEventStreamMode(config.opencodeArgs);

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

    const markExited = () => {
      exited = true;
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };

    const terminateChild = () => {
      if (terminating || exited) return;
      terminating = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore if child already exited
      }
      killTimer = setTimeout(() => {
        if (!exited) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore if child already exited
          }
        }
      }, KILL_GRACE_MS);
      killTimer.unref();
    };

    const timeoutHandle = setTimeout(() => {
      terminateChild();
      finish({
        ok: false,
        code: "TIMEOUT",
        message: "后端分析超时，请精简问题描述或稍后重试。",
      });
    }, config.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        terminateChild();
        child.stdout.destroy();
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

    child.on("exit", markExited);

    child.on("error", () => {
      markExited();
      finish({
        ok: false,
        code: "BACKEND_UNAVAILABLE",
        message: "后端分析引擎当前不可用，请稍后重试。",
      });
    });

    child.on("close", (code) => {
      markExited();
      if (settled) return;
      if (code !== 0) {
        finish({
          ok: false,
          code: "BACKEND_UNAVAILABLE",
          message: "后端分析引擎执行异常，请稍后重试。",
        });
        return;
      }
      const stdout = Buffer.concat(chunks).toString("utf8");
      if (streamMode) {
        finish(parseOpenCodeJsonEventStream(stdout));
        return;
      }
      finish({ ok: true, stdout });
    });

    child.stdin.on("error", () => {});
    child.stdin.end(prompt, "utf8");
  });
}

function checkBinaryReady(config: AppConfig): Promise<boolean> {
  const binName = path
    .basename(config.opencodeBin)
    .toLowerCase()
    .replace(/\.exe$/, "");

  let probeArgs: string[] = ["--version"];

  if (SCRIPT_INTERPRETERS.has(binName)) {
    const firstArg = config.opencodeArgs[0];
    if (!firstArg || firstArg.startsWith("-")) {
      return Promise.resolve(false);
    }
    const resolvedScript = path.isAbsolute(firstArg)
      ? firstArg
      : path.resolve(config.homeRepoDir, firstArg);
    try {
      if (!fs.statSync(resolvedScript).isFile()) {
        return Promise.resolve(false);
      }
    } catch {
      return Promise.resolve(false);
    }
    probeArgs = [resolvedScript, ...config.opencodeArgs.slice(1), "--version"];
  } else if (
    config.opencodeArgs.length > 0 &&
    path.isAbsolute(config.opencodeArgs[0]) &&
    !fs.existsSync(config.opencodeArgs[0])
  ) {
    return Promise.resolve(false);
  }

  return new Promise((resolve) => {
    execFile(
      config.opencodeBin,
      probeArgs,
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
