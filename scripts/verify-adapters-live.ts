import fs from "node:fs";
import { z } from "zod";
import { BACKEND_IDS, type BackendId } from "@/domain/types";
import { createAdapterRegistry } from "@/services/inference/adapters/registry";
import type { AdapterBackendConfig, AdapterDiagnoseInput } from "@/services/inference/types";

interface LiveAdapterVerificationRecord {
  backendId: BackendId;
  binaryPath: string;
  version: string | null;
  isolationVerified: boolean;
  status: "LIVE_PASSED" | "LIVE_BLOCKED";
  detail: string;
}

const PolicyBackendsSchema = z.object({
  backends: z.array(
    z.object({
      id: z.enum(BACKEND_IDS),
      displayName: z.string().min(1),
      binaryPath: z.string().min(1),
      defaultDestination: z.string().min(1),
      timeoutMs: z.number().int().min(1000).max(300_000),
    }),
  ),
});

const SYNTHETIC_INPUT: AdapterDiagnoseInput = {
  projectId: "synthetic-live-verify",
  sanitizedQuestion: "为什么子任务状态改为完成后，汇总进度条没有自动重算？",
  allowedModuleAliases: ["进度汇总模块", "状态流转模块"],
  snippets: [
    {
      id: "EV-1",
      kind: "wiki",
      moduleAlias: "进度汇总模块",
      title: "进度汇总规则（合成测试）",
      excerpt: "当任意子任务状态变更为已完成时，系统应自动触发进度汇总重算。",
      hasConflictHint: false,
    },
    {
      id: "EV-2",
      kind: "source",
      moduleAlias: "进度汇总模块",
      title: "状态变更处理实现（合成测试）",
      excerpt: "当前状态更新处理流程仅保存状态字段，未派发重算事件。",
      hasConflictHint: false,
    },
  ],
};

function resolveDefaultBackends(): AdapterBackendConfig[] {
  const policyPath = process.env["CODELENS_POLICY_PATH"]?.trim();
  const authEnvVarNames = (process.env["CODELENS_ADAPTER_AUTH_ENV_VARS"] ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter((v) => v.length > 0);

  if (policyPath && fs.existsSync(policyPath)) {
    const raw = JSON.parse(fs.readFileSync(policyPath, "utf8")) as unknown;
    const parsed = PolicyBackendsSchema.parse(raw);
    return parsed.backends.map((b) => ({
      ...b,
      authEnvVarNames,
    }));
  }

  return [
    {
      id: "opencode",
      displayName: "OpenCode CLI",
      binaryPath: process.env["CODELENS_OPENCODE_BIN"]?.trim() || "/usr/local/bin/opencode",
      defaultDestination: "deployer-configured",
      timeoutMs: 30_000,
      authEnvVarNames,
    },
    {
      id: "agy",
      displayName: "AGY CLI",
      binaryPath: process.env["CODELENS_AGY_BIN"]?.trim() || "/usr/bin/agy",
      defaultDestination: "deployer-configured",
      timeoutMs: 30_000,
      authEnvVarNames,
    },
    {
      id: "codex",
      displayName: "Codex CLI",
      binaryPath: process.env["CODELENS_CODEX_BIN"]?.trim() || "/usr/local/bin/codex",
      defaultDestination: "deployer-configured",
      timeoutMs: 30_000,
      authEnvVarNames,
    },
  ];
}

async function main(): Promise<void> {
  const backends = resolveDefaultBackends();
  const forbiddenProbePaths = (process.env["CODELENS_FORBIDDEN_PROBE_PATHS"] ?? "")
    .split(/[,:]/)
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
  const isolationVerifiedEnv = process.env["CODELENS_ISOLATION_VERIFIED"]?.trim().toLowerCase();
  const isolationVerified =
    isolationVerifiedEnv === "true" ? true : isolationVerifiedEnv === "false" ? false : undefined;

  const registry = createAdapterRegistry({
    backends,
    forbiddenProbePaths,
    isolationVerified,
  });
  const probes = await registry.probeAll();
  const records: LiveAdapterVerificationRecord[] = [];

  for (const probe of probes) {
    if (!probe.available) {
      records.push({
        backendId: probe.backendId,
        binaryPath: probe.binaryPath,
        version: probe.version,
        isolationVerified: probe.isolationVerified,
        status: "LIVE_BLOCKED",
        detail: probe.reason ?? "adapter_unavailable",
      });
      continue;
    }

    const diag = await registry.diagnose(probe.backendId, SYNTHETIC_INPUT);
    if (diag.ok) {
      records.push({
        backendId: probe.backendId,
        binaryPath: probe.binaryPath,
        version: probe.version,
        isolationVerified: probe.isolationVerified,
        status: "LIVE_PASSED",
        detail: `outcome=${diag.output.outcome} confidence=${diag.output.confidence} durationMs=${diag.durationMs}`,
      });
    } else {
      records.push({
        backendId: probe.backendId,
        binaryPath: probe.binaryPath,
        version: probe.version,
        isolationVerified: probe.isolationVerified,
        status: "LIVE_BLOCKED",
        detail: `${diag.errorCode} (durationMs=${diag.durationMs})`,
      });
    }
  }

  const outIdx = process.argv.indexOf("--output");
  const outPath = outIdx !== -1 ? process.argv[outIdx + 1] : undefined;
  const report = {
    verifiedAt: new Date().toISOString(),
    results: records,
  };
  const json = `${JSON.stringify(report, null, 2)}\n`;

  if (outPath) {
    fs.writeFileSync(outPath, json, "utf8");
  }
  process.stdout.write(json);
}

main().catch((err) => {
  process.stderr.write(
    `[verify-adapters-live] error: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
