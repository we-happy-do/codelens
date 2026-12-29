import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

if (process.env.CI === "true" || process.env.HUSKY === "0") {
  process.exit(0);
}

if (!fs.existsSync(path.resolve(".git"))) {
  process.exit(0);
}

const result = spawnSync("npx", ["husky"], {
  stdio: "inherit",
  shell: false,
});

process.exit(result.status ?? 0);
