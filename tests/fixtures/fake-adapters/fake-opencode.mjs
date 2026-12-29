#!/usr/bin/env node
import fs from "node:fs";
import { spawn } from "node:child_process";

const args = process.argv.slice(2);
const mode = process.env.FAKE_MODE || "ok";
const captureFile = process.env.FAKE_CAPTURE_FILE;
const pidFile = process.env.FAKE_GRANDCHILD_PID_FILE;

if (args.includes("--version")) {
  process.stdout.write("opencode 1.4.2-fake\n");
  process.exit(0);
}

if (args.includes("--help")) {
  if (mode === "missing_flag") {
    process.stdout.write("Usage: opencode run [options]\n  --quiet  Minimal output\n");
  } else {
    process.stdout.write(
      "Usage: opencode run [options]\n  --format <fmt>  Output format (text, json)\n",
    );
  }
  process.exit(0);
}

fs.writeSync(3, "opencode");
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  const stdinText = Buffer.concat(chunks).toString("utf8");

  if (captureFile) {
    const stat = fs.statSync(process.cwd());
    const payload = {
      adapter: "opencode",
      argv: args,
      cwd: process.cwd(),
      cwdMode: stat.mode & 0o777,
      envKeys: Object.keys(process.env).sort(),
      opencodeConfigContent: process.env.OPENCODE_CONFIG_CONTENT ?? null,
      stdinText,
    };
    fs.writeFileSync(captureFile, JSON.stringify(payload), "utf8");
  }

  if (mode === "hang_with_child") {
    const grandchild = spawn(
      process.execPath,
      ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 10000);"],
      { stdio: "ignore" },
    );
    if (pidFile) {
      fs.writeFileSync(
        pidFile,
        JSON.stringify({ childPid: process.pid, grandchildPid: grandchild.pid }),
        "utf8",
      );
    }
    process.stderr.write("FATAL: FAKE_SECRET_TOKEN_XYZ leaked on stderr\n");
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 10000);
    return;
  }

  if (mode === "stderr_secret") {
    process.stderr.write("ERROR: FAKE_SECRET_TOKEN_XYZ auth failure\n");
    process.exit(1);
  }

  if (mode === "malformed") {
    process.stdout.write("{ broken json ::: not closed");
    process.exit(0);
  }

  if (mode === "prompt_leak") {
    process.stdout.write("Leaked source: /srv/secret/src/billing.ts line 42: const token = 'abc';");
    process.exit(0);
  }

  if (mode === "extra_field") {
    process.stdout.write(
      JSON.stringify({
        outcome: "likely_cause",
        confidence: "high",
        moduleAlias: "进度汇总模块",
        categoryCode: "recalculation_not_triggered",
        actionCode: "verify_state_change_events",
        evidenceIds: ["EV-1"],
        rawSnippet: "leaked code line",
      }),
    );
    process.exit(0);
  }

  process.stdout.write(
    JSON.stringify({
      outcome: "likely_cause",
      confidence: "high",
      moduleAlias: "进度汇总模块",
      categoryCode: "recalculation_not_triggered",
      actionCode: "verify_state_change_events",
      evidenceIds: ["EV-1", "EV-2"],
    }),
  );
  process.exit(0);
});
