import { Pool, type PoolConfig } from "pg";

function isLikelyPgliteSocketUrl(databaseUrl: string): boolean {
  if (process.env.CODELENS_TEMP_PG_ENGINE === "pg_ctl") {
    return false;
  }
  if (process.env.CODELENS_TEMP_PG_ENGINE === "pglite") {
    return true;
  }
  try {
    const parsed = new URL(databaseUrl);
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : 5432;
    return (
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") &&
      port !== 5432 &&
      parsed.username === "postgres" &&
      parsed.password === "postgres" &&
      parsed.pathname === "/postgres"
    );
  } catch {
    return false;
  }
}

function resolveDefaultMaxConnections(databaseUrl: string): number {
  const envMax = process.env.CODELENS_DB_POOL_MAX;
  if (envMax) {
    const parsed = Number.parseInt(envMax, 10);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 100) {
      return parsed;
    }
  }
  // PGLiteSocketServer holds an exclusive WASM lock per attached TCP socket until closed;
  // pooling a single connection avoids socket-queue deadlocks while preserving full
  // transaction + advisory-lock semantics for external/native PostgreSQL.
  return isLikelyPgliteSocketUrl(databaseUrl) ? 1 : 20;
}

export function createDbPool(
  databaseUrl: string,
  overrides?: Omit<PoolConfig, "connectionString">,
): Pool {
  if (!databaseUrl || typeof databaseUrl !== "string" || databaseUrl.trim().length === 0) {
    throw new Error("DATABASE_URL must be a non-empty PostgreSQL connection string");
  }

  const pool = new Pool({
    connectionString: databaseUrl,
    max: resolveDefaultMaxConnections(databaseUrl),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ...overrides,
  });
  pool.on("error", () => console.error("[database] idle connection lost"));
  return pool;
}
