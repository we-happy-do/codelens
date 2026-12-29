import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type EvidenceRouteId =
  | "login"
  | "workbench-diagnosed"
  | "workbench-insufficient"
  | "admin-projects"
  | "admin-backends"
  | "admin-audit";

export interface EvidenceViewport {
  name: string;
  width: number;
  height: number;
}

export interface EvidenceRouteSpec {
  id: EvidenceRouteId;
  path: string;
  title: string;
  requiresAuth: "none" | "member" | "admin";
}

export const EVIDENCE_VIEWPORTS: readonly EvidenceViewport[] = [
  { name: "1280x800", width: 1280, height: 800 },
  { name: "1920x1080", width: 1920, height: 1080 },
] as const;

export const EVIDENCE_ROUTES: readonly EvidenceRouteSpec[] = [
  {
    id: "login",
    path: "/login",
    title: "CodeLens 登录页",
    requiresAuth: "none",
  },
  {
    id: "workbench-diagnosed",
    path: "/",
    title: "问题定位工作台（成功状态）",
    requiresAuth: "member",
  },
  {
    id: "workbench-insufficient",
    path: "/",
    title: "问题定位工作台（证据不足状态）",
    requiresAuth: "member",
  },
  {
    id: "admin-projects",
    path: "/admin/projects",
    title: "管理后台 — 项目授权与后端选择",
    requiresAuth: "admin",
  },
  {
    id: "admin-backends",
    path: "/admin/backends",
    title: "管理后台 — 后端实时状态",
    requiresAuth: "admin",
  },
  {
    id: "admin-audit",
    path: "/admin/audit",
    title: "管理后台 — 脱敏审计日志",
    requiresAuth: "admin",
  },
] as const;

export const EVIDENCE_ROUTE_IDS: readonly EvidenceRouteId[] = EVIDENCE_ROUTES.map((r) => r.id);

export interface EvidenceCheckRecord {
  routeId: EvidenceRouteId;
  viewport: string;
  screenshotFile: string;
  overflowPx: number;
  axeSeriousOrCriticalCount: number;
  axeViolations: Array<{ id: string; impact: string; description: string }>;
  canaryHits: string[];
  consoleErrors: string[];
  passed: boolean;
}

export interface EvidenceSummaryReport {
  generatedAt: string;
  overallPassed: boolean;
  outputDir: string;
  records: EvidenceCheckRecord[];
}

export function resolveChromiumExecutablePath(defaultPath?: string): string | undefined {
  const envOverride = process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH"]?.trim();
  if (envOverride && fs.existsSync(envOverride)) {
    return envOverride;
  }

  if (defaultPath && fs.existsSync(defaultPath)) {
    return undefined;
  }

  const cacheDir =
    process.env["PLAYWRIGHT_BROWSERS_PATH"]?.trim() ||
    path.join(os.homedir(), ".cache", "ms-playwright");

  if (!fs.existsSync(cacheDir)) {
    return undefined;
  }

  const chromiumDirs = fs
    .readdirSync(cacheDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^chromium-\d+$/.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => {
      const numA = Number(a.replace("chromium-", ""));
      const numB = Number(b.replace("chromium-", ""));
      return numB - numA;
    });

  for (const dirName of chromiumDirs) {
    const candidates = [
      path.join(cacheDir, dirName, "chrome-linux64", "chrome"),
      path.join(cacheDir, dirName, "chrome-linux", "chrome"),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }

  return undefined;
}
