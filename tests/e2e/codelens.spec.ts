import { startSyntheticGateway } from "../support/synthetic-gateway";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { runMigrations } from "../../src/data/migrate";
import { createDbPool } from "../../src/data/pool";
import { bootstrapAdmin } from "../../src/data/users-repo";
import { startIsolatedStack, type RunningStack } from "../../scripts/start-stack";
import { createSyntheticWorkspace, type SyntheticWorkspace } from "../support/synthetic-fixtures";
import { startTempPg, type TempPgInstance } from "../support/temp-pg";

function createE2eFakeAdapter(dir: string): string {
  const scriptPath = path.join(dir, "e2e-opencode.mjs");
  const source = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("opencode 1.4.2-e2e\\n");
  process.exit(0);
}
if (args.includes("--help")) {
  process.stdout.write("Usage: opencode run [options]\\n  --format <fmt>\\n");
  process.exit(0);
}
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  const prompt = Buffer.concat(chunks).toString("utf8");
const evidence=prompt.split("<evidences>")[1]?.split("</evidences>")[0]??"";
const isConflict=evidence.includes('conflictHint="true"')
  if (isConflict) {
    process.stdout.write(JSON.stringify({
      outcome: "conflicting_evidence",
      confidence: "medium",
      moduleAlias: "进度汇总模块",
      categoryCode: "config_default_override",
      actionCode: "compare_rule_and_implementation",
      evidenceIds: ["EV-1","EV-2"],
      hasConflict: true,
    }));
  } else {
    process.stdout.write(JSON.stringify({
      outcome: "likely_cause",
      confidence: "high",
      moduleAlias: "进度汇总模块",
      categoryCode: "recalculation_not_triggered",
      actionCode: "verify_state_change_events",
      evidenceIds: ["EV-1"],
    }));
  }
  process.exit(0);
});
`;
  fs.writeFileSync(scriptPath, source, { mode: 0o755 });
  return scriptPath;
}

function buildE2ePolicyFile(workspace: SyntheticWorkspace): string {
  const raw = JSON.parse(fs.readFileSync(workspace.policyPath, "utf8")) as {
    projects: Array<{
      id: string;
      transmissionPolicy?: {
        allowSnippetTransmission: boolean;
        approvedDestinations: Array<{
          backendId: string;
          destination: string;
          allowSnippetTransmission: boolean;
        }>;
      };
      moduleAliases: Array<{ alias: string; pathPrefixes: string[] }>;
    }>;
  };

  for (const project of raw.projects) {
    if (project.id === "acme-orders") {
      project.moduleAliases = [
        {
          alias: "进度汇总模块",
          pathPrefixes: ["src/progress", "docs/wiki/progress-summary.md"],
        },
        {
          alias: "账单台账模块",
          pathPrefixes: ["src/billing", "docs/wiki/billing-ledger.md"],
        },
        {
          alias: "通知中继模块",
          pathPrefixes: ["src/relay", "docs/wiki/notification-relay.md"],
        },
      ];
    }
    if (project.id === "conflicting-wiki-app") {
      project.transmissionPolicy = {
        allowSnippetTransmission: true,
        approvedDestinations: [
          {
            backendId: "opencode",
            destination: "internal-model-gateway",
            allowSnippetTransmission: true,
          },
        ],
      };
      project.moduleAliases = [
        {
          alias: "进度汇总模块",
          pathPrefixes: ["src/progress", "docs/wiki/progress-summary.md"],
        },
      ];
    }
  }

  const outPath = path.join(workspace.baseDir, "codelens.e2e.policy.json");
  fs.writeFileSync(outPath, JSON.stringify(raw, null, 2), "utf8");
  return outPath;
}

test.describe("CodeLens Full Browser E2E", () => {
  let pg: TempPgInstance;
  let workspace: SyntheticWorkspace;
  let stack: RunningStack;
  let gateway: Awaited<ReturnType<typeof startSyntheticGateway>>;
  let adapterDir: string;
  let webUrl = "";

  test.beforeAll(async () => {
    pg = await startTempPg();
    workspace = await createSyntheticWorkspace();
    adapterDir = fs.mkdtempSync(path.join(os.tmpdir(), "codelens-e2e-adapter-"));
    gateway = await startSyntheticGateway(adapterDir);
    const adapterScript = createE2eFakeAdapter(adapterDir);
    const e2ePolicyPath = buildE2ePolicyFile(workspace);

    const pool = createDbPool(pg.databaseUrl);
    try {
      await runMigrations(pool);
      await bootstrapAdmin(pool, {
        username: "e2e_admin",
        password: "AdminPassword!2026",
      });
    } finally {
      await pool.end();
    }

    stack = await startIsolatedStack({
      databaseUrl: pg.databaseUrl,
      policyPath: e2ePolicyPath,
      adapterConfig: [
        {
          id: "opencode",
          displayName: "OpenCode CLI",
          binaryPath: adapterScript,
          defaultDestination: "internal-model-gateway",
          route: gateway.route("opencode", "internal-model-gateway", [
            "acme-orders",
            "conflicting-wiki-app",
          ]),
          timeoutMs: 10_000,
        },
        {
          id: "agy",
          displayName: "AGY CLI",
          binaryPath: adapterScript,
          defaultDestination: "internal-model-gateway",
          route: gateway.route("agy"),
          timeoutMs: 10_000,
        },
        {
          id: "codex",
          displayName: "Codex CLI",
          binaryPath: adapterScript,
          defaultDestination: "internal-model-gateway",
          route: gateway.route("codex"),
          timeoutMs: 10_000,
        },
      ],
      isolationVerified: true,
      webMode: "next-start",
      startupTimeoutMs: 30_000,
    });

    if (!stack.webUrl) {
      throw new Error("Expected webUrl from startIsolatedStack");
    }
    webUrl = stack.webUrl;
  });

  test.afterAll(async () => {
    if (stack) {
      await stack.stop().catch(() => undefined);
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

  test("complete admin + member diagnosis, conflict notice, live revocation, backends & sanitized audit flow", async ({
    browser,
  }) => {
    const adminContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const memberContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });

    const adminPage = await adminContext.newPage();
    const memberPage = await memberContext.newPage();

    try {
      // 1. Admin login
      await adminPage.goto(`${webUrl}/login`);
      await adminPage.locator("#login-username").fill("e2e_admin");
      await adminPage.locator("#login-password").fill("AdminPassword!2026");
      await adminPage.getByRole("button", { name: "登录工作台" }).click();
      await adminPage.waitForURL(`${webUrl}/`);
      await expect(adminPage.getByText("e2e_admin")).toBeVisible();

      // 2. Admin creates member
      await adminPage.getByRole("link", { name: "成员管理" }).click();
      await adminPage.waitForURL(`${webUrl}/admin/members`);
      await adminPage.locator("#new-member-username").fill("e2e_member");
      await adminPage.locator("#new-member-role").selectOption("member");
      await adminPage.locator("#new-member-password").fill("MemberPassword!2026");
      await adminPage.getByRole("button", { name: "创建成员" }).click();
      await expect(adminPage.getByText("已成功创建成员「e2e_member」")).toBeVisible();
      await expect(adminPage.getByRole("cell", { name: "e2e_member" })).toBeVisible();

      // 3. Admin assigns acme-orders (multi-root) + conflicting-wiki-app and selects approved backend
      await adminPage.getByRole("link", { name: "项目授权" }).click();
      await adminPage.waitForURL(`${webUrl}/admin/projects`);
      await expect(adminPage.getByText("代码根目录由部署启动配置只读锁定")).toBeVisible();

      const acmeSection = adminPage.locator("section", { hasText: "Acme 订单协作平台（测试）" });
      await expect(acmeSection).toBeVisible();
      await acmeSection.locator("select#backend-acme-orders").selectOption("opencode");
      await expect(adminPage.getByText("已保存项目「Acme 订单协作平台（测试）」")).toBeVisible();

      await acmeSection.getByLabel("e2e_member").click();
      await expect(acmeSection.getByLabel("e2e_member")).toBeChecked();

      const conflictSection = adminPage.locator("section", { hasText: "冲突 Wiki 示例应用" });
      await conflictSection.getByLabel("e2e_member").click();
      await expect(conflictSection.getByLabel("e2e_member")).toBeChecked();

      // 4. Member logs in
      await memberPage.goto(`${webUrl}/login`);
      await memberPage.locator("#login-username").fill("e2e_member");
      await memberPage.locator("#login-password").fill("MemberPassword!2026");
      await memberPage.getByRole("button", { name: "登录工作台" }).click();
      await memberPage.waitForURL(`${webUrl}/`);
      await expect(memberPage.getByText("e2e_member")).toBeVisible();

      // 5. Member submits Chinese symptom on acme-orders -> verifies 成功 locating 进度汇总模块 with ZERO paths/code
      await memberPage.locator("#project-select").selectOption("acme-orders");
      await memberPage
        .locator("#symptom-input")
        .fill("订单子项状态变更为已完成时，为什么进度汇总没有触发自动实时重算？");
      await memberPage.getByRole("button", { name: "开始定位" }).click();

      const statusRegion = memberPage.getByTestId("diagnosis-status-region");
      const reportPanel = memberPage.getByTestId("diagnosis-report-panel");

      await expect(statusRegion).toContainText("成功");
      await expect(reportPanel).toContainText("进度汇总模块");
      await expect(reportPanel).toContainText("建议核对状态变更事件");

      const reportText = (await reportPanel.innerText()) || "";
      expect(reportText).not.toContain("src/progress");
      expect(reportText).not.toContain("summary-updater.ts");
      expect(reportText).not.toContain("docs/wiki");
      expect(reportText).not.toContain("```");
      expect(reportText).not.toContain("CANARY_");

      // 6. Member submits unrelated symptom -> verifies 证据不足
      await memberPage.locator("#symptom-input").fill("量子跃迁星际导航引擎超光速异常报错");
      await memberPage.getByRole("button", { name: "开始定位" }).click();
      await expect(statusRegion).toContainText("证据不足");

      // 7. Member tests conflicting-evidence project -> verifies uncertainty notice
      await memberPage.locator("#project-select").selectOption("conflicting-wiki-app");
      await memberPage.locator("#symptom-input").fill("进度汇总自动实时重算为什么没有按规则生效？");
      await memberPage.getByRole("button", { name: "开始定位" }).click();
      await expect(statusRegion).toContainText("成功");
      await expect(reportPanel).toContainText("存在规则与实现冲突");
      await expect(reportPanel).toContainText("建议优先人工复核");

      // 8. Admin revokes member from acme-orders -> member immediately sees 权限不足
      await acmeSection.getByLabel("e2e_member").click();
      await expect(acmeSection.getByLabel("e2e_member")).not.toBeChecked();

      await memberPage.locator("#project-select").selectOption("acme-orders");
      await memberPage
        .locator("#symptom-input")
        .fill("订单状态更新后为什么进度百分比仍停留在旧值？");
      await memberPage.getByRole("button", { name: "开始定位" }).click();
      await expect(statusRegion).toContainText("权限不足");

      // 9. Admin checks /admin/backends
      await adminPage.getByRole("link", { name: "后端状态" }).click();
      await adminPage.waitForURL(`${webUrl}/admin/backends`);
      await expect(adminPage.getByRole("heading", { name: "OpenCode CLI" })).toBeVisible();
      await expect(adminPage.getByRole("heading", { name: "AGY CLI" })).toBeVisible();
      await expect(adminPage.getByRole("heading", { name: "Codex CLI" })).toBeVisible();
      await expect(adminPage.getByText("已通过隔离验证").first()).toBeVisible();

      // 10. Admin checks /admin/audit confirming sanitized audit rows only
      await adminPage.getByRole("link", { name: "审计日志" }).click();
      await adminPage.waitForURL(`${webUrl}/admin/audit`);
      const auditTable = adminPage.locator("table");
      await expect(auditTable).toBeVisible();
      await expect(auditTable).toContainText("diagnose");
      await expect(auditTable).toContainText("acme-orders");

      const auditPageText = await adminPage.locator("main").innerText();
      expect(auditPageText).not.toContain("订单子项状态变更为已完成时");
      expect(auditPageText).not.toContain("量子跃迁星际导航引擎");
      expect(auditPageText).not.toContain("CANARY_");
      expect(auditPageText).not.toContain("src/progress");
      expect(auditPageText).not.toContain(workspace.baseDir);
    } finally {
      await memberContext.close();
      await adminContext.close();
    }
  });
});
