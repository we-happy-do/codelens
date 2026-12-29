#!/usr/bin/env node
import fs from "node:fs";
import { spawn } from "node:child_process";

const args = process.argv.slice(2);
const mode = process.env.FAKE_MODE || "ok";
const captureFile = process.env.FAKE_CAPTURE_FILE;
const pidFile = process.env.FAKE_GRANDCHILD_PID_FILE;

if (args.includes("--version")) {
  process.stdout.write("codex-cli 0.180.0-fake\n");
  process.exit(0);
}

if (args.includes("--help")) {
  if (mode === "missing_flag") {
    process.stdout.write("Usage: codex exec [OPTIONS]\n  --sandbox\n  --ephemeral\n");
  } else {
    process.stdout.write(
      [
        "Usage: codex exec [OPTIONS] [PROMPT]",
        "  --sandbox <MODE>",
        "  --ephemeral",
        "  --ignore-user-config",
        "  --ignore-rules",
        "  --web-search <MODE>",
        "  --no-read-memories",
        "  --no-subagents",
        "  --skip-git-repo-check",
        "  -C, --cd <DIR>",
        "  --output-schema <FILE>",
        "  -o, --output-last-message <FILE>",
      ].join("\n") + "\n",
    );
  }
  process.exit(0);
}

fs.writeSync(3, "codex");
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  const stdinText = Buffer.concat(chunks).toString("utf8");

  const outIdx = args.indexOf("-o");
  const outFile = outIdx !== -1 ? args[outIdx + 1] : null;
  const schemaIdx = args.indexOf("--output-schema");
  const schemaContent =
    schemaIdx !== -1 && args[schemaIdx + 1] && fs.existsSync(args[schemaIdx + 1])
      ? fs.readFileSync(args[schemaIdx + 1], "utf8")
      : null;

  if (captureFile) {
    const stat = fs.statSync(process.cwd());
    const payload = {
      adapter: "codex",
      argv: args,
      cwd: process.cwd(),
      cwdMode: stat.mode & 0o777,
      envKeys: Object.keys(process.env).sort(),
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

  const writeOutput = (content) => {
    if (outFile) {
      fs.writeFileSync(outFile, content, "utf8");
    } else {
      process.stdout.write(content);
    }
  };

  if (mode === "malformed") {
    writeOutput("{ malformed");
    process.exit(0);
  }

  if (mode === "prompt_leak") {
    writeOutput("PROMPT LEAK: function recalcProgress() { return false; }");
    process.exit(0);
  }

  if (mode === "extra_field") {
    writeOutput(
      JSON.stringify({
        outcome: "likely_cause",
        confidence: "high",
        moduleAlias: "进度汇总模块",
        categoryCode: "recalculation_not_triggered",
        actionCode: "verify_state_change_events",
        evidenceIds: ["EV-1"],
        extraFreeText: "forbidden",
      }),
    );
    process.exit(0);
  }

  writeOutput(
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
