import { createDbPool } from "@/data/pool";
import { pruneExpiredAuditEvents } from "@/data/audit-repo";
async function main() {
  const days = Number(process.env.CODELENS_AUDIT_RETENTION_DAYS ?? 30);
  if (
    !Number.isSafeInteger(days) ||
    days <= 0 ||
    !Number.isFinite(new Date(Date.now() - days * 86400000).getTime())
  ) {
    console.error("Invalid CODELENS_AUDIT_RETENTION_DAYS");
    process.exitCode = 1;
    return;
  }
  const pool = createDbPool(process.env.DATABASE_URL ?? "");
  try {
    console.log("Pruned audit rows", await pruneExpiredAuditEvents(pool, days));
  } finally {
    await pool.end();
  }
}
main().catch(() => {
  console.error("Audit pruning failed");
  process.exitCode = 1;
});
