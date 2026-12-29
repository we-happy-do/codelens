import fs from "node:fs";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { startTempPg } from "../support/temp-pg";

describe("startTempPg", () => {
  it("starts a temporary PostgreSQL server, serves pg.Pool queries, and cleans up on stop", async () => {
    const instance = await startTempPg();
    expect(instance.databaseUrl).toMatch(
      /^postgresql:\/\/postgres:postgres@127\.0\.0\.1:\d+\/postgres$/,
    );
    expect(fs.existsSync(instance.dataDir)).toBe(true);

    const pool = new Pool({ connectionString: instance.databaseUrl });
    try {
      const result = await pool.query<{ ok: number }>("SELECT 1 AS ok");
      expect(result.rows[0]?.ok).toBe(1);
    } finally {
      await pool.end();
      await instance.stop();
    }

    // Stop must be idempotent and remove the temporary data directory
    await instance.stop();
    expect(fs.existsSync(instance.dataDir)).toBe(false);
  });

  it("allocates distinct ephemeral ports for concurrent instances", async () => {
    const [first, second] = await Promise.all([startTempPg(), startTempPg()]);
    try {
      expect(first.databaseUrl).not.toBe(second.databaseUrl);
      const poolA = new Pool({ connectionString: first.databaseUrl });
      const poolB = new Pool({ connectionString: second.databaseUrl });
      try {
        const [resA, resB] = await Promise.all([
          poolA.query<{ ok: number }>("SELECT 1 AS ok"),
          poolB.query<{ ok: number }>("SELECT 2 AS ok"),
        ]);
        expect(resA.rows[0]?.ok).toBe(1);
        expect(resB.rows[0]?.ok).toBe(2);
      } finally {
        await Promise.all([poolA.end(), poolB.end()]);
      }
    } finally {
      await Promise.all([first.stop(), second.stop()]);
    }
    expect(fs.existsSync(first.dataDir)).toBe(false);
    expect(fs.existsSync(second.dataDir)).toBe(false);
  });
});
