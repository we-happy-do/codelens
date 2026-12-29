import { fileURLToPath } from "node:url";
import { verifyAndRenderDiagnosis } from "@/domain/diagnosis";
import path from "node:path";
import { TransmissionPolicySchema } from "@/domain/policy";
import { probeInferenceIsolation } from "@/services/inference/isolation";
import { RouteSchema } from "@/services/inference/route";
import fs from "node:fs";
import { z } from "zod";
import { BACKEND_IDS, type BackendId } from "@/domain/types";
import { createAdapterRegistry } from "@/services/inference/adapters/registry";
import type { AdapterBackendConfig, AdapterDiagnoseInput } from "@/services/inference/types";

interface LiveAdapterVerificationRecord {
  backendId: BackendId;
  binaryPath: string | null;
  version: string | null;
  isolationVerified: boolean;
  status: "LIVE_PASSED" | "LIVE_BLOCKED";
  detail: string;
}

const PolicyBackendsSchema = z
  .object({
    schemaVersion: z.literal(1),
    projects: z.tuple([
      z
        .object({
          id: z.literal("synthetic-live-verify"),
          allowedBackends: z.array(z.enum(BACKEND_IDS)),
          transmissionPolicy: TransmissionPolicySchema,
        })
        .strict(),
    ]),
    backends: z
      .array(
        z
          .object({
            id: z.enum(BACKEND_IDS),
            displayName: z.string().min(1),
            binaryPath: z.string().refine(path.isAbsolute),
            route: RouteSchema,
            defaultDestination: z.string().min(1),
            timeoutMs: z.number().int().min(1000).max(300_000),
          })
          .strict(),
      )
      .length(BACKEND_IDS.length),
  })
  .strict();

const SYNTHETIC_INPUT: Omit<AdapterDiagnoseInput, "destination"> = {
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

export function liveRejection(output: unknown) {
  return verifyAndRenderDiagnosis(output, {
    projectId: SYNTHETIC_INPUT.projectId,
    allowedModuleAliases: SYNTHETIC_INPUT.allowedModuleAliases,
    issuedEvidenceMap: Object.fromEntries(SYNTHETIC_INPUT.snippets.map((s) => [s.id, s])),
  }).rejectionReason;
}
function loadApprovedBackends(): AdapterBackendConfig[] | null {
  const file = process.env["CODELENS_ADAPTER_CONFIG_PATH"]?.trim();
  if (!file) return null;
  try {
    const {
      backends,
      projects: [project],
    } = PolicyBackendsSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
    const policy = project.transmissionPolicy;
    if (
      !policy.allowSnippetTransmission ||
      !BACKEND_IDS.every((id) => {
        const backend = backends.find((b) => b.id === id);
        const approvals = policy.approvedDestinations.filter((d) => d.backendId === id);
        return (
          backend &&
          project.allowedBackends.includes(id) &&
          backend.route.backendId === id &&
          backend.route.projectIds.length === 1 &&
          backend.route.projectIds[0] === project.id &&
          backend.route.destination === backend.defaultDestination &&
          approvals.length === 1 &&
          approvals[0]?.allowSnippetTransmission &&
          approvals[0].destination === backend.defaultDestination
        );
      })
    )
      return null;
    return backends;
  } catch {
    return null;
  }
}

async function verifyAdapters(): Promise<LiveAdapterVerificationRecord[]> {
  const isolation = probeInferenceIsolation({
    isolationVerified: process.env["CODELENS_ISOLATION_VERIFIED"] === "true",
  });
  const backends = isolation.verified ? loadApprovedBackends() : null;
  if (!backends)
    return BACKEND_IDS.map((backendId) => ({
      backendId,
      binaryPath: null,
      version: null,
      isolationVerified: isolation.verified,
      status: "LIVE_BLOCKED",
      detail: isolation.reason ?? "synthetic_policy_denied",
    }));
  const registry = createAdapterRegistry({ backends, isolationVerified: true });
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

    const diag = await registry.diagnose(probe.backendId, {
      ...SYNTHETIC_INPUT,
      destination: backends.find((b) => b.id === probe.backendId)?.defaultDestination ?? "",
    });
    const rejection = diag.ok ? liveRejection(diag.output) : diag.errorCode;
    if (diag.ok && !rejection) {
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
        detail: `${rejection} (durationMs=${diag.durationMs})`,
      });
    }
  }

  return records;
}

async function main(): Promise<void> {
  const records = await verifyAdapters();
  if (records.some((record) => record.status !== "LIVE_PASSED")) process.exitCode = 1;
  const outIdx = process.argv.indexOf("--output");
  const outPath = outIdx !== -1 ? process.argv[outIdx + 1] : undefined;
  const report = {
    verifiedAt: new Date().toISOString(),
    results: records,
  };
  const json = `${JSON.stringify(report, null, 2)}\n`;

  if (outPath) {
    fs.writeFileSync(outPath, json, { flag: "wx", mode: 0o600 });
  }
  process.stdout.write(json);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch(() => {
    process.stderr.write("[verify-adapters-live] verification failed\n");
    process.exitCode = 1;
  });
