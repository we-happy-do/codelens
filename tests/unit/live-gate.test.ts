import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import example from "../../config/synthetic-adapters.example.json";

function runGate(config: typeof example, isolated = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "live-policy-"));
  try {
    const file = path.join(dir, "policy.json");
    for (const b of config.backends) b.binaryPath = path.join(dir, "missing");
    fs.writeFileSync(file, JSON.stringify(config));
    const run = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "scripts/verify-adapters-live.ts",
        "--output",
        path.join(dir, "result.json"),
      ],
      {
        encoding: "utf8",
        env: {
          NODE_ENV: "test",
          PATH: process.env.PATH,
          CODELENS_ADAPTER_CONFIG_PATH: file,
          CODELENS_ISOLATION_VERIFIED: String(isolated),
        },
      },
    );
    expect(run.stderr).toBe("");
    expect(run.status).toBe(1);
    return JSON.parse(fs.readFileSync(path.join(dir, "result.json"), "utf8")).results.map(
      (r: { detail: string }) => r.detail,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

it("blocks all three before probing without isolation or synthetic approvals", () => {
  expect(runGate(structuredClone(example), false)).toEqual(Array(3).fill("isolation_not_verified"));
  expect(runGate(structuredClone(example))).toEqual(Array(3).fill("synthetic_policy_denied"));
});

it("requires every approved tuple and all three backends before probing", () => {
  const config = structuredClone(example);
  const policy = config.projects[0]!.transmissionPolicy;
  policy.allowSnippetTransmission = true;
  for (const d of policy.approvedDestinations) d.allowSnippetTransmission = true;
  expect(runGate(config)).toEqual(Array(3).fill("binary_missing"));
  policy.approvedDestinations[0]!.allowSnippetTransmission = false;
  expect(runGate(config)).toEqual(Array(3).fill("synthetic_policy_denied"));
  policy.approvedDestinations[0]!.allowSnippetTransmission = true;
  policy.approvedDestinations[0]!.destination = "other";
  expect(runGate(config)).toEqual(Array(3).fill("synthetic_policy_denied"));
  expect(runGate({ ...config, backends: [] })).toEqual(Array(3).fill("synthetic_policy_denied"));
});
