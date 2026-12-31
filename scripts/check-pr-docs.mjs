#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const ROOT = process.cwd();
const REQUIRED_FILES = ["AGENTS.md", "README.md", "docs/wiki/index.md"];
const FORBIDDEN_DIRS = [".planning", "docs/plans", "tmp-plans"];

let failed = false;

for (const relPath of REQUIRED_FILES) {
  const fullPath = path.join(ROOT, relPath);
  if (!fs.existsSync(fullPath)) {
    console.error(`ERROR: Missing required documentation file: ${relPath}`);
    failed = true;
    continue;
  }
  const content = fs.readFileSync(fullPath, "utf8").trim();
  if (content.length === 0) {
    console.error(`ERROR: Required documentation file is empty: ${relPath}`);
    failed = true;
  }
}

const wikiDir = path.join(ROOT, "docs/wiki");
if (fs.existsSync(wikiDir)) {
  const topicDocs = fs
    .readdirSync(wikiDir)
    .filter((f) => f.endsWith(".md") && f !== "index.md");
  if (topicDocs.length === 0) {
    console.error("ERROR: docs/wiki/ must contain at least one topic document.");
    failed = true;
  }
} else {
  console.error("ERROR: docs/wiki/ directory is missing.");
  failed = true;
}

for (const relDir of FORBIDDEN_DIRS) {
  const fullDir = path.join(ROOT, relDir);
  if (fs.existsSync(fullDir)) {
    console.error(`ERROR: Temporary planning directory must not exist: ${relDir}`);
    failed = true;
  }
}

if (failed) {
  process.exit(1);
}

console.log("OK: PR documentation checks passed.");
