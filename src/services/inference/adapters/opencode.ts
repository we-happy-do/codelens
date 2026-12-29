import { routeMatches } from "../route";
import fs from "node:fs";
import {
  buildMinimalAdapterEnv,
  probeInferenceIsolation,
  runIsolatedSubprocess,
  withIsolatedWorkdir,
} from "../isolation";
import { buildDiagnosisPrompt, parseStrictModelOutput } from "../prompt-builder";
import type {
  AdapterBackendConfig,
  AdapterDiagnoseInput,
  AdapterDiagnoseResult,
  AdapterProbeResult,
  AdapterRuntimeOptions,
  InferenceAdapter,
} from "../types";

const REQUIRED_OPENCODE_RUN_FLAGS = ["--format"] as const;

const LOCKED_OPENCODE_CONFIG = {
  autoupdate: false,
  plugin: [],
  mcp: {},
  permission: {
    "*": "deny",
    bash: "deny",
    read: "deny",
    write: "deny",
    edit: "deny",
    webfetch: "deny",
  },
  tools: {
    bash: false,
    read: false,
    write: false,
    edit: false,
    webfetch: false,
  },
} as const;

function isExecutableFile(binaryPath: string): boolean {
  try {
    fs.accessSync(binaryPath, fs.constants.X_OK);
    const stat = fs.statSync(binaryPath);
    return stat.isFile();
  } catch {
    return false;
  }
}

export function createOpenCodeAdapter(
  cfg: AdapterBackendConfig,
  runtimeOpts: AdapterRuntimeOptions,
): InferenceAdapter {
  const probe = async (): Promise<AdapterProbeResult> => {
    const checkedAt = new Date().toISOString();
    const isolation = probeInferenceIsolation({
      isolationVerified: runtimeOpts.isolationVerified,
      forbiddenProbePaths: runtimeOpts.forbiddenProbePaths,
    });

    if (!isolation.verified) {
      return {
        backendId: "opencode",
        displayName: cfg.displayName,
        available: false,
        version: null,
        binaryPath: cfg.binaryPath,
        isolationVerified: false,
        reason: isolation.reason ?? "isolation_failed",
        checkedAt,
      };
    }

    if (!isExecutableFile(cfg.binaryPath)) {
      return {
        backendId: "opencode",
        displayName: cfg.displayName,
        available: false,
        version: null,
        binaryPath: cfg.binaryPath,
        isolationVerified: true,
        reason: "binary_missing",
        checkedAt,
      };
    }

    return withIsolatedWorkdir(async (workdir) => {
      const env = buildMinimalAdapterEnv({
        workdir,
        extraAllowedEnvVars: cfg.authEnvVarNames,
        staticOverrides: {
          OPENCODE_CONFIG_CONTENT: JSON.stringify(LOCKED_OPENCODE_CONFIG),
        },
      });

      const versionRes = await runIsolatedSubprocess({
        socketPath: cfg.route?.socketPath,
        binaryPath: cfg.binaryPath,
        args: ["--version"],
        cwd: workdir,
        env,
        timeoutMs: runtimeOpts.probeTimeoutMs,
      });

      if (versionRes.spawnFailed || versionRes.timedOut || versionRes.exitCode !== 0) {
        return {
          backendId: "opencode",
          displayName: cfg.displayName,
          available: false,
          version: null,
          binaryPath: cfg.binaryPath,
          isolationVerified: true,
          reason: "version_check_failed",
          checkedAt,
        };
      }

      const version = versionRes.stdout.trim().split(/\r?\n/)[0]?.slice(0, 120) || "unknown";

      const helpRes = await runIsolatedSubprocess({
        socketPath: cfg.route?.socketPath,
        binaryPath: cfg.binaryPath,
        args: ["run", "--help"],
        cwd: workdir,
        env,
        timeoutMs: runtimeOpts.probeTimeoutMs,
      });

      if (helpRes.spawnFailed || helpRes.timedOut || helpRes.exitCode !== 0) {
        return {
          backendId: "opencode",
          displayName: cfg.displayName,
          available: false,
          version,
          binaryPath: cfg.binaryPath,
          isolationVerified: true,
          reason: "capability_unsupported",
          checkedAt,
        };
      }

      const helpText = helpRes.stdout;
      const missingFlag = REQUIRED_OPENCODE_RUN_FLAGS.find((flag) => !helpText.includes(flag));
      if (missingFlag) {
        return {
          backendId: "opencode",
          displayName: cfg.displayName,
          available: false,
          version,
          binaryPath: cfg.binaryPath,
          isolationVerified: true,
          reason: "capability_unsupported",
          checkedAt,
        };
      }

      return {
        backendId: "opencode",
        displayName: cfg.displayName,
        available: true,
        version,
        binaryPath: cfg.binaryPath,
        isolationVerified: true,
        checkedAt,
      };
    });
  };

  const diagnose = async (req: AdapterDiagnoseInput): Promise<AdapterDiagnoseResult> => {
    if (!routeMatches(cfg, req))
      return {
        ok: false,
        backendId: "opencode",
        status: "backend_unavailable",
        errorCode: "route_denied",
        durationMs: 0,
      };
    const startedAt = Date.now();
    const preflight = await probe();
    if (!preflight.isolationVerified) {
      return {
        ok: false,
        backendId: "opencode",
        status: "backend_unavailable",
        errorCode: "isolation_failed",
        durationMs: Date.now() - startedAt,
      };
    }
    if (!preflight.available) {
      return {
        ok: false,
        backendId: "opencode",
        status: "backend_unavailable",
        errorCode:
          preflight.reason === "capability_unsupported"
            ? "capability_unsupported"
            : "backend_unavailable",
        durationMs: Date.now() - startedAt,
      };
    }

    const effectiveTimeoutMs =
      typeof req.timeoutMs === "number" && req.timeoutMs > 0
        ? Math.min(req.timeoutMs, cfg.timeoutMs)
        : cfg.timeoutMs;

    return withIsolatedWorkdir(async (workdir) => {
      const env = buildMinimalAdapterEnv({
        workdir,
        extraAllowedEnvVars: cfg.authEnvVarNames,
        staticOverrides: {
          OPENCODE_CONFIG_CONTENT: JSON.stringify(LOCKED_OPENCODE_CONFIG),
        },
      });

      const prompt = buildDiagnosisPrompt(req);
      const proc = await runIsolatedSubprocess({
        socketPath: cfg.route?.socketPath,
        binaryPath: cfg.binaryPath,
        args: ["run", "--format", "json"],
        cwd: workdir,
        env,
        stdin: prompt,
        timeoutMs: effectiveTimeoutMs,
      });

      const durationMs = Date.now() - startedAt;

      if (proc.timedOut) {
        return {
          ok: false,
          backendId: "opencode",
          status: "backend_unavailable",
          errorCode: "timeout",
          durationMs,
        };
      }

      if (proc.spawnFailed || proc.exitCode !== 0) {
        return {
          ok: false,
          backendId: "opencode",
          status: "backend_unavailable",
          errorCode: "backend_unavailable",
          durationMs,
        };
      }

      const parsed = parseStrictModelOutput(proc.stdout, "opencode");
      if (!parsed.ok) {
        return {
          ok: false,
          backendId: "opencode",
          status: "insufficient_evidence",
          errorCode: "invalid_model_output",
          durationMs,
        };
      }

      return {
        ok: true,
        backendId: "opencode",
        output: parsed.output,
        durationMs,
      };
    });
  };

  return {
    id: "opencode",
    displayName: cfg.displayName,
    probe,
    diagnose,
  };
}
