import { createDbPool } from "../src/data/pool";
import { runMigrations } from "../src/data/migrate";

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error("[db-migrate] DATABASE_URL environment variable is required.");
    process.exit(1);
  }

  const pool = createDbPool(databaseUrl);
  try {
    const applied = await runMigrations(pool);
    if (applied.length === 0) {
      console.log("[db-migrate] Database schema is already up to date.");
    } else {
      console.log(`[db-migrate] Applied migrations: ${applied.join(", ")}`);
    }
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(
    `[db-migrate] Migration failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
});
