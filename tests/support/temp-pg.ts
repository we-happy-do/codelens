import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

export type TempPgEngine = "auto" | "pglite" | "pg_ctl";

export interface TempPgOptions {
  engine?: TempPgEngine;
}

export interface TempPgInstance {
  databaseUrl: string;
  dataDir: string;
  engine: "pglite" | "pg_ctl";
  stop: () => Promise<void>;
}

function allocateEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (!address || typeof address === "string") {
        probe.close();
        reject(new Error("Failed to allocate ephemeral TCP port on 127.0.0.1"));
        return;
      }
      const { port } = address;
      probe.close((closeErr) => {
        if (closeErr) {
          reject(closeErr);
        } else {
          resolve(port);
        }
      });
    });
  });
}

function hasBinary(name: string): boolean {
  const result = spawnSync("which", [name], { stdio: "ignore" });
  return result.status === 0;
}

function resolveEngine(requested?: TempPgEngine): "pglite" | "pg_ctl" {
  const envEngine = process.env.CODELENS_TEMP_PG_ENGINE as TempPgEngine | undefined;
  const effective = requested ?? envEngine ?? "auto";

  if (effective === "pg_ctl") {
    if (!hasBinary("initdb") || !hasBinary("pg_ctl")) {
      throw new Error(
        "Temp PG engine 'pg_ctl' requested, but initdb/pg_ctl were not found in PATH",
      );
    }
    return "pg_ctl";
  }

  if (
    effective === "auto" &&
    envEngine === "pg_ctl" &&
    hasBinary("initdb") &&
    hasBinary("pg_ctl")
  ) {
    return "pg_ctl";
  }

  return "pglite";
}

async function startPgliteTempPg(): Promise<TempPgInstance> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codelens-temp-pg-"));
  const port = await allocateEphemeralPort();
  const db = await PGlite.create(dataDir);
  const server = new PGLiteSocketServer({
    db,
    host: "127.0.0.1",
    port,
  });

  try {
    await server.start();
  } catch (error) {
    await db.close().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
    throw error;
  }

  return createPgliteHandle(db, server, dataDir, port);
}

function createPgliteHandle(
  db: PGlite,
  server: PGLiteSocketServer,
  dataDir: string,
  port: number,
): TempPgInstance {
  let stopped = false;

  return {
    databaseUrl: `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`,
    dataDir,
    engine: "pglite",
    stop: async () => {
      if (stopped) {
        return;
      }
      stopped = true;
      try {
        await server.stop();
      } finally {
        try {
          await db.close();
        } finally {
          fs.rmSync(dataDir, { recursive: true, force: true });
        }
      }
    },
  };
}

async function startNativePgCtlTempPg(): Promise<TempPgInstance> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codelens-temp-pg-"));
  const port = await allocateEphemeralPort();
  const logFile = path.join(dataDir, "postgres.log");

  try {
    execFileSync(
      "initdb",
      ["-D", dataDir, "-U", "postgres", "-A", "trust", "--no-locale", "-E", "UTF8"],
      {
        stdio: "ignore",
      },
    );
    execFileSync(
      "pg_ctl",
      ["-D", dataDir, "-l", logFile, "-o", `-h 127.0.0.1 -p ${port} -k ${dataDir}`, "start"],
      { stdio: "ignore" },
    );
  } catch (error) {
    fs.rmSync(dataDir, { recursive: true, force: true });
    throw error;
  }

  let stopped = false;
  return {
    databaseUrl: `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`,
    dataDir,
    engine: "pg_ctl",
    stop: async () => {
      if (stopped) {
        return;
      }
      stopped = true;
      try {
        execFileSync("pg_ctl", ["-D", dataDir, "-m", "immediate", "stop"], { stdio: "ignore" });
      } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    },
  };
}

export async function startTempPg(options?: TempPgOptions): Promise<TempPgInstance> {
  const engine = resolveEngine(options?.engine);
  if (engine === "pg_ctl") {
    return startNativePgCtlTempPg();
  }
  return startPgliteTempPg();
}
