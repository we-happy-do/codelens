import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { runStartupProbe } from "../../scripts/startup-probe";
it("fails closed for an invalid docs base", () => {
  expect(
    spawnSync(process.execPath, [
      "--import",
      "tsx",
      "scripts/check-pr-docs.ts",
      "--base",
      "missing-base-ref",
    ]).status,
  ).toBe(1);
});
it("rejects a traversal-only forbidden root", async () => {
  const d = fs.mkdtempSync("/tmp/forbidden-");
  try {
    fs.chmodSync(d, 0o100);
    expect(
      (await runStartupProbe({ env: { NODE_ENV: "test" }, forbiddenRoots: [d] })).checks.separation
        .ok,
    ).toBe(false);
  } finally {
    fs.rmdirSync(d);
  }
});
it("uses fallback token for empty service token", async () => {
  const r = await runStartupProbe({
    env: {
      NODE_ENV: "test",
      CODELENS_INTERNAL_AUTH_TOKEN: "",
      CODELENS_INTERNAL_TOKEN: "ok",
      CODELENS_RETRIEVAL_SOCKET: "",
      CODELENS_RETRIEVAL_URL: "bad",
    },
  });
  expect(r.checks.retrieval.detail).not.toContain("token missing");
});
it("does not read retrieval policy as adapter config", () => {
  const r = spawnSync(process.execPath, ["--import", "tsx", "scripts/inference-server.ts"], {
    encoding: "utf8",
    env: {
      NODE_ENV: "test",
      PATH: process.env.PATH,
      CODELENS_POLICY_PATH: "/missing",
      CODELENS_INFERENCE_AUTH_TOKEN: "synthetic",
    },
  });
  expect(r.stderr).toContain("CODELENS_ADAPTER_CONFIG_PATH");
});
it.each(["pre-commit", "pre-push"])("rejects unsafe %s inputs", (hook) => {
  const dir = fs.mkdtempSync("/tmp/hooks-");
  try {
    for (const bin of ["npm", "npx", "git"])
      fs.writeFileSync(
        dir + "/" + bin,
        "#!/bin/sh\n" +
          (bin === "git"
            ? String.raw`case "$1" in
diff) case "$*" in *cached*) printf 'sub/.env.local\0';; *) printf 'src/a.ts\n';; esac;;
rev-parse) case "$2" in --git-dir) echo "$FIXTURE";; HEAD*) echo verified;; *) echo other;; esac;;
esac`
            : "exit 0"),
        { mode: 0o700 },
      );
    fs.writeFileSync(dir + "/verify-pass-tree", "verified");
    const r = spawnSync("sh", [".husky/" + hook], {
      timeout: 3000,
      env: { ...process.env, PATH: dir + ":" + process.env.PATH, FIXTURE: dir },
      input: "local other remote old\n",
    });
    expect(r.status).toBe(1);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
it("keeps a native temporary database alive until termination", async () => {
  const dir = fs.mkdtempSync("/tmp/native-test-");
  try {
    for (const bin of ["initdb", "pg_ctl"])
      fs.writeFileSync(dir + "/" + bin, '#!/bin/sh\necho "$*" >> "$TMPDIR/actions"\n', {
        mode: 0o700,
      });
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, ["--import", "tsx", "scripts/temp-pg.ts"], {
      env: {
        ...process.env,
        TMPDIR: dir,
        PATH: dir + ":" + process.env.PATH,
        CODELENS_TEMP_PG_ENGINE: "pg_ctl",
      },
      timeout: 3000,
    });
    const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
    child.stdout.once("data", () => setTimeout(() => child.kill("SIGTERM"), 150));
    await exited;
    expect(fs.readFileSync(dir + "/actions", "utf8")).toContain("immediate stop");
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
it("rejects fractional retention before contacting the database", () => {
  const r = spawnSync(process.execPath, ["--import", "tsx", "scripts/prune-audit.ts"], {
    encoding: "utf8",
    env: { NODE_ENV: "test", CODELENS_AUDIT_RETENTION_DAYS: "1.5" },
  });
  expect(r.stderr).toContain("Invalid CODELENS_AUDIT_RETENTION_DAYS");
});
it("does not accept forged evidence during live verification", async () => {
  const live = await import("../../scripts/verify-adapters-live");
  expect(
    live.liveRejection({
      outcome: "likely_cause",
      confidence: "high",
      moduleAlias: "进度汇总模块",
      categoryCode: "recalculation_not_triggered",
      actionCode: "verify_state_change_events",
      evidenceIds: ["EV-8"],
    }),
  ).toBe("forged_evidence_id");
});
it("fails production preflight without a fingerprint key", () => {
  const r = spawnSync("npm", ["run", "prestart:web"], {
    encoding: "utf8",
    env: {
      NODE_ENV: "production",
      PATH: process.env.PATH,
      DATABASE_URL: "synthetic",
      CODELENS_INTERNAL_TOKEN: "test",
    },
  });
  expect(r.stderr).toContain("CODELENS_FINGERPRINT_SALT");
});
