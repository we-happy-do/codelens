import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { createDbPool } from "@/data/pool";
import { createInferenceClient } from "@/services/inference/client";
import { createRetrievalClient } from "@/services/retrieval/client";
import { fingerprintSalt, parseListenTargetFromUrl } from "@/services/web/config";

export interface StartupProbeOptions {
  databaseUrl?: string;
  pool?: Pool;
  retrievalUrl?: string;
  inferenceUrl?: string;
  retrievalAuthToken?: string;
  inferenceAuthToken?: string;
  forbiddenRoots?: readonly string[];
  env?: NodeJS.ProcessEnv;
}

export interface ProbeCheckItem {
  ok: boolean;
  detail: string;
}

export interface StartupProbeResult {
  ok: boolean;
  checks: {
    db: ProbeCheckItem;
    retrieval: ProbeCheckItem;
    inference: ProbeCheckItem;
    separation: ProbeCheckItem;
  };
}

export async function runStartupProbe(opts: StartupProbeOptions = {}): Promise<StartupProbeResult> {
  const env = opts.env ?? process.env;
  const databaseUrl = opts.databaseUrl ?? env["DATABASE_URL"]?.trim() ?? "";
  const retrievalUrl =
    opts.retrievalUrl ||
    env["CODELENS_RETRIEVAL_SOCKET"]?.trim() ||
    env["CODELENS_RETRIEVAL_URL"]?.trim() ||
    "http://127.0.0.1:4101";
  const inferenceUrl =
    opts.inferenceUrl ||
    env["CODELENS_INFERENCE_SOCKET"]?.trim() ||
    env["CODELENS_INFERENCE_URL"]?.trim() ||
    "http://127.0.0.1:4102";
  const retrievalAuthToken =
    opts.retrievalAuthToken ||
    env["CODELENS_INTERNAL_AUTH_TOKEN"]?.trim() ||
    env["CODELENS_INTERNAL_TOKEN"]?.trim() ||
    "";
  const inferenceAuthToken =
    opts.inferenceAuthToken ||
    env["CODELENS_INFERENCE_AUTH_TOKEN"]?.trim() ||
    env["CODELENS_INTERNAL_AUTH_TOKEN"]?.trim() ||
    env["CODELENS_INTERNAL_TOKEN"]?.trim() ||
    "";

  // 1. DB check
  let dbCheck: ProbeCheckItem = { ok: false, detail: "DATABASE_URL missing" };
  if (opts.pool || databaseUrl) {
    const ownsPool = !opts.pool;
    const pool = opts.pool ?? createDbPool(databaseUrl);
    try {
      await pool.query("SELECT 1");
      const mig = await pool.query<{ cnt: number }>(
        "SELECT COUNT(*)::int AS cnt FROM schema_migrations",
      );
      const count = mig.rows[0]?.cnt ?? 0;
      dbCheck =
        count > 0
          ? { ok: true, detail: `connected (migrations=${count})` }
          : { ok: false, detail: "no migrations applied" };
    } catch (err) {
      dbCheck = {
        ok: false,
        detail: `db check failed: ${err instanceof Error ? err.message : "unknown"}`,
      };
    } finally {
      if (ownsPool) {
        await pool.end().catch(() => undefined);
      }
    }
  }

  // 2. Retrieval check
  let retrievalCheck: ProbeCheckItem = { ok: false, detail: "retrieval token missing" };
  if (retrievalAuthToken) {
    try {
      const client = createRetrievalClient({
        target: parseListenTargetFromUrl(retrievalUrl),
        authToken: retrievalAuthToken,
        timeoutMs: 5_000,
      });
      const [health, metadata] = await Promise.all([client.health(), client.metadata()]);
      const serialized = JSON.stringify(metadata);
      if (health.status === "ok" && !serialized.includes('"roots"')) {
        retrievalCheck = {
          ok: true,
          detail: `ok (projects=${health.projectCount})`,
        };
      } else {
        retrievalCheck = {
          ok: false,
          detail: "unexpected retrieval health or metadata response",
        };
      }
    } catch (err) {
      retrievalCheck = {
        ok: false,
        detail: `retrieval check failed: ${err instanceof Error ? err.message : "unknown"}`,
      };
    }
  }

  // 3. Inference check
  let inferenceCheck: ProbeCheckItem = { ok: false, detail: "inference token missing" };
  if (inferenceAuthToken) {
    try {
      const client = createInferenceClient({
        target: parseListenTargetFromUrl(inferenceUrl),
        authToken: inferenceAuthToken,
        timeoutMs: 10_000,
      });
      const [health, backends] = await Promise.all([client.health(), client.listBackends()]);
      if (health.status === "ok") {
        const availableCount = backends.backends.filter((b) => b.available).length;
        inferenceCheck = {
          ok: true,
          detail: `ok (backends=${health.backendCount}, available=${availableCount})`,
        };
      } else {
        inferenceCheck = { ok: false, detail: "unexpected inference health response" };
      }
    } catch (err) {
      inferenceCheck = {
        ok: false,
        detail: `inference check failed: ${err instanceof Error ? err.message : "unknown"}`,
      };
    }
  }

  // 4. Web process separation check
  const separationIssues: string[] = [];
  try {
    fingerprintSalt({ ...env, NODE_ENV: env.NODE_ENV ?? "production" });
  } catch {
    separationIssues.push("Invalid fingerprint salt");
  }
  if (env["CODELENS_POLICY_PATH"]?.trim()) {
    separationIssues.push("CODELENS_POLICY_PATH must not be set in Web process");
  }
  const forbiddenRoots =
    opts.forbiddenRoots ??
    (env["CODELENS_FORBIDDEN_PROBE_PATHS"] ?? "")
      .split(/[,:]/)
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
  for (const forbiddenPath of forbiddenRoots) {
    try {
      fs.accessSync(forbiddenPath, fs.constants.R_OK);
      separationIssues.push("forbidden root directly readable by Web process");
      break;
    } catch {
      try {
        if (fs.statSync(forbiddenPath).isDirectory()) {
          fs.accessSync(forbiddenPath, fs.constants.X_OK);
          separationIssues.push("forbidden root traversable by Web process");
          break;
        }
      } catch {
        continue;
      }
    }
  }
  const separationCheck: ProbeCheckItem =
    separationIssues.length === 0
      ? { ok: true, detail: "web policy separation verified" }
      : { ok: false, detail: separationIssues.join("; ") };

  const ok = dbCheck.ok && retrievalCheck.ok && inferenceCheck.ok && separationCheck.ok;
  return {
    ok,
    checks: {
      db: dbCheck,
      retrieval: retrievalCheck,
      inference: inferenceCheck,
      separation: separationCheck,
    },
  };
}

const isDirectExecution =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  runStartupProbe()
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      if (!result.ok) {
        process.exit(1);
      }
    })
    .catch((err) => {
      process.stderr.write(
        `[codelens-probe] fatal error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exit(1);
    });
}
