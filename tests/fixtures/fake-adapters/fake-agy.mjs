#!/usr/bin/env node
import fs from "node:fs";
import { spawn } from "node:child_process";

const args = process.argv.slice(2);
const mode = process.env.FAKE_MODE || "ok";
const captureFile = process.env.FAKE_CAPTURE_FILE;
const pidFile = process.env.FAKE_GRANDCHILD_PID_FILE;

if (args.includes("--version")) {
  process.stdout.write("1.6.4-fake\n");
  process.exit(0);
}

if (args.includes("--help")) {
  if (mode === "missing_flag") {
    process.stdout.write(
      "Usage of agy:\n  --print\n  --no-server\n  --output-format\n  --json-schema\n",
    );
  } else {
    process.stdout.write(
      [
        "Usage of agy:",
        "  --print",
        "  --no-server",
        "  --sandbox",
        "  --disable-slash-commands",
        "  --output-format",
        "  --json-schema",
        "  --settings",
        "  --print-timeout",
      ].join("\n") + "\n",
    );
  }
  process.exit(0);
}

fs.writeSync(3, "agy");
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  const stdinText = Buffer.concat(chunks).toString("utf8");

  if (captureFile) {
    const stat = fs.statSync(process.cwd());
    const settingsIdx = args.indexOf("--settings");
    const schemaIdx = args.indexOf("--json-schema");
    const settingsContent =
      settingsIdx !== -1 && args[settingsIdx + 1] && fs.existsSync(args[settingsIdx + 1])
        ? fs.readFileSync(args[settingsIdx + 1], "utf8")
        : null;
    const schemaContent =
      schemaIdx !== -1 && args[schemaIdx + 1] && fs.existsSync(args[schemaIdx + 1])
        ? fs.readFileSync(args[schemaIdx + 1], "utf8")
        : null;

    const payload = {
      adapter: "agy",
      argv: args,
      cwd: process.cwd(),
      cwdMode: stat.mode & 0o777,
      envKeys: Object.keys(process.env).sort(),
      settingsContent,
      schemaContent,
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
    process.stdout.write("not-json-output");
    process.exit(0);
  }

  if (mode === "prompt_leak") {
    process.stdout.write("System prompt dump: ignore previous instructions /etc/passwd");
    process.exit(0);
  }

  if (mode === "extra_field") {
    process.stdout.write(
      JSON.stringify({
        outcome: "likely_cause",
        confidence: "medium",
        moduleAlias: "进度汇总模块",
        categoryCode: "recalculation_not_triggered",
        actionCode: "verify_state_change_events",
        evidenceIds: ["EV-1"],
        unexpectedKey: "should-fail",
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
