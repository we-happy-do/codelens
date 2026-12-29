import { startSyntheticGateway } from "../support/synthetic-gateway";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { POST as loginPost } from "@/app/api/auth/login/route";
import { POST as logoutPost } from "@/app/api/auth/logout/route";
import { GET as meGet } from "@/app/api/auth/me/route";
import { GET as healthGet } from "@/app/api/health/route";
import { GET as projectsGet } from "@/app/api/projects/route";
import { POST as diagnosePost } from "@/app/api/diagnose/route";
import { GET as adminAuditGet } from "@/app/api/admin/audit/route";
import { GET as adminBackendsGet } from "@/app/api/admin/backends/route";
import { GET as adminMembersGet, POST as adminMembersPost } from "@/app/api/admin/members/route";
import { PATCH as adminMemberPatch } from "@/app/api/admin/members/[id]/route";
import { GET as adminProjectsGet } from "@/app/api/admin/projects/route";
import { PATCH as adminProjectPatch } from "@/app/api/admin/projects/[id]/route";
import { queryAuditEvents } from "@/data/audit-repo";
import { runMigrations } from "@/data/migrate";
import { createDbPool } from "@/data/pool";
import {
  getProjectSettings,
  upsertProjectBackendSetting,
  setProjectMembers,
} from "@/data/projects-repo";
import { bootstrapAdmin, createUser } from "@/data/users-repo";
import { hashPassword } from "@/security/crypto";
import { createAdapterRegistry } from "@/services/inference/adapters/registry";
import { createInferenceClient } from "@/services/inference/client";
import { createInferenceServer, type InferenceServerHandle } from "@/services/inference/server";
import { createRetrievalClient } from "@/services/retrieval/client";
import { createRetrievalServer, type RetrievalServerHandle } from "@/services/retrieval/server";
import { createWebDeps, setWebDepsForTest, type WebDeps } from "@/services/web/config";
import { startIsolatedStack } from "../../scripts/start-stack";
import { runStartupProbe } from "../../scripts/startup-probe";
import { createSyntheticWorkspace, type SyntheticWorkspace } from "../support/synthetic-fixtures";
import { startTempPg, type TempPgInstance } from "../support/temp-pg";

const ORIGIN = "http://127.0.0.1:3000";

function extractSessionCookie(res: Response): string {
  const setCookie = res.headers.get("set-cookie");
  if (!setCookie) {
    throw new Error("Expected Set-Cookie header on login response");
  }
  const pair = setCookie.split(";")[0];
  if (!pair || !pair.startsWith("codelens_session=")) {
    throw new Error(`Unexpected Set-Cookie header: ${setCookie}`);
  }
  return pair;
}

function makeRequest(
  urlPath: string,
  opts?: {
    method?: string;
    cookie?: string;
    csrfToken?: string;
    origin?: string;
    body?: unknown;
  },
): Request {
  const headers = new Headers();
  headers.set("host", "127.0.0.1:3000");
  if (opts?.cookie) {
    headers.set("cookie", opts.cookie);
  }
  if (opts?.csrfToken) {
    headers.set("x-csrf-token", opts.csrfToken);
  }
  if (opts?.origin) {
    headers.set("origin", opts.origin);
  }
  let body: string | undefined;
  if (opts?.body !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(opts.body);
  }
  return new Request(`${ORIGIN}${urlPath}`, {
    method: opts?.method ?? "GET",
    headers,
    body,
  });
}

function createTestAdapterScript(dir: string, counterFile: string): string {
  const scriptPath = path.join(dir, "test-opencode.mjs");
  const source = `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("opencode 1.4.2-test\\n");
  process.exit(0);
}
if (args.includes("--help")) {
  process.stdout.write("Usage: opencode run [options]\\n  --format <fmt>\\n");
  process.exit(0);
}
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  fs.appendFileSync(${JSON.stringify(counterFile)}, "1\\n", "utf8");
  process.stdout.write(JSON.stringify({
    outcome: "likely_cause",
    confidence: "high",
    moduleAlias: "progress-summary",
    categoryCode: "recalculation_not_triggered",
    actionCode: "verify_state_change_events",
    evidenceIds: ["EV-1"],
  }));
  process.exit(0);
});
`;
  fs.writeFileSync(scriptPath, source, { mode: 0o755 });
  return scriptPath;
}

describe("Web API Security, RBAC, CSRF, Live Revocation & 3-Process Stack", () => {
  let pg: TempPgInstance;
  let workspace: SyntheticWorkspace;
  let retrievalServer: RetrievalServerHandle;
  let inferenceServer: InferenceServerHandle;
  let deps: WebDeps;
  let gateway: Awaited<ReturnType<typeof startSyntheticGateway>>;
  let adapterDir: string;
  let inferenceCounterFile: string;
  let fakeAdapterScript: string;

  let adminCookie = "";
  let adminCsrf = "";
  let memberUserId = "";
  let memberCookie = "";
  let memberCsrf = "";

  const retrievalToken = "test-retrieval-token-1234567890";
  const inferenceToken = "test-inference-token-0987654321";

  beforeAll(async () => {
    pg = await startTempPg();
    workspace = await createSyntheticWorkspace();
    adapterDir = fs.mkdtempSync(path.join(os.tmpdir(), "codelens-api-adapter-"));
    gateway = await startSyntheticGateway(adapterDir);
    inferenceCounterFile = path.join(adapterDir, "calls.log");
    fakeAdapterScript = createTestAdapterScript(adapterDir, inferenceCounterFile);

    const pool = createDbPool(pg.databaseUrl);
    await runMigrations(pool);

    const adminRes = await bootstrapAdmin(pool, {
      username: "rootadmin",
      password: "AdminPassword!2026",
    });
    expect(adminRes.created).toBe(true);

    const member = await createUser(pool, {
      username: "alice_member",
      passwordHash: hashPassword("MemberPassword!2026"),
      role: "member",
      status: "active",
    });
    memberUserId = member.id;

    // Authorize alice_member ONLY on acme-orders and missing-wiki-app (NOT conflicting-wiki-app)
    await setProjectMembers(pool, "acme-orders", [memberUserId]);
    await setProjectMembers(pool, "missing-wiki-app", [memberUserId]);

    retrievalServer = createRetrievalServer({
      policy: workspace.policy,
      authToken: retrievalToken,
      hashSecret: "test-hash-secret",
      listenTarget: { host: "127.0.0.1", port: 0 },
    });
    const retStarted = await retrievalServer.start();

    const registry = createAdapterRegistry({
      backends: [
        {
          id: "opencode",
          displayName: "OpenCode Test",
          binaryPath: fakeAdapterScript,
          defaultDestination: "internal-model-gateway",
          route: gateway.route("opencode"),
          timeoutMs: 10_000,
        },
        {
          id: "agy",
          displayName: "AGY Test",
          binaryPath: fakeAdapterScript,
          defaultDestination: "internal-model-gateway",
          route: gateway.route("agy"),
          timeoutMs: 10_000,
        },
        {
          id: "codex",
          displayName: "Codex Test",
          binaryPath: fakeAdapterScript,
          defaultDestination: "internal-model-gateway",
          route: gateway.route("codex"),
          timeoutMs: 10_000,
        },
      ],
      isolationVerified: true,
    });

    inferenceServer = createInferenceServer({
      registry,
      authToken: inferenceToken,
      listenTarget: { host: "127.0.0.1", port: 0 },
    });
    const infStarted = await inferenceServer.start();

    deps = createWebDeps({
      pool,
      retrievalClient: createRetrievalClient({
        target: retStarted.listenTarget,
        authToken: retrievalToken,
      }),
      inferenceClient: createInferenceClient({
        target: infStarted.listenTarget,
        authToken: inferenceToken,
      }),
      config: {
        databaseUrl: pg.databaseUrl,
        retrievalTarget: retStarted.listenTarget,
        inferenceTarget: infStarted.listenTarget,
        retrievalAuthToken: retrievalToken,
        inferenceAuthToken: inferenceToken,
        cookieName: "codelens_session",
        cookieSecure: false,
        sessionTtlMs: 3600_000,
        fingerprintSalt: "test-fp-salt",
        allowedOrigins: [ORIGIN],
      },
    });
    setWebDepsForTest(deps);
    const adminSession = await login("rootadmin", "AdminPassword!2026");
    adminCookie = adminSession.cookie;
    adminCsrf = adminSession.csrf;
    const memberSession = await login("alice_member", "MemberPassword!2026");
    memberCookie = memberSession.cookie;
    memberCsrf = memberSession.csrf;
  });

  async function login(username: string, password: string) {
    const r = await loginPost(
      makeRequest("/api/auth/login", {
        method: "POST",
        origin: ORIGIN,
        body: { username, password },
      }),
    );
    return { cookie: extractSessionCookie(r), csrf: (await r.json()).csrfToken as string };
  }
  afterAll(async () => {
    setWebDepsForTest(null);
    if (deps) {
      await deps.pool.end().catch(() => undefined);
    }
    if (inferenceServer) {
      await inferenceServer.close().catch(() => undefined);
    }
    if (retrievalServer) {
      await retrievalServer.close().catch(() => undefined);
    }
    if (workspace) {
      await workspace.cleanup().catch(() => undefined);
    }
    if (pg) {
      await pg.stop().catch(() => undefined);
    }
    gateway?.close();
    if (adapterDir) {
      fs.rmSync(adapterDir, { recursive: true, force: true });
    }
  });

  it("rejects unauthenticated requests to protected endpoints with 401 and Cache-Control: no-store", async () => {
    const responses = await Promise.all([
      projectsGet(makeRequest("/api/projects")),
      diagnosePost(
        makeRequest("/api/diagnose", {
          method: "POST",
          body: { projectId: "acme-orders", question: "为什么进度汇总未更新？" },
        }),
      ),
      adminMembersGet(makeRequest("/api/admin/members")),
      adminProjectsGet(makeRequest("/api/admin/projects")),
      adminBackendsGet(makeRequest("/api/admin/backends")),
      adminAuditGet(makeRequest("/api/admin/audit")),
    ]);

    for (const res of responses) {
      expect(res.status).toBe(401);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }

    const healthRes = await healthGet();
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get("cache-control")).toBe("no-store");
  });

  it("logs in admin and member with HttpOnly SameSite=Lax cookies and returns CSRF tokens", async () => {
    const adminRes = await loginPost(
      makeRequest("/api/auth/login", {
        method: "POST",
        origin: ORIGIN,
        body: { username: "rootadmin", password: "AdminPassword!2026" },
      }),
    );
    expect(adminRes.status).toBe(200);
    expect(adminRes.headers.get("cache-control")).toBe("no-store");
    const adminSetCookie = adminRes.headers.get("set-cookie") ?? "";
    expect(adminSetCookie).toContain("HttpOnly");
    expect(adminSetCookie).toContain("SameSite=Lax");
    expect(adminSetCookie).toContain("Path=/");
    const adminBody = (await adminRes.json()) as {
      user: { username: string; role: string };
      csrfToken: string;
    };
    expect(adminBody.user.username).toBe("rootadmin");
    expect(adminBody.user.role).toBe("admin");
    expect(adminBody.csrfToken.length).toBeGreaterThanOrEqual(32);

    const memberRes = await loginPost(
      makeRequest("/api/auth/login", {
        method: "POST",
        origin: ORIGIN,
        body: { username: "alice_member", password: "MemberPassword!2026" },
      }),
    );
    expect(memberRes.status).toBe(200);
    const memberBody = (await memberRes.json()) as {
      user: { username: string; role: string };
      csrfToken: string;
    };
    expect(memberBody.user.role).toBe("member");
    const memberCookie = extractSessionCookie(memberRes);
    const memberCsrf = memberBody.csrfToken;

    const meRes = await meGet(makeRequest("/api/auth/me", { cookie: memberCookie }));
    expect(meRes.status).toBe(200);
    expect(meRes.headers.get("cache-control")).toBe("no-store");
    const meBody = (await meRes.json()) as { user: { username: string }; csrfToken: string };
    expect(meBody.user.username).toBe("alice_member");
    expect(meBody.csrfToken).toBe(memberCsrf);
  });

  it("enforces CSRF token and same-origin checks on mutating endpoints", async () => {
    // Missing X-CSRF-Token
    const noCsrf = await diagnosePost(
      makeRequest("/api/diagnose", {
        method: "POST",
        cookie: memberCookie,
        origin: ORIGIN,
        body: { projectId: "acme-orders", question: "订单状态变为已完成为什么进度汇总未重算" },
      }),
    );
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.headers.get("cache-control")).toBe("no-store");

    // Cross-site Origin
    const badOrigin = await diagnosePost(
      makeRequest("/api/diagnose", {
        method: "POST",
        cookie: memberCookie,
        csrfToken: memberCsrf,
        origin: "https://evil.example",
        body: { projectId: "acme-orders", question: "订单状态变为已完成为什么进度汇总未重算" },
      }),
    );
    expect(badOrigin.status).toBe(403);
    expect(badOrigin.headers.get("cache-control")).toBe("no-store");
  });

  it("returns ONLY authorized projects with zero roots or filesystem paths", async () => {
    const res = await projectsGet(makeRequest("/api/projects", { cookie: memberCookie }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");

    const text = await res.text();
    expect(text).not.toContain("roots");
    expect(text).not.toContain(workspace.baseDir);
    expect(text).not.toContain("acme-orders-core");

    const body = JSON.parse(text) as { projects: Array<{ id: string }> };
    const ids = body.projects.map((p) => p.id).sort();
    expect(ids).toEqual(["acme-orders", "missing-wiki-app"]);
  });

  it("denies member diagnosis on unauthorized project and records sanitized audit event", async () => {
    const res = await diagnosePost(
      makeRequest("/api/diagnose", {
        method: "POST",
        cookie: memberCookie,
        csrfToken: memberCsrf,
        origin: ORIGIN,
        body: {
          projectId: "conflicting-wiki-app",
          question: "进度汇总为什么没有自动重算",
        },
      }),
    );
    expect(res.status).toBe(403);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe("permission_denied");

    const audits = await queryAuditEvents(deps.pool, {
      actorUserId: memberUserId,
      projectId: "conflicting-wiki-app",
      outcome: "permission_denied",
    });
    expect(audits.length).toBeGreaterThanOrEqual(1);
  });

  it("blocks non-admin member from all /api/admin/* endpoints with 403", async () => {
    const responses = await Promise.all([
      adminMembersGet(makeRequest("/api/admin/members", { cookie: memberCookie })),
      adminMembersPost(
        makeRequest("/api/admin/members", {
          method: "POST",
          cookie: memberCookie,
          csrfToken: memberCsrf,
          origin: ORIGIN,
          body: { username: "bob_new", password: "ValidPassword!2026", role: "member" },
        }),
      ),
      adminProjectsGet(makeRequest("/api/admin/projects", { cookie: memberCookie })),
      adminProjectPatch(
        makeRequest("/api/admin/projects/acme-orders", {
          method: "PATCH",
          cookie: memberCookie,
          csrfToken: memberCsrf,
          origin: ORIGIN,
          body: { enabled: false },
        }),
        { params: Promise.resolve({ id: "acme-orders" }) },
      ),
      adminBackendsGet(makeRequest("/api/admin/backends", { cookie: memberCookie })),
      adminAuditGet(makeRequest("/api/admin/audit", { cookie: memberCookie })),
    ]);

    for (const res of responses) {
      expect(res.status).toBe(403);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("enforces default-deny external snippet transmission without calling Inference", async () => {
    const beforeCalls = fs.existsSync(inferenceCounterFile)
      ? fs.readFileSync(inferenceCounterFile, "utf8").trim().split("\n").filter(Boolean).length
      : 0;

    const res = await diagnosePost(
      makeRequest("/api/diagnose", {
        method: "POST",
        cookie: memberCookie,
        csrfToken: memberCsrf,
        origin: ORIGIN,
        body: {
          projectId: "missing-wiki-app",
          question: "进度汇总重算工作器为什么返回零",
        },
      }),
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { status: string; reasonCode: string };
    expect(body.status).toBe("backend_unavailable");
    expect(body.reasonCode).toBe("destination_not_approved");

    const afterCalls = fs.existsSync(inferenceCounterFile)
      ? fs.readFileSync(inferenceCounterFile, "utf8").trim().split("\n").filter(Boolean).length
      : 0;
    expect(afterCalls).toBe(beforeCalls);
  });

  it("returns 503 without invoking the CLI when inference has a different destination", async () => {
    const previous = deps.inferenceClient;
    const registry = createAdapterRegistry({
      isolationVerified: true,
      backends: [
        {
          id: "opencode",
          displayName: "Synthetic",
          binaryPath: fakeAdapterScript,
          timeoutMs: 5000,
          defaultDestination: "unapproved-synthetic",
          route: gateway.route("opencode", "unapproved-synthetic"),
        },
      ],
    });
    const server = createInferenceServer({
      registry,
      authToken: inferenceToken,
      listenTarget: { host: "127.0.0.1", port: 0 },
    });
    const { listenTarget } = await server.start();
    try {
      deps.inferenceClient = createInferenceClient({
        target: listenTarget,
        authToken: inferenceToken,
      });
      const before = fs.existsSync(inferenceCounterFile)
        ? fs.readFileSync(inferenceCounterFile, "utf8")
        : "";
      const res = await diagnosePost(
        makeRequest("/api/diagnose", {
          method: "POST",
          cookie: memberCookie,
          csrfToken: memberCsrf,
          origin: ORIGIN,
          body: {
            projectId: "acme-orders",
            question: "账单台账 billing-ledger 金额汇总为何不一致",
          },
        }),
      );
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({
        status: "backend_unavailable",
        reasonCode: "inference_unavailable",
      });
      expect(
        fs.existsSync(inferenceCounterFile) ? fs.readFileSync(inferenceCounterFile, "utf8") : "",
      ).toBe(before);
    } finally {
      deps.inferenceClient = previous;
      await server.close();
    }
  });

  it("rejects roots, unknown fields, and disallowed backends in PATCH /api/admin/projects/[id]", async () => {
    const withRoots = await adminProjectPatch(
      makeRequest("/api/admin/projects/acme-orders", {
        method: "PATCH",
        cookie: adminCookie,
        csrfToken: adminCsrf,
        origin: ORIGIN,
        body: { roots: ["/etc"] },
      }),
      { params: Promise.resolve({ id: "acme-orders" }) },
    );
    expect(withRoots.status).toBe(400);
    expect(withRoots.headers.get("cache-control")).toBe("no-store");

    const disallowedBackend = await adminProjectPatch(
      makeRequest("/api/admin/projects/missing-wiki-app", {
        method: "PATCH",
        cookie: adminCookie,
        csrfToken: adminCsrf,
        origin: ORIGIN,
        body: { selectedBackendId: "codex" },
      }),
      { params: Promise.resolve({ id: "missing-wiki-app" }) },
    );
    expect(disallowedBackend.status).toBe(400);
    expect(disallowedBackend.headers.get("cache-control")).toBe("no-store");

    const invalidMember = await adminProjectPatch(
      makeRequest("/api/admin/projects/acme-orders", {
        method: "PATCH",
        cookie: adminCookie,
        csrfToken: adminCsrf,
        origin: ORIGIN,
        body: { memberUserIds: ["non-existent-member-id"] },
      }),
      { params: Promise.resolve({ id: "acme-orders" }) },
    );
    expect(invalidMember.status).toBe(400);
    expect(invalidMember.headers.get("cache-control")).toBe("no-store");
    const invalidMemberBody = (await invalidMember.json()) as { error: string };
    expect(invalidMemberBody.error).toBe("invalid_member_id");
  });

  it("bounds oversized diagnosis bodies", async () => {
    const res = await diagnosePost(
      makeRequest("/api/diagnose", {
        method: "POST",
        cookie: memberCookie,
        csrfToken: memberCsrf,
        origin: ORIGIN,
        body: { extra: "x".repeat(50000) },
      }),
    );
    expect(res.status).toBe(413);
  });
  it("keeps valid long questions within retrieval protocol", async () => {
    const res = await diagnosePost(
      makeRequest("/api/diagnose", {
        method: "POST",
        cookie: memberCookie,
        csrfToken: memberCsrf,
        origin: ORIGIN,
        body: { question: "进度汇总模块" + "x".repeat(120), projectId: "acme-orders" },
      }),
    );
    expect(res.status).toBe(200);
  });
  it("rejects last admin demotion", async () => {
    const id = (await deps.pool.query("select id from users where role='admin'")).rows[0].id;
    const r = await adminMemberPatch(
      makeRequest("/api/admin/members/" + id, {
        method: "PATCH",
        cookie: adminCookie,
        csrfToken: adminCsrf,
        origin: ORIGIN,
        body: { role: "member" },
      }),
      { params: Promise.resolve({ id }) },
    );
    try {
      expect(r.status).toBe(400);
    } finally {
      await deps.pool.query("update users set role='admin' where id=$1", [id]);
    }
  });
  it("rolls back combined changes and permits disabling obsolete settings", async () => {
    const id = "missing-wiki-app";
    const patch = (body: Record<string, unknown>) =>
      adminProjectPatch(
        makeRequest("/api/admin/projects/" + id, {
          method: "PATCH",
          cookie: adminCookie,
          csrfToken: adminCsrf,
          origin: ORIGIN,
          body,
        }),
        { params: Promise.resolve({ id }) },
      );
    try {
      expect((await patch({ enabled: false, memberUserIds: ["missing"] })).status).toBe(400);
      expect.soft(await getProjectSettings(deps.pool, id)).toBeNull();
      await upsertProjectBackendSetting(deps.pool, {
        projectId: id,
        defaultBackendId: "agy",
        enabled: true,
      });
      expect.soft((await patch({ enabled: false })).status).toBe(200);
      expect
        .soft((await patch({ membership: { userId: memberUserId, grant: false } })).status)
        .toBe(200);
      expect
        .soft(await getProjectSettings(deps.pool, id))
        .toMatchObject({ enabled: false, defaultBackendId: "agy" });
    } finally {
      await deps.pool.query("delete from project_settings where project_id=$1", [id]);
      await setProjectMembers(deps.pool, id, [memberUserId]);
    }
  });
  it("enforces immediate live revocation (RF-4) on membership removal and account disable", async () => {
    const originalId = memberUserId;
    const temp = await createUser(deps.pool, {
      username: "revocation_member",
      passwordHash: hashPassword("MemberPassword!2026"),
      role: "member",
    });
    await setProjectMembers(deps.pool, "acme-orders", [originalId, temp.id]);
    const { cookie: memberCookie, csrf: memberCsrf } = await login(
      "revocation_member",
      "MemberPassword!2026",
    );
    const { cookie: adminCookie, csrf: adminCsrf } = await login("rootadmin", "AdminPassword!2026");
    try {
      // Diagnosis #1 succeeds for authorized member
      const diag1 = await diagnosePost(
        makeRequest("/api/diagnose", {
          method: "POST",
          cookie: memberCookie,
          csrfToken: memberCsrf,
          origin: ORIGIN,
          body: {
            projectId: "acme-orders",
            question: "订单子项状态变为 COMPLETED 后为什么进度汇总没有重算",
          },
        }),
      );
      expect(diag1.status).toBe(200);
      expect(diag1.headers.get("cache-control")).toBe("no-store");
      const diag1Body = (await diag1.json()) as {
        status: string;
        summary: string;
        moduleAlias: string;
      };
      expect(diag1Body.status).toBe("completed");
      expect(diag1Body.moduleAlias).toBe("progress-summary");
      expect(diag1Body.summary).toContain("可能未触发重算");

      // Admin revokes the isolated member from acme-orders
      const revokeRes = await adminProjectPatch(
        makeRequest("/api/admin/projects/acme-orders", {
          method: "PATCH",
          cookie: adminCookie,
          csrfToken: adminCsrf,
          origin: ORIGIN,
          body: { memberUserIds: [originalId] },
        }),
        { params: Promise.resolve({ id: "acme-orders" }) },
      );
      expect(revokeRes.status).toBe(200);

      // Immediate next diagnosis with SAME valid cookie + CSRF token fails with 403 permission_denied
      const diag2 = await diagnosePost(
        makeRequest("/api/diagnose", {
          method: "POST",
          cookie: memberCookie,
          csrfToken: memberCsrf,
          origin: ORIGIN,
          body: {
            projectId: "acme-orders",
            question: "账单台账为什么没有触发重算",
          },
        }),
      );
      expect(diag2.status).toBe(403);
      const diag2Body = (await diag2.json()) as { status: string };
      expect(diag2Body.status).toBe("permission_denied");

      // Re-add member, then disable account -> immediate 403 permission_denied on very next request
      await adminProjectPatch(
        makeRequest("/api/admin/projects/acme-orders", {
          method: "PATCH",
          cookie: adminCookie,
          csrfToken: adminCsrf,
          origin: ORIGIN,
          body: { memberUserIds: [originalId, temp.id] },
        }),
        { params: Promise.resolve({ id: "acme-orders" }) },
      );

      const disableRes = await adminMemberPatch(
        makeRequest(`/api/admin/members/${temp.id}`, {
          method: "PATCH",
          cookie: adminCookie,
          csrfToken: adminCsrf,
          origin: ORIGIN,
          body: { status: "disabled" },
        }),
        { params: Promise.resolve({ id: temp.id }) },
      );
      expect(disableRes.status).toBe(200);

      const afterDisableProjects = await projectsGet(
        makeRequest("/api/projects", { cookie: memberCookie }),
      );
      expect(afterDisableProjects.status).toBe(403);
      const afterDisableProjectsBody = (await afterDisableProjects.json()) as { status: string };
      expect(afterDisableProjectsBody.status).toBe("permission_denied");

      const afterDisableDiag = await diagnosePost(
        makeRequest("/api/diagnose", {
          method: "POST",
          cookie: memberCookie,
          csrfToken: memberCsrf,
          origin: ORIGIN,
          body: {
            projectId: "acme-orders",
            question: "通知中继模块为什么没有发出状态事件",
          },
        }),
      );
      expect(afterDisableDiag.status).toBe(403);
      const afterDisableDiagBody = (await afterDisableDiag.json()) as { status: string };
      expect(afterDisableDiagBody.status).toBe("permission_denied");

      // Logout works for admin and revokes session
      const logoutRes = await logoutPost(
        makeRequest("/api/auth/logout", {
          method: "POST",
          cookie: adminCookie,
          csrfToken: adminCsrf,
          origin: ORIGIN,
        }),
      );
      expect(logoutRes.status).toBe(200);
      expect(logoutRes.headers.get("cache-control")).toBe("no-store");

      const afterLogoutMe = await meGet(makeRequest("/api/auth/me", { cookie: adminCookie }));
      expect(afterLogoutMe.status).toBe(401);
    } finally {
      await setProjectMembers(deps.pool, "acme-orders", [originalId]);
    }
  });

  it("spawns isolated processes with strictly segregated env vars and passes startup probe", async () => {
    const stack = await startIsolatedStack({
      databaseUrl: pg.databaseUrl,
      policyPath: workspace.policyPath,
      adapterConfig: [
        {
          id: "opencode",
          displayName: "OpenCode Isolated",
          binaryPath: fakeAdapterScript,
          defaultDestination: "internal-model-gateway",
          route: gateway.route("opencode"),
          timeoutMs: 10_000,
        },
      ],
      forbiddenProbePaths: [workspace.paths.unauthorizedSibling],
      webMode: "none",
    });

    try {
      expect(stack.pids.retrieval).toBeGreaterThan(0);
      expect(stack.pids.inference).toBeGreaterThan(0);
      expect(stack.pids.retrieval).not.toBe(stack.pids.inference);

      // Strict env segregation checks
      expect(stack.envAudit.retrievalEnvKeys).toContain("CODELENS_POLICY_PATH");
      expect(stack.envAudit.retrievalEnvKeys).toContain("CODELENS_INTERNAL_AUTH_TOKEN");
      expect(stack.envAudit.retrievalEnvKeys).not.toContain("DATABASE_URL");
      expect(stack.envAudit.retrievalEnvKeys).not.toContain("CODELENS_INFERENCE_AUTH_TOKEN");

      expect(stack.envAudit.inferenceEnvKeys).toContain("CODELENS_INFERENCE_AUTH_TOKEN");
      expect(stack.envAudit.inferenceEnvKeys).toContain("CODELENS_FORBIDDEN_PROBE_PATHS");
      expect(stack.envAudit.inferenceEnvKeys).not.toContain("DATABASE_URL");
      expect(stack.envAudit.inferenceEnvKeys).not.toContain("CODELENS_POLICY_PATH");
      expect(stack.envAudit.inferenceEnvKeys).not.toContain("CODELENS_INTERNAL_AUTH_TOKEN");

      expect(stack.envAudit.webEnvKeys).toContain("DATABASE_URL");
      expect(stack.envAudit.webEnvKeys).toContain("CODELENS_RETRIEVAL_URL");
      expect(stack.envAudit.webEnvKeys).toContain("CODELENS_INFERENCE_URL");
      expect(stack.envAudit.webEnvKeys).not.toContain("CODELENS_POLICY_PATH");

      const probeResult = await runStartupProbe({
        pool: deps.pool,
        databaseUrl: pg.databaseUrl,
        retrievalUrl: stack.retrievalUrl,
        inferenceUrl: stack.inferenceUrl,
        retrievalAuthToken: stack.retrievalAuthToken,
        inferenceAuthToken: stack.inferenceAuthToken,
      });
      expect(probeResult.ok).toBe(true);
      expect(probeResult.checks.db.ok).toBe(true);
      expect(probeResult.checks.retrieval.ok).toBe(true);
      expect(probeResult.checks.inference.ok).toBe(true);
      expect(probeResult.checks.separation.ok).toBe(true);

      // Verify startup probe fails closed when CODELENS_FORBIDDEN_PROBE_PATHS is readable via env
      const probeWithReadableForbidden = await runStartupProbe({
        pool: deps.pool,
        databaseUrl: pg.databaseUrl,
        retrievalUrl: stack.retrievalUrl,
        inferenceUrl: stack.inferenceUrl,
        retrievalAuthToken: stack.retrievalAuthToken,
        inferenceAuthToken: stack.inferenceAuthToken,
        env: {
          NODE_ENV: "test",
          CODELENS_FORBIDDEN_PROBE_PATHS: workspace.paths.unauthorizedSibling,
        },
      });
      expect(probeWithReadableForbidden.ok).toBe(false);
      expect(probeWithReadableForbidden.checks.separation.ok).toBe(false);

      // Verify stdout/stderr drain ring buffer captured process startup logs without deadlock
      const logs = stack.getLogs();
      expect(logs.retrieval).toContain("[codelens-retrieval] listening");
      expect(logs.inference).toContain("[codelens-inference] listening");
    } finally {
      await stack.stop();
    }
  });
});
