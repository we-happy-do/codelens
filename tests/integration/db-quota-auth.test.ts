import { spawn } from "node:child_process";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { computeQuestionFingerprint } from "@/domain/sanitization";
import { generateOpaqueToken, hashPassword, sha256Hex, verifyPassword } from "@/security/crypto";
import { startTempPg, type TempPgInstance } from "../support/temp-pg";
import { createDbPool } from "@/data/pool";
import { runMigrations } from "@/data/migrate";
import { bootstrapAdmin, usersRepo } from "@/data/users-repo";
import { sessionsRepo } from "@/data/sessions-repo";
import { projectsRepo } from "@/data/projects-repo";
import { quotaRepo } from "@/data/quota-repo";
import { auditRepo } from "@/data/audit-repo";

const FORBIDDEN_COLUMN_NAMES = [
  "question",
  "prompt",
  "raw_output",
  "snippet",
  "file_path",
  "wiki_body",
];

describe("Data Layer: migrations, auth/RBAC, atomic quotas, budgets & audit", () => {
  let pgInstance: TempPgInstance;
  let pool: Pool;

  let firstApplied: string[] = [];
  beforeAll(async () => {
    pgInstance = await startTempPg();
    pool = createDbPool(pgInstance.databaseUrl);
    firstApplied = await runMigrations(pool);
  });

  afterAll(async () => {
    if (pool) {
      await pool.end();
    }
    if (pgInstance) {
      await pgInstance.stop();
    }
  });

  it("runs migrations idempotently and contains zero sensitive columns", async () => {
    expect(firstApplied).toContain("001_initial_schema.sql");

    const secondApplied = await runMigrations(pool);
    expect(secondApplied).toEqual([]);

    const colsResult = await pool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name
       FROM information_schema.columns
       WHERE table_schema = 'public'`,
    );

    expect(colsResult.rows.length).toBeGreaterThan(0);
    for (const row of colsResult.rows) {
      expect(FORBIDDEN_COLUMN_NAMES).not.toContain(row.column_name.toLowerCase());
    }
  });

  it("bootstraps initial admin once with scrypt hash and refuses a second bootstrap", async () => {
    const first = await bootstrapAdmin(pool, {
      username: "admin-root",
      password: "SuperStrongBootstrapPassword!2026",
    });
    expect(first.created).toBe(true);
    expect(first.userId).toBeTruthy();

    const admin = await usersRepo.findUserByUsername(pool, "admin-root");
    expect(admin).not.toBeNull();
    expect(admin?.role).toBe("admin");
    expect(admin?.status).toBe("active");
    expect(admin?.passwordHash.startsWith("scrypt$")).toBe(true);
    expect(await verifyPassword("SuperStrongBootstrapPassword!2026", admin!.passwordHash)).toBe(
      true,
    );
    expect(await usersRepo.countAdmins(pool)).toBe(1);

    const second = await bootstrapAdmin(pool, {
      username: "admin-second",
      password: "AnotherStrongPassword!2026",
    });
    expect(second.created).toBe(false);
    expect(second.reason).toBe("admin_already_exists");
    expect(await usersRepo.countAdmins(pool)).toBe(1);
  });

  it("supports user CRUD, sessions, and immediate session/membership revocation", async () => {
    const member = await usersRepo.createUser(pool, {
      username: "alice-dev",
      passwordHash: hashPassword("AliceSecretPass!2026"),
      role: "member",
    });
    expect(member.status).toBe("active");

    const foundById = await usersRepo.findUserById(pool, member.id);
    expect(foundById?.username).toBe("alice-dev");

    const allUsers = await usersRepo.listUsers(pool);
    expect(allUsers.some((u) => u.id === member.id)).toBe(true);
    for (const u of allUsers) {
      expect("passwordHash" in u).toBe(false);
    }

    // Session lifecycle
    const rawToken = generateOpaqueToken(32);
    const tokenHash = sha256Hex(rawToken);
    const csrfToken = generateOpaqueToken(16);
    const now = new Date("2026-12-29T12:00:00.000Z");
    const expiresAt = new Date(now.getTime() + 3600_000);

    const session = await sessionsRepo.createSession(pool, {
      userId: member.id,
      tokenHash,
      csrfToken,
      expiresAt,
    });
    expect(session.userId).toBe(member.id);

    const active = await sessionsRepo.findActiveSessionByTokenHash(pool, tokenHash, now);
    expect(active?.id).toBe(session.id);

    await sessionsRepo.revokeSession(pool, tokenHash, now);
    const afterRevoke = await sessionsRepo.findActiveSessionByTokenHash(pool, tokenHash, now);
    expect(afterRevoke).toBeNull();

    // Project membership & live revocation
    await projectsRepo.setProjectMembers(pool, "proj-alpha", [member.id]);
    expect(await projectsRepo.isUserAuthorizedForProject(pool, member.id, "proj-alpha")).toBe(true);
    expect(await projectsRepo.listUserAuthorizedProjectIds(pool, member.id)).toEqual([
      "proj-alpha",
    ]);

    await projectsRepo.setProjectMembers(pool, "proj-alpha", []);
    expect(await projectsRepo.isUserAuthorizedForProject(pool, member.id, "proj-alpha")).toBe(
      false,
    );
    expect(await projectsRepo.listUserAuthorizedProjectIds(pool, member.id)).toEqual([]);

    // Project settings
    const setting = await projectsRepo.upsertProjectBackendSetting(pool, {
      projectId: "proj-alpha",
      defaultBackendId: "codex",
      enabled: true,
    });
    expect(setting.defaultBackendId).toBe("codex");
    const loadedSetting = await projectsRepo.getProjectSettings(pool, "proj-alpha");
    expect(loadedSetting?.defaultBackendId).toBe("codex");

    // Disable user & revoke all sessions
    const s2TokenHash = sha256Hex(generateOpaqueToken(32));
    await sessionsRepo.createSession(pool, {
      userId: member.id,
      tokenHash: s2TokenHash,
      csrfToken: generateOpaqueToken(16),
      expiresAt,
    });
    const updated = await usersRepo.updateUserStatusAndRole(pool, member.id, {
      status: "disabled",
    });
    expect(updated?.status).toBe("disabled");
    const revokedCount = await sessionsRepo.revokeAllUserSessions(pool, member.id, now);
    expect(revokedCount).toBe(1);
    expect(await sessionsRepo.findActiveSessionByTokenHash(pool, s2TokenHash, now)).toBeNull();
  });

  it("enforces atomic request quota under 12 concurrent calls with exact 5 allowed and 7 denied", async () => {
    const user = await usersRepo.createUser(pool, {
      username: "burst-user",
      passwordHash: hashPassword("BurstUserPass!2026"),
      role: "member",
    });
    const now = new Date("2026-12-29T13:05:10.000Z");

    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        quotaRepo.reserveRequestQuota(pool, {
          userId: user.id,
          projectId: "proj-burst",
          now,
          limits: {
            userPerMinute: 5,
            userPerHour: 30,
            projectPerHour: 120,
          },
        }),
      ),
    );

    const allowed = results.filter((r) => r.allowed);
    const denied = results.filter((r) => !r.allowed);

    expect(allowed).toHaveLength(5);
    expect(denied).toHaveLength(7);
    for (const d of denied) {
      if (!d.allowed) {
        expect(d.reason).toBe("user_minute_limit");
      }
    }

    // No refund on subsequent attempt within same minute
    const extra = await quotaRepo.reserveRequestQuota(pool, {
      userId: user.id,
      projectId: "proj-burst",
      now: new Date(now.getTime() + 10_000),
      limits: {
        userPerMinute: 5,
        userPerHour: 30,
        projectPerHour: 120,
      },
    });
    expect(extra).toEqual({ allowed: false, reason: "user_minute_limit" });

    // Next minute succeeds, and project_hour_limit rolls back cleanly without leaking user_minute increment
    const nextMinute = new Date("2026-12-29T13:06:05.000Z");
    const blockedByProject = await quotaRepo.reserveRequestQuota(pool, {
      userId: user.id,
      projectId: "proj-burst",
      now: nextMinute,
      limits: {
        userPerMinute: 5,
        userPerHour: 30,
        projectPerHour: 5, // already at 5 in this hour!
      },
    });
    expect(blockedByProject).toEqual({ allowed: false, reason: "project_hour_limit" });

    // Verify user_hour_limit check also rolls back cleanly without leaking user_minute increment
    const blockedByUserHour = await quotaRepo.reserveRequestQuota(pool, {
      userId: user.id,
      projectId: "proj-burst",
      now: nextMinute,
      limits: {
        userPerMinute: 5,
        userPerHour: 5, // already at 5 in this hour!
        projectPerHour: 120,
      },
    });
    expect(blockedByUserHour).toEqual({ allowed: false, reason: "user_hour_limit" });

    // Verify user_minute bucket for nextMinute was NOT incremented due to rollback
    const allowedWithNormalProjectLimit = await quotaRepo.reserveRequestQuota(pool, {
      userId: user.id,
      projectId: "proj-burst",
      now: nextMinute,
      limits: {
        userPerMinute: 1, // would fail if prior rolled-back call had leaked an increment
        userPerHour: 30,
        projectPerHour: 120,
      },
    });
    expect(allowedWithNormalProjectLimit).toEqual({ allowed: true });
  });

  it("enforces 24h cumulative extraction budgets for unique files (120) and bytes (96 KiB)", async () => {
    const user = await usersRepo.createUser(pool, {
      username: "budget-user",
      passwordHash: hashPassword("BudgetUserPass!2026"),
      role: "member",
    });
    const t0 = new Date("2026-12-29T14:00:00.000Z");

    // Charge 100 unique files across session 1
    const batch1 = Array.from({ length: 100 }, (_, i) => sha256Hex(`salt:file-${i}`));
    const res1 = await quotaRepo.chargeExtractionBudget(pool, {
      userId: user.id,
      projectId: "proj-files",
      fileHashes: batch1,
      snippetBytes: 1024,
      now: t0,
    });
    expect(res1).toEqual({ allowed: true, uniqueFiles24h: 100, bytes24h: 1024 });

    // Overlapping 50 existing + 20 new = 120 total -> allowed
    const batch2 = Array.from({ length: 70 }, (_, i) => sha256Hex(`salt:file-${50 + i}`));
    const res2 = await quotaRepo.chargeExtractionBudget(pool, {
      userId: user.id,
      projectId: "proj-files",
      fileHashes: batch2,
      snippetBytes: 1024,
      now: new Date(t0.getTime() + 60_000),
    });
    expect(res2).toEqual({ allowed: true, uniqueFiles24h: 120, bytes24h: 2048 });

    // 121st unique file -> blocked
    const res3 = await quotaRepo.chargeExtractionBudget(pool, {
      userId: user.id,
      projectId: "proj-files",
      fileHashes: [sha256Hex("salt:file-120")],
      snippetBytes: 512,
      now: new Date(t0.getTime() + 120_000),
    });
    expect(res3).toEqual({ allowed: false, reason: "cumulative_files_exceeded" });

    // Separate project for bytes budget (96 KiB = 98304 bytes)
    const b1 = await quotaRepo.chargeExtractionBudget(pool, {
      userId: user.id,
      projectId: "proj-bytes",
      fileHashes: [sha256Hex("salt:b1")],
      snippetBytes: 60 * 1024,
      now: t0,
    });
    expect(b1).toEqual({ allowed: true, uniqueFiles24h: 1, bytes24h: 60 * 1024 });

    const b2 = await quotaRepo.chargeExtractionBudget(pool, {
      userId: user.id,
      projectId: "proj-bytes",
      fileHashes: [sha256Hex("salt:b2")],
      snippetBytes: 36 * 1024 + 1,
      now: new Date(t0.getTime() + 60_000),
    });
    expect(b2).toEqual({ allowed: false, reason: "cumulative_bytes_exceeded" });

    // After 24h window passes, budget resets naturally
    const after24h = new Date(t0.getTime() + 24 * 60 * 60 * 1000 + 1000);
    const b3 = await quotaRepo.chargeExtractionBudget(pool, {
      userId: user.id,
      projectId: "proj-bytes",
      fileHashes: [sha256Hex("salt:b3")],
      snippetBytes: 4096,
      now: after24h,
    });
    expect(b3).toEqual({ allowed: true, uniqueFiles24h: 1, bytes24h: 4096 });
  });

  it("preserves later charges and disabled state across partial updates", async () => {
    const user = await usersRepo.createUser(pool, {
      username: "ordering",
      role: "member",
      passwordHash: hashPassword("test"),
    });
    const projectId = "ordering";
    for (const time of [20000, 10000])
      await quotaRepo.chargeExtractionBudget(pool, {
        userId: user.id,
        projectId,
        fileHashes: ["a"],
        snippetBytes: 1,
        now: new Date(time),
      });
    expect
      .soft(
        (
          await pool.query(
            "select last_seen_at from extraction_budget_files where project_id='ordering'",
          )
        ).rows[0].last_seen_at,
      )
      .toEqual(new Date(20000));
    await projectsRepo.upsertProjectBackendSetting(pool, {
      projectId,
      defaultBackendId: "agy",
      enabled: false,
    });
    expect
      .soft(
        (
          await projectsRepo.upsertProjectBackendSetting(pool, {
            projectId,
            defaultBackendId: "codex",
          })
        ).enabled,
      )
      .toBe(false);
  });
  it("serializes competing full membership replacements", async () => {
    const users = await Promise.all(
      ["locka", "lockb"].map((username) =>
        usersRepo.createUser(pool, {
          username,
          role: "member",
          passwordHash: hashPassword("test"),
        }),
      ),
    );
    await Promise.all(users.map((u) => projectsRepo.setProjectMembers(pool, "exclusive", [u.id])));
    const final = await projectsRepo.listProjectMemberIds(pool, "exclusive");
    expect(final).toHaveLength(1);
    expect(users.map((u) => u.id)).toContain(final[0]);
  });
  it("breaks audit ties by ID", async () => {
    const createdAt = new Date();
    const ids = [];
    for (let i = 0; i < 12; i++)
      ids.push(
        (
          await auditRepo.recordAuditEvent(pool, {
            projectId: "ties",
            createdAt,
            action: "diagnose",
            outcome: "completed",
          })
        ).id,
      );
    expect(
      (await auditRepo.queryAuditEvents(pool, { projectId: "ties" })).map((e) => e.id),
    ).toEqual(ids.sort().reverse());
  });
  it("blocks >= 3 near-duplicate queries within 10 minutes while allowing distinct queries", async () => {
    const user = await usersRepo.createUser(pool, {
      username: "probe-user",
      passwordHash: hashPassword("ProbeUserPass!2026"),
      role: "member",
    });
    const baseTime = new Date("2026-12-29T15:00:00.000Z");

    const fp1 = computeQuestionFingerprint("任务状态流转后进度汇总为什么没有重新计算");
    const fp2 = computeQuestionFingerprint("任务状态流转后进度汇总为什么没有重新计算呢");
    const fp3 = computeQuestionFingerprint("任务状态流转后进度汇总为啥没有重新计算");
    const fpDistinct = computeQuestionFingerprint("登录接口返回 401 令牌过期错误如何排查");

    const r1 = await quotaRepo.checkAndRecordSimilarityFingerprint(pool, {
      userId: user.id,
      projectId: "proj-sim",
      simhash64: fp1.simhash64,
      shingleHashes: fp1.shingleHashes,
      now: baseTime,
    });
    expect(r1.blocked).toBe(false);
    expect(r1.nearDuplicatesCount).toBe(1);

    const r2 = await quotaRepo.checkAndRecordSimilarityFingerprint(pool, {
      userId: user.id,
      projectId: "proj-sim",
      simhash64: fp2.simhash64,
      shingleHashes: fp2.shingleHashes,
      now: new Date(baseTime.getTime() + 60_000),
    });
    expect(r2.blocked).toBe(false);
    expect(r2.nearDuplicatesCount).toBe(2);

    const r3 = await quotaRepo.checkAndRecordSimilarityFingerprint(pool, {
      userId: user.id,
      projectId: "proj-sim",
      simhash64: fp3.simhash64,
      shingleHashes: fp3.shingleHashes,
      now: new Date(baseTime.getTime() + 120_000),
    });
    expect(r3.blocked).toBe(true);
    expect(r3.nearDuplicatesCount).toBeGreaterThanOrEqual(3);

    // Distinct query is still allowed
    const rDistinct = await quotaRepo.checkAndRecordSimilarityFingerprint(pool, {
      userId: user.id,
      projectId: "proj-sim",
      simhash64: fpDistinct.simhash64,
      shingleHashes: fpDistinct.shingleHashes,
      now: new Date(baseTime.getTime() + 150_000),
    });
    expect(rDistinct.blocked).toBe(false);
    expect(rDistinct.nearDuplicatesCount).toBe(1);
  });

  it("records, queries, and prunes audit events older than 30 days", async () => {
    const user = await usersRepo.createUser(pool, {
      username: "audit-user",
      passwordHash: hashPassword("AuditUserPass!2026"),
      role: "member",
    });

    const now = new Date("2026-12-29T16:00:00.000Z");
    const oldDate = new Date(now.getTime() - 35 * 24 * 60 * 60 * 1000);
    const recentDate = new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000);

    await auditRepo.recordAuditEvent(pool, {
      actorUserId: user.id,
      projectId: "proj-audit",
      action: "diagnose",
      backendId: "codex",
      outcome: "completed",
      candidateFileCount: 12,
      snippetCount: 4,
      snippetBytes: 2048,
      durationMs: 850,
      createdAt: oldDate,
    });

    await auditRepo.recordAuditEvent(pool, {
      actorUserId: user.id,
      projectId: "proj-audit",
      action: "diagnose",
      backendId: "opencode",
      outcome: "quota_exceeded",
      reasonCode: "user_minute_limit",
      createdAt: recentDate,
    });

    const beforePrune = await auditRepo.queryAuditEvents(pool, { projectId: "proj-audit" });
    expect(beforePrune).toHaveLength(2);

    const pruned = await auditRepo.pruneExpiredAuditEvents(pool, 30, now);
    expect(pruned).toBe(1);

    const afterPrune = await auditRepo.queryAuditEvents(pool, { projectId: "proj-audit" });
    expect(afterPrune).toHaveLength(1);
    expect(afterPrune[0]?.outcome).toBe("quota_exceeded");
    expect(afterPrune[0]?.reasonCode).toBe("user_minute_limit");
  });

  it("supports db:migrate and admin:bootstrap CLIs with one-time enforcement and zero default passwords", async () => {
    const cliPg = await startTempPg();
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const tsxBin = path.join(repoRoot, "node_modules", ".bin", "tsx");

    const runCli = (
      args: string[],
      stdinText?: string,
    ): Promise<{ code: number; stdout: string; stderr: string }> =>
      new Promise((resolve, reject) => {
        const child = spawn(tsxBin, args, {
          cwd: repoRoot,
          env: { ...process.env, DATABASE_URL: cliPg.databaseUrl },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        child.on("error", reject);
        child.on("close", (code) => {
          resolve({ code: code ?? 1, stdout, stderr });
        });
        if (stdinText !== undefined) {
          child.stdin.write(stdinText);
        }
        child.stdin.end();
      });

    try {
      const migrateRes = await runCli(["scripts/db-migrate.ts"]);
      expect(migrateRes.code).toBe(0);
      expect(migrateRes.stdout).toContain("001_initial_schema.sql");

      // First bootstrap with --password-stdin succeeds
      const firstBootstrap = await runCli(
        ["scripts/bootstrap-admin.ts", "--username", "cli-admin", "--password-stdin"],
        "CliBootstrapPass!2026\n",
      );
      expect(firstBootstrap.code).toBe(0);
      expect(firstBootstrap.stdout).toContain("Initial admin 'cli-admin' created");

      // Second bootstrap MUST fail with non-zero exit code
      const secondBootstrap = await runCli(
        ["scripts/bootstrap-admin.ts", "--username", "cli-admin-2", "--password-stdin"],
        "AnotherCliPass!2026\n",
      );
      expect(secondBootstrap.code).not.toBe(0);
      expect(secondBootstrap.stderr).toContain("admin_already_exists");
    } finally {
      await cliPg.stop();
    }
  });
});
