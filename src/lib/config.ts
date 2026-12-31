import fs from "node:fs";
import path from "node:path";
import type { ErrorCode } from "./schemas";

export interface AppConfig {
  homeRepoDir: string;
  opencodeBin: string;
  opencodeArgs: string[];
  timeoutMs: number;
}

export type ConfigResult =
  | { ok: true; config: AppConfig }
  | { ok: false; code: ErrorCode; message: string };

const DEFAULT_OPENCODE_BIN = "opencode";
const DEFAULT_OPENCODE_ARGS = ["run", "--format", "json"];
const DEFAULT_TIMEOUT_MS = 45_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 180_000;
const UNSAFE_BIN_RE = /[\s;&|`$<>]/;

function parseArgs(raw: string | undefined): string[] | null {
  if (!raw || !raw.trim()) {
    return [...DEFAULT_OPENCODE_ARGS];
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        !Array.isArray(parsed) ||
        !parsed.every((item) => typeof item === "string" && item.length > 0)
      ) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  return tokens.length > 0 ? tokens : [...DEFAULT_OPENCODE_ARGS];
}

export type EnvSource = Record<string, string | undefined>;

export function loadConfig(env: EnvSource = process.env): ConfigResult {
  const rawDir = env.CODELENS_HOME_REPO_DIR?.trim();
  if (!rawDir || !path.isAbsolute(rawDir)) {
    return {
      ok: false,
      code: "BACKEND_UNAVAILABLE",
      message: "后端代码仓目录未正确配置，请联系管理员检查服务环境变量。",
    };
  }

  try {
    const stat = fs.statSync(rawDir);
    if (!stat.isDirectory()) {
      return {
        ok: false,
        code: "BACKEND_UNAVAILABLE",
        message: "后端代码仓目录不可用，请联系管理员检查服务配置。",
      };
    }
  } catch {
    return {
      ok: false,
      code: "BACKEND_UNAVAILABLE",
      message: "后端代码仓目录不可访问，请联系管理员检查服务配置。",
    };
  }

  const opencodeBin = env.CODELENS_OPENCODE_BIN?.trim() || DEFAULT_OPENCODE_BIN;
  if (!opencodeBin || UNSAFE_BIN_RE.test(opencodeBin)) {
    return {
      ok: false,
      code: "BACKEND_UNAVAILABLE",
      message: "后端分析引擎配置无效，请联系管理员检查服务配置。",
    };
  }

  const opencodeArgs = parseArgs(env.CODELENS_OPENCODE_ARGS);
  if (!opencodeArgs) {
    return {
      ok: false,
      code: "BACKEND_UNAVAILABLE",
      message: "后端分析引擎参数配置无效，请联系管理员检查服务配置。",
    };
  }

  const rawTimeout = env.CODELENS_TIMEOUT_MS?.trim();
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (rawTimeout) {
    const parsedTimeout = Number(rawTimeout);
    if (
      !Number.isInteger(parsedTimeout) ||
      parsedTimeout < MIN_TIMEOUT_MS ||
      parsedTimeout > MAX_TIMEOUT_MS
    ) {
      return {
        ok: false,
        code: "BACKEND_UNAVAILABLE",
        message: "后端超时参数配置无效，请联系管理员检查服务配置。",
      };
    }
    timeoutMs = parsedTimeout;
  }

  return {
    ok: true,
    config: {
      homeRepoDir: path.resolve(rawDir),
      opencodeBin,
      opencodeArgs,
      timeoutMs,
    },
  };
}
