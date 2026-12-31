import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@/lib/config";

const FAKE_REPO_DIR = path.resolve(
  process.cwd(),
  "tests/fixtures/fake-home-repo",
);

describe("loadConfig", () => {
  it("fails when CODELENS_HOME_REPO_DIR is missing", () => {
    const result = loadConfig({});
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("BACKEND_UNAVAILABLE");
    }
  });

  it("fails when CODELENS_HOME_REPO_DIR is not an absolute path", () => {
    const result = loadConfig({
      CODELENS_HOME_REPO_DIR: "tests/fixtures/fake-home-repo",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).not.toContain("tests/fixtures");
    }
  });

  it("fails when CODELENS_HOME_REPO_DIR does not exist without leaking path", () => {
    const missingPath = "/nonexistent/secret/codelens-home-repo";
    const result = loadConfig({
      CODELENS_HOME_REPO_DIR: missingPath,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("BACKEND_UNAVAILABLE");
      expect(result.message).not.toContain(missingPath);
    }
  });

  it("fails when CODELENS_HOME_REPO_DIR points to a file instead of a directory", () => {
    const filePath = path.join(FAKE_REPO_DIR, "docs/wiki/index.md");
    const result = loadConfig({
      CODELENS_HOME_REPO_DIR: filePath,
    });
    expect(result.ok).toBe(false);
  });

  it("loads valid directory and applies safe defaults", () => {
    const result = loadConfig({
      CODELENS_HOME_REPO_DIR: FAKE_REPO_DIR,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.homeRepoDir).toBe(FAKE_REPO_DIR);
      expect(result.config.opencodeBin).toBe("opencode");
      expect(result.config.opencodeArgs).toEqual(["run", "--format", "json"]);
      expect(result.config.timeoutMs).toBe(45_000);
    }
  });

  it("parses JSON array CODELENS_OPENCODE_ARGS and custom timeout", () => {
    const result = loadConfig({
      CODELENS_HOME_REPO_DIR: FAKE_REPO_DIR,
      CODELENS_OPENCODE_BIN: "node",
      CODELENS_OPENCODE_ARGS: '["tests/fixtures/fake-opencode.mjs","--readonly"]',
      CODELENS_TIMEOUT_MS: "12000",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.opencodeBin).toBe("node");
      expect(result.config.opencodeArgs).toEqual([
        "tests/fixtures/fake-opencode.mjs",
        "--readonly",
      ]);
      expect(result.config.timeoutMs).toBe(12_000);
    }
  });

  it("parses whitespace-delimited CODELENS_OPENCODE_ARGS without shell expansion", () => {
    const result = loadConfig({
      CODELENS_HOME_REPO_DIR: FAKE_REPO_DIR,
      CODELENS_OPENCODE_ARGS: "run --format json",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.opencodeArgs).toEqual(["run", "--format", "json"]);
    }
  });

  it("rejects out-of-range CODELENS_TIMEOUT_MS", () => {
    const result = loadConfig({
      CODELENS_HOME_REPO_DIR: FAKE_REPO_DIR,
      CODELENS_TIMEOUT_MS: "50",
    });
    expect(result.ok).toBe(false);
  });
});
