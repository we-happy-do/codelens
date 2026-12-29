import crypto from "node:crypto";
import { createDbPool } from "../src/data/pool";
import { runMigrations } from "../src/data/migrate";
import { bootstrapAdmin } from "../src/data/users-repo";

interface ParsedArgs {
  username: string | null;
  passwordStdin: boolean;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  let username: string | null = null;
  let passwordStdin = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--username") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("--username requires a value");
      }
      username = next;
      i += 1;
    } else if (arg?.startsWith("--username=")) {
      username = arg.slice("--username=".length);
    } else if (arg === "--password-stdin") {
      passwordStdin = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: npm run admin:bootstrap -- --username <name> [--password-stdin]\n" +
          "Password sources (priority order):\n" +
          "  1. --password-stdin (reads password from stdin)\n" +
          "  2. CODELENS_BOOTSTRAP_PASSWORD environment variable\n" +
          "  3. High-entropy random password generated once and printed to stdout",
      );
      process.exit(0);
    } else if (arg) {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { username, passwordStdin };
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks)
    .toString("utf8")
    .replace(/\r?\n$/, "");
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error("[admin:bootstrap] DATABASE_URL environment variable is required.");
    process.exit(1);
  }

  const { username, passwordStdin } = parseArgs(process.argv.slice(2));
  if (!username || username.trim().length === 0) {
    console.error("[admin:bootstrap] Explicit --username <name> is required.");
    process.exit(1);
  }

  let password: string;
  let generated = false;

  if (passwordStdin) {
    password = await readStdinText();
    if (password.length === 0) {
      console.error("[admin:bootstrap] Empty password received from stdin.");
      process.exit(1);
    }
  } else if (process.env.CODELENS_BOOTSTRAP_PASSWORD) {
    password = process.env.CODELENS_BOOTSTRAP_PASSWORD;
  } else {
    password = crypto.randomBytes(24).toString("base64url");
    generated = true;
  }

  const pool = createDbPool(databaseUrl);
  try {
    await runMigrations(pool);
    const result = await bootstrapAdmin(pool, { username, password });
    if (!result.created) {
      console.error(`[admin:bootstrap] Refused: ${result.reason ?? "unknown_error"}`);
      process.exit(1);
    }

    console.log(
      `[admin:bootstrap] Initial admin '${username.trim()}' created (id=${result.userId}).`,
    );
    if (generated) {
      console.log(`[admin:bootstrap] Generated one-time password (save immediately): ${password}`);
    }
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(
    `[admin:bootstrap] Failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
});
