import { routeMatches } from "../route";
import fs from "node:fs";
import path from "node:path";
import {
  buildMinimalAdapterEnv,
  probeInferenceIsolation,
  runIsolatedSubprocess,
  withIsolatedWorkdir,
} from "../isolation";
import {
  buildDiagnosisPrompt,
  MODEL_DIAGNOSIS_JSON_SCHEMA,
  parseStrictModelOutput,
} from "../prompt-builder";
import type {
  AdapterBackendConfig,
  AdapterDiagnoseInput,
  AdapterDiagnoseResult,
  AdapterProbeResult,
  AdapterRuntimeOptions,
  InferenceAdapter,
} from "../types";

const REQUIRED_CODEX_EXEC_FLAGS = [
  "--sandbox",
  "--ephemeral",
  "--ignore-user-config",
  "--ignore-rules",
  "--web-search",
  "--no-read-memories",
  "--no-subagents",
  "--skip-git-repo-check",
  "--output-schema",
  "-o",
  "-C",
] as const;

function isExecutableFile(binaryPath: string): boolean {
  try {
    fs.accessSync(binaryPath, fs.constants.X_OK);
    const stat = fs.statSync(binaryPath);
    return stat.isFile();
  } catch {
    return false;
  }
}

export function createCodexAdapter(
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
        backendId: "codex",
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
        backendId: "codex",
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
          backendId: "codex",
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
        args: ["exec", "--help"],
        cwd: workdir,
        env,
        timeoutMs: runtimeOpts.probeTimeoutMs,
      });

      if (helpRes.spawnFailed || helpRes.timedOut || helpRes.exitCode !== 0) {
        return {
          backendId: "codex",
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
      const missingFlag = REQUIRED_CODEX_EXEC_FLAGS.find((flag) => !helpText.includes(flag));
      if (missingFlag) {
        return {
          backendId: "codex",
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
        backendId: "codex",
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
        backendId: "codex",
        status: "backend_unavailable",
        errorCode: "route_denied",
        durationMs: 0,
      };
    const startedAt = Date.now();
    const preflight = await probe();
    if (!preflight.isolationVerified) {
      return {
        ok: false,
        backendId: "codex",
        status: "backend_unavailable",
        errorCode: "isolation_failed",
        durationMs: Date.now() - startedAt,
      };
    }
    if (!preflight.available) {
      return {
        ok: false,
        backendId: "codex",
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
      const schemaFile = path.join(workdir, "schema.json");
      const outFile = path.join(workdir, "output.json");
      fs.writeFileSync(schemaFile, JSON.stringify(MODEL_DIAGNOSIS_JSON_SCHEMA), {
        encoding: "utf8",
        mode: 0o600,
      });

      const env = buildMinimalAdapterEnv({
        workdir,
        extraAllowedEnvVars: cfg.authEnvVarNames,
      });

      const prompt = buildDiagnosisPrompt(req);
      const args = [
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
        workdir,
        "--output-schema",
        schemaFile,
        "-o",
        outFile,
        "-",
      ];

      const proc = await runIsolatedSubprocess({
        socketPath: cfg.route?.socketPath,
        binaryPath: cfg.binaryPath,
        args,
        cwd: workdir,
        env,
        stdin: prompt,
        timeoutMs: effectiveTimeoutMs,
      });

      const durationMs = Date.now() - startedAt;

      if (proc.timedOut) {
        return {
          ok: false,
          backendId: "codex",
          status: "backend_unavailable",
          errorCode: "timeout",
          durationMs,
        };
      }

      if (proc.spawnFailed || proc.exitCode !== 0) {
        return {
          ok: false,
          backendId: "codex",
          status: "backend_unavailable",
          errorCode: "backend_unavailable",
          durationMs,
        };
      }

      let rawOutput = proc.stdout;
      if (fs.existsSync(outFile)) {
        try {
          rawOutput = fs.readFileSync(outFile, "utf8");
        } catch {
          rawOutput = proc.stdout;
        }
      }

      const parsed = parseStrictModelOutput(rawOutput, "direct");
      if (!parsed.ok) {
        return {
          ok: false,
          backendId: "codex",
          status: "insufficient_evidence",
          errorCode: "invalid_model_output",
          durationMs,
        };
      }

      return {
        ok: true,
        backendId: "codex",
        output: parsed.output,
        durationMs,
      };
    });
  };

  return {
    id: "codex",
    displayName: cfg.displayName,
    probe,
    diagnose,
  };
}
