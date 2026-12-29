import fs from "node:fs";
import path from "node:path";
import type { AdapterBackendConfig } from "@/services/inference/types";

const evidenceBackends = [
  { id: "opencode", displayName: "OpenCode CLI", version: "opencode 1.4.2-evidence" },
  { id: "agy", displayName: "AGY CLI", version: "agy 1.6.4-evidence" },
  { id: "codex", displayName: "Codex CLI", version: "codex-cli 0.180.0-evidence" },
] as const;

function createEvidenceFakeAdapter(
  dir: string,
  { id, version }: (typeof evidenceBackends)[number],
): string {
  // Only OpenCode advertises the flags required for evidence diagnoses.
  const help =
    id === "opencode"
      ? "Usage: opencode run [options]\n  --format <fmt>"
      : `Usage: ${id} [options]`;
  const scriptPath = path.join(dir, `evidence-${id}.mjs`);
  const source = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log(${JSON.stringify(version)});
  process.exit(0);
}
if (args.includes("--help")) {
  console.log(${JSON.stringify(help)});
  process.exit(0);
}
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  process.stdout.write(JSON.stringify({
    outcome: "likely_cause",
    confidence: "high",
    moduleAlias: "进度汇总模块",
    categoryCode: "recalculation_not_triggered",
    actionCode: "verify_state_change_events",
    evidenceIds: ["EV-1"],
  }));
  process.exit(0);
});
`;
  fs.writeFileSync(scriptPath, source, { mode: 0o755 });
  return scriptPath;
}

export function createEvidenceAdapters(dir: string): AdapterBackendConfig[] {
  return evidenceBackends.map((backend) => ({
    id: backend.id,
    displayName: backend.displayName,
    binaryPath: createEvidenceFakeAdapter(dir, backend),
    defaultDestination: "internal-model-gateway",
    timeoutMs: 10_000,
  }));
}
