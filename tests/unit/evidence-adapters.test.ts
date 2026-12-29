import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createEvidenceAdapters } from "../support/evidence-adapters";

it("reports each evidence backend's own synthetic CLI identity", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codelens-evidence-test-"));
  try {
    const versions = createEvidenceAdapters(dir).map(({ id, binaryPath }) => [
      id,
      execFileSync(binaryPath, ["--version"], { encoding: "utf8" }).trim(),
    ]);
    expect(versions).toEqual([
      ["opencode", "opencode 1.4.2-evidence"],
      ["agy", "agy 1.6.4-evidence"],
      ["codex", "codex-cli 0.180.0-evidence"],
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
