import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { chromium, type Page } from "@playwright/test";
import { runMigrations } from "../../src/data/migrate";
import { createDbPool } from "../../src/data/pool";
import { setProjectMembers } from "../../src/data/projects-repo";
import { bootstrapAdmin, createUser } from "../../src/data/users-repo";
import { hashPassword } from "../../src/security/crypto";
import { startIsolatedStack, type RunningStack } from "../../scripts/start-stack";
import { createSyntheticWorkspace, type SyntheticWorkspace } from "../support/synthetic-fixtures";
import { startTempPg, type TempPgInstance } from "../support/temp-pg";
import {
  EVIDENCE_ROUTE_IDS,
  EVIDENCE_VIEWPORTS,
  resolveChromiumExecutablePath,
  type EvidenceCheckRecord,
  type EvidenceRouteId,
  type EvidenceSummaryReport,
} from "./evidence-routes";

export interface CaptureEvidenceOptions {
  routes?: readonly EvidenceRouteId[];
  outputDir?: string;
}

function createEvidenceFakeAdapter(dir: string): string {
  const scriptPath = path.join(dir, "evidence-opencode.mjs");
  const source = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("opencode 1.4.2-evidence\\n");
  process.exit(0);
}
if (args.includes("--help")) {
  process.stdout.write("Usage: opencode run [options]\\n  --format <fmt>\\n");
  process.exit(0);
}
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  process.stdout.write(JSON.stringify({
    outcome: "likely_cause",
    confidence: "high",
    moduleAlias: "进度汇总模块",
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

function buildEvidencePolicyFile(workspace: SyntheticWorkspace): string {
  const raw = JSON.parse(fs.readFileSync(workspace.policyPath, "utf8")) as {
    projects: Array<{
      id: string;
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
  }
  const outPath = path.join(workspace.baseDir, "codelens.evidence.policy.json");
  fs.writeFileSync(outPath, JSON.stringify(raw, null, 2), "utf8");
  return outPath;
}

async function loginViaUi(
  page: Page,
  webUrl: string,
  username: string,
  password: string,
): Promise<void> {
  await page.goto(`${webUrl}/login`, { waitUntil: "networkidle" });
  await page.locator("#login-username").fill(username);
  await page.locator("#login-password").fill(password);
  await page.getByRole("button", { name: "登录工作台" }).click();
  await page.waitForURL(`${webUrl}/`);
  await page.waitForLoadState("networkidle");
}

async function prepareRoute(
  page: Page,
  webUrl: string,
  routeId: EvidenceRouteId,
  variantIndex: number,
): Promise<void> {
  switch (routeId) {
    case "login": {
      await page.goto(`${webUrl}/login`, { waitUntil: "networkidle" });
      await page.locator("#login-username").waitFor({ state: "visible" });
      break;
    }
    case "workbench-diagnosed": {
      await page.goto(`${webUrl}/`, { waitUntil: "networkidle" });
      await page.locator("#project-select").selectOption("acme-orders");
      const symptom =
        variantIndex === 0
          ? "订单子项状态变更为已完成时，为什么进度汇总没有触发重算？"
          : "订单完成事件到达后，进度汇总模块百分比停留在旧数值怎么排查？";
      await page.locator("#symptom-input").fill(symptom);
      await page.getByRole("button", { name: "开始定位" }).click();
      await page.getByTestId("diagnosis-status-region").getByText("成功").waitFor({
        state: "visible",
        timeout: 15_000,
      });
      await page
        .getByTestId("diagnosis-report-panel")
        .getByText("进度汇总模块", { exact: true })
        .waitFor({
          state: "visible",
          timeout: 15_000,
        });
      break;
    }
    case "workbench-insufficient": {
      await page.goto(`${webUrl}/`, { waitUntil: "networkidle" });
      await page.locator("#project-select").selectOption("acme-orders");
      const symptom =
        variantIndex === 0
          ? "量子跃迁星际导航引擎超光速异常报错"
          : "深空卫星轨道姿态解算遥测丢包异常";
      await page.locator("#symptom-input").fill(symptom);
      await page.getByRole("button", { name: "开始定位" }).click();
      await page.getByTestId("diagnosis-status-region").getByText("证据不足").waitFor({
        state: "visible",
        timeout: 15_000,
      });
      break;
    }
    case "admin-projects": {
      await page.goto(`${webUrl}/admin/projects`, { waitUntil: "networkidle" });
      await page.getByText("Acme 订单协作平台（测试）").waitFor({
        state: "visible",
        timeout: 15_000,
      });
      break;
    }
    case "admin-backends": {
      await page.goto(`${webUrl}/admin/backends`, { waitUntil: "networkidle" });
      await page.getByRole("heading", { name: "OpenCode CLI" }).waitFor({
        state: "visible",
        timeout: 15_000,
      });
      break;
    }
    case "admin-audit": {
      await page.goto(`${webUrl}/admin/audit`, { waitUntil: "networkidle" });
      await page.locator("table").waitFor({
        state: "visible",
        timeout: 15_000,
      });
      break;
    }
  }
}

function scanDomForCanaries(domText: string, workspace: SyntheticWorkspace): string[] {
  const hits: string[] = [];
  for (const canary of workspace.canaryList) {
    if (domText.includes(canary)) {
      hits.push(canary);
    }
  }
  if (/CANARY_[A-Z0-9_]+/.test(domText)) {
    hits.push("CANARY_PATTERN");
  }
  if (domText.includes(workspace.baseDir)) {
    hits.push("WORKSPACE_BASE_DIR");
  }
  if (domText.includes("src/progress/") || domText.includes("docs/wiki/")) {
    hits.push("RAW_SOURCE_PATH");
  }
  return hits;
}

function renderSummaryMarkdown(report: EvidenceSummaryReport): string {
  const lines: string[] = [
    "# CodeLens UI Evidence Summary",
    "",
    `- Generated At: \`${report.generatedAt}\``,
    `- overallPassed: \`${String(report.overallPassed)}\``,
    `- Output Directory: \`${report.outputDir}\``,
    `- Data Source: Strictly synthetic workspace (zero real business repos, zero secrets)`,
    "",
    "| Route | Viewport | Overflow (px) | Axe Serious/Critical | Canary Hits | Console Errors | Status | Screenshot |",
    "| --- | --- | ---: | ---: | ---: | ---: | --- | --- |",
  ];

  for (const rec of report.records) {
    lines.push(
      `| \`${rec.routeId}\` | \`${rec.viewport}\` | ${rec.overflowPx} | ${rec.axeSeriousOrCriticalCount} | ${rec.canaryHits.length} | ${rec.consoleErrors.length} | ${rec.passed ? "PASS" : "FAIL"} | \`${path.basename(rec.screenshotFile)}\` |`,
    );
  }

  const failed = report.records.filter((r) => !r.passed);
  if (failed.length > 0) {
    lines.push("", "## Failures", "");
    for (const rec of failed) {
      lines.push(`### ${rec.routeId} (${rec.viewport})`);
      if (rec.overflowPx > 0) {
        lines.push(`- Horizontal overflow: ${rec.overflowPx}px`);
      }
      if (rec.axeViolations.length > 0) {
        for (const v of rec.axeViolations) {
          lines.push(`- Axe [${v.impact}] ${v.id}: ${v.description}`);
        }
      }
      if (rec.canaryHits.length > 0) {
        lines.push(`- Canary/leak hits: ${rec.canaryHits.join(", ")}`);
      }
      if (rec.consoleErrors.length > 0) {
        lines.push(`- Console errors: ${rec.consoleErrors.join(" | ")}`);
      }
    }
  }

  lines.push("");
  return lines.join("\n");
}

export async function captureUiEvidence(
  options?: CaptureEvidenceOptions,
): Promise<EvidenceSummaryReport> {
  const selectedRoutes: readonly EvidenceRouteId[] =
    options?.routes && options.routes.length > 0 ? options.routes : EVIDENCE_ROUTE_IDS;
  const outputDir = path.resolve(
    options?.outputDir ?? path.join(process.cwd(), "test-results", "evidence"),
  );
  fs.mkdirSync(outputDir, { recursive: true });

  let pg: TempPgInstance | null = null;
  let workspace: SyntheticWorkspace | null = null;
  let stack: RunningStack | null = null;
  let adapterDir: string | null = null;

  const records: EvidenceCheckRecord[] = [];

  try {
    pg = await startTempPg();
    workspace = await createSyntheticWorkspace();
    adapterDir = fs.mkdtempSync(path.join(os.tmpdir(), "codelens-evidence-adapter-"));
    const adapterScript = createEvidenceFakeAdapter(adapterDir);
    const evidencePolicyPath = buildEvidencePolicyFile(workspace);

    const pool = createDbPool(pg.databaseUrl);
    try {
      await runMigrations(pool);
      await bootstrapAdmin(pool, {
        username: "evidence_admin",
        password: "AdminPassword!2026",
      });
      const member = await createUser(pool, {
        username: "evidence_member",
        passwordHash: hashPassword("MemberPassword!2026"),
        role: "member",
        status: "active",
      });
      await setProjectMembers(pool, "acme-orders", [member.id]);
    } finally {
      await pool.end();
    }

    stack = await startIsolatedStack({
      databaseUrl: pg.databaseUrl,
      policyPath: evidencePolicyPath,
      adapterConfig: [
        {
          id: "opencode",
          displayName: "OpenCode CLI",
          binaryPath: adapterScript,
          defaultDestination: "internal-model-gateway",
          timeoutMs: 10_000,
        },
        {
          id: "agy",
          displayName: "AGY CLI",
          binaryPath: adapterScript,
          defaultDestination: "internal-model-gateway",
          timeoutMs: 10_000,
        },
        {
          id: "codex",
          displayName: "Codex CLI",
          binaryPath: adapterScript,
          defaultDestination: "internal-model-gateway",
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
    const webUrl = stack.webUrl;

    const executablePath = resolveChromiumExecutablePath(chromium.executablePath());
    const browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });

    try {
      const anonContext = await browser.newContext();
      const memberContext = await browser.newContext();
      const adminContext = await browser.newContext();

      try {
        const anonPage = await anonContext.newPage();
        const memberPage = await memberContext.newPage();
        const adminPage = await adminContext.newPage();

        const needsMember = selectedRoutes.some(
          (r) => r === "workbench-diagnosed" || r === "workbench-insufficient",
        );
        const needsAdmin = selectedRoutes.some(
          (r) => r === "admin-projects" || r === "admin-backends" || r === "admin-audit",
        );

        if (needsMember) {
          await loginViaUi(memberPage, webUrl, "evidence_member", "MemberPassword!2026");
        }
        if (needsAdmin) {
          await loginViaUi(adminPage, webUrl, "evidence_admin", "AdminPassword!2026");
        }

        // Seed at least one diagnosis audit event if admin-audit is captured without workbench routes
        if (selectedRoutes.includes("admin-audit") && !needsMember) {
          await loginViaUi(memberPage, webUrl, "evidence_member", "MemberPassword!2026");
          await prepareRoute(memberPage, webUrl, "workbench-diagnosed", 0);
        }

        for (const routeId of selectedRoutes) {
          const page =
            routeId === "login"
              ? anonPage
              : routeId.startsWith("workbench-")
                ? memberPage
                : adminPage;

          for (let vpIdx = 0; vpIdx < EVIDENCE_VIEWPORTS.length; vpIdx += 1) {
            const vp = EVIDENCE_VIEWPORTS[vpIdx]!;
            const consoleErrors: string[] = [];
            const onConsole = (msg: { type: () => string; text: () => string }) => {
              if (msg.type() === "error") {
                consoleErrors.push(msg.text());
              }
            };
            const onPageError = (err: Error) => {
              consoleErrors.push(err.message);
            };

            page.on("console", onConsole);
            page.on("pageerror", onPageError);

            try {
              await page.setViewportSize({ width: vp.width, height: vp.height });
              await prepareRoute(page, webUrl, routeId, vpIdx);

              const screenshotFile = path.join(outputDir, `${routeId}-${vp.name}.png`);
              await page.screenshot({ path: screenshotFile, fullPage: true });

              const overflowPx = await page.evaluate(() => {
                const el = document.documentElement;
                return Math.max(0, el.scrollWidth - el.clientWidth);
              });

              const axeResults = await new AxeBuilder({ page }).analyze();
              const seriousOrCritical = axeResults.violations
                .filter((v) => v.impact === "serious" || v.impact === "critical")
                .map((v) => ({
                  id: v.id,
                  impact: v.impact ?? "unknown",
                  description: v.description,
                }));

              const domText = await page.evaluate(() => document.body.innerText || "");
              const canaryHits = scanDomForCanaries(domText, workspace);

              const passed =
                overflowPx === 0 &&
                seriousOrCritical.length === 0 &&
                canaryHits.length === 0 &&
                consoleErrors.length === 0;

              records.push({
                routeId,
                viewport: vp.name,
                screenshotFile,
                overflowPx,
                axeSeriousOrCriticalCount: seriousOrCritical.length,
                axeViolations: seriousOrCritical,
                canaryHits,
                consoleErrors,
                passed,
              });
            } finally {
              page.off("console", onConsole);
              page.off("pageerror", onPageError);
            }
          }
        }
      } finally {
        await anonContext.close();
        await memberContext.close();
        await adminContext.close();
      }
    } finally {
      await browser.close();
    }

    const report: EvidenceSummaryReport = {
      generatedAt: new Date().toISOString(),
      overallPassed: records.length > 0 && records.every((r) => r.passed),
      outputDir,
      records,
    };

    fs.writeFileSync(path.join(outputDir, "summary.md"), renderSummaryMarkdown(report), "utf8");
    fs.writeFileSync(path.join(outputDir, "summary.json"), JSON.stringify(report, null, 2), "utf8");

    return report;
  } finally {
    if (stack) {
      await stack.stop().catch(() => undefined);
    }
    if (workspace) {
      await workspace.cleanup().catch(() => undefined);
    }
    if (pg) {
      await pg.stop().catch(() => undefined);
    }
    if (adapterDir) {
      fs.rmSync(adapterDir, { recursive: true, force: true });
    }
  }
}
