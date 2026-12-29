// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdminAuditPanel } from "@/components/AdminAuditPanel";
import { AdminBackendsPanel } from "@/components/AdminBackendsPanel";
import { AdminMembersPanel } from "@/components/AdminMembersPanel";
import { AdminProjectsPanel } from "@/components/AdminProjectsPanel";
import { DiagnoseWorkbench } from "@/components/DiagnoseWorkbench";
import type {
  AdminBackendItem,
  AdminProjectItem,
  AuditEventItem,
  AuthUser,
  DiagnoseResponse,
  UserProjectItem,
} from "@/components/workbench-types";
import type { DiagnosisStatus } from "@/domain/types";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const SAMPLE_PROJECTS: UserProjectItem[] = [
  {
    id: "billing-core",
    displayName: "计费结算核心",
    selectedBackendId: "opencode",
    allowedBackendIds: ["opencode", "agy"],
    allowSnippetTransmission: true,
    publicModules: ["进度汇总模块", "结算账单模块"],
    enabled: true,
  },
];

const SAMPLE_ADMIN_PROJECTS: AdminProjectItem[] = [
  {
    id: "billing-core",
    displayName: "计费结算核心",
    selectedBackendId: "opencode",
    allowedBackendIds: ["opencode", "codex"],
    allowedDestinations: [
      {
        backendId: "opencode",
        destination: "https://approved.example.invalid/opencode",
        allowSnippetTransmission: true,
      },
    ],
    allowSnippetTransmission: true,
    publicModules: ["进度汇总模块", "结算账单模块"],
    enabled: true,
    memberUserIds: ["u-member-1"],
  },
];

const SAMPLE_MEMBERS: AuthUser[] = [
  {
    id: "u-admin-1",
    username: "admin",
    role: "admin",
    status: "active",
    createdAt: "2026-12-01T08:00:00.000Z",
    updatedAt: "2026-12-01T08:00:00.000Z",
  },
  {
    id: "u-member-1",
    username: "alice",
    role: "member",
    status: "active",
    createdAt: "2026-12-02T08:00:00.000Z",
    updatedAt: "2026-12-02T08:00:00.000Z",
  },
];

describe("DiagnoseWorkbench", () => {
  const statusCases: Array<{
    status: DiagnosisStatus;
    expectedLabel: string;
    result?: DiagnoseResponse;
  }> = [
    { status: "retrieving", expectedLabel: "检索中" },
    { status: "analyzing", expectedLabel: "分析中" },
    {
      status: "completed",
      expectedLabel: "成功",
      result: {
        status: "completed",
        outcome: "likely_cause",
        confidence: "high",
        moduleAlias: "进度汇总模块",
        categoryCode: "recalculation_not_triggered",
        actionCode: "verify_state_change_events",
        evidenceIds: ["EV-1", "EV-2"],
        evidenceKinds: ["wiki", "source"],
        hasConflict: false,
        summary: "进度汇总模块可能未触发重算，依据为规则文档与实现线索，建议核对状态变更事件",
        evidenceSummary: "规则文档与实现线索",
        nextStep: "建议核对状态变更事件",
        uncertaintyNotice: null,
        backendId: "opencode",
      },
    },
    {
      status: "insufficient_evidence",
      expectedLabel: "证据不足",
      result: {
        status: "insufficient_evidence",
        outcome: "insufficient_evidence",
        confidence: "low",
        summary: "当前可用依据不足，暂无法确定明确根因，建议补充问题现象或核对相关业务规则",
        evidenceSummary: "暂无足够依据",
        nextStep: "补充问题发生场景与预期状态变化后再次定位",
      },
    },
    {
      status: "permission_denied",
      expectedLabel: "权限不足",
      result: {
        status: "permission_denied",
        summary: "您当前无权访问该项目或项目已停用，请联系管理员核实权限。",
      },
    },
    {
      status: "quota_exceeded",
      expectedLabel: "额度耗尽",
      result: {
        status: "quota_exceeded",
        summary: "当前请求已达到配额上限，请稍后再试。",
      },
    },
    {
      status: "backend_unavailable",
      expectedLabel: "后端不可用",
      result: {
        status: "backend_unavailable",
        summary: "模型推理后端当前不可用，未自动切换其他后端，请稍后重试。",
      },
    },
  ];

  for (const tc of statusCases) {
    it(`renders Chinese status label "${tc.expectedLabel}" for status "${tc.status}"`, () => {
      render(
        <DiagnoseWorkbench
          csrfToken="test-csrf-token"
          initialProjects={SAMPLE_PROJECTS}
          initialStatus={tc.status}
          initialResult={tc.result ?? null}
        />,
      );

      const statusRegion = screen.getByTestId("diagnosis-status-region");
      expect(statusRegion).toHaveTextContent(tc.expectedLabel);
    });
  }

  it("renders structured report with conflict alert and zero external links, code blocks, or file paths", () => {
    const conflictReport: DiagnoseResponse = {
      status: "completed",
      outcome: "conflicting_evidence",
      confidence: "medium",
      moduleAlias: "进度汇总模块",
      categoryCode: "recalculation_not_triggered",
      actionCode: "verify_state_change_events",
      evidenceIds: ["EV-1", "EV-2"],
      evidenceKinds: ["wiki", "source"],
      hasConflict: true,
      summary:
        "进度汇总模块可能未触发重算，依据为规则文档与实现线索，建议核对状态变更事件；规则文档与实现线索存在冲突，当前结论存在不确定性，建议优先人工复核",
      evidenceSummary: "规则文档与实现线索",
      nextStep: "建议核对状态变更事件",
      uncertaintyNotice: "规则文档与实现线索存在冲突，当前结论存在不确定性，建议优先人工复核",
      backendId: "opencode",
    };

    render(
      <DiagnoseWorkbench
        csrfToken="test-csrf-token"
        initialProjects={SAMPLE_PROJECTS}
        initialStatus="completed"
        initialResult={conflictReport}
      />,
    );

    const reportPanel = screen.getByTestId("diagnosis-report-panel");
    expect(reportPanel).toHaveTextContent("进度汇总模块");
    expect(reportPanel).toHaveTextContent("中置信度");
    expect(reportPanel).toHaveTextContent("规则文档与实现线索");
    expect(reportPanel).toHaveTextContent("建议核对状态变更事件");

    const conflictAlert = within(reportPanel).getByRole("alert");
    expect(conflictAlert).toHaveTextContent("规则文档与实现线索存在冲突");

    // Zero external links, zero <pre>/<code> source blocks, zero file paths/line numbers
    expect(reportPanel.querySelectorAll("a").length).toBe(0);
    expect(reportPanel.querySelectorAll("pre").length).toBe(0);
    expect(reportPanel.querySelectorAll("code").length).toBe(0);
    expect(reportPanel.textContent).not.toMatch(/(?:\/[a-zA-Z0-9._-]+){2,}|\.\w+:\d+/);
  });
});

describe("AdminProjectsPanel", () => {
  it("has no input or button to add/edit code roots and restricts backend selector to deployer-approved backends", () => {
    render(
      <AdminProjectsPanel
        csrfToken="test-csrf-token"
        initialProjects={SAMPLE_ADMIN_PROJECTS}
        initialMembers={SAMPLE_MEMBERS}
      />,
    );

    // Explicitly shows deployer read-only lock notice
    expect(screen.getAllByText(/部署启动配置只读锁定/).length).toBeGreaterThanOrEqual(1);

    // No input or button to add/edit code directory roots
    expect(screen.queryByLabelText(/根目录|目录路径|代码路径/)).toBeNull();
    expect(screen.queryByPlaceholderText(/根目录|\/srv|目录路径/)).toBeNull();
    expect(
      screen.queryByRole("button", { name: /新增根目录|添加根目录|编辑根目录|修改目录/ }),
    ).toBeNull();

    // Backend select only contains deployer-approved backends ("opencode", "codex"), NOT "agy"
    const backendSelect = screen.getByLabelText("模型后端选择") as HTMLSelectElement;
    const optionValues = Array.from(backendSelect.options).map((o) => o.value);
    expect(optionValues).toEqual(["opencode", "codex"]);
    expect(optionValues).not.toContain("agy");
  });
});

describe("DiagnoseWorkbench state reset & admin panel invariants", () => {
  it("resets ephemeral diagnosis result when switching projects", () => {
    const twoProjects: UserProjectItem[] = [
      ...SAMPLE_PROJECTS,
      {
        id: "ledger-core",
        displayName: "总账核对核心",
        selectedBackendId: "agy",
        allowedBackendIds: ["agy"],
        allowSnippetTransmission: true,
        publicModules: ["总账模块"],
        enabled: true,
      },
    ];

    render(
      <DiagnoseWorkbench
        csrfToken="test-csrf-token"
        initialProjects={twoProjects}
        initialStatus="completed"
        initialResult={{
          status: "completed",
          outcome: "likely_cause",
          confidence: "high",
          moduleAlias: "进度汇总模块",
          summary: "进度汇总模块可能未触发重算，依据为规则文档，建议核对状态变更事件",
          evidenceSummary: "规则文档",
          nextStep: "建议核对状态变更事件",
        }}
      />,
    );

    expect(screen.getByTestId("diagnosis-report-panel")).toHaveTextContent("进度汇总模块");
    fireEvent.change(screen.getByLabelText("授权项目"), { target: { value: "ledger-core" } });
    expect(screen.getByTestId("diagnosis-report-panel")).not.toHaveTextContent("进度汇总模块");
    expect(screen.getByTestId("diagnosis-status-region")).toHaveTextContent("待提交");
  });

  it("renders AdminMembersPanel with empty initial password and AdminBackendsPanel / AdminAuditPanel invariants", () => {
    const sampleBackends: AdminBackendItem[] = [
      {
        id: "opencode",
        displayName: "OpenCode",
        defaultDestination: "https://approved.example.invalid/opencode",
        timeoutMs: 30000,
        available: true,
        version: "1.2.3",
        isolationVerified: true,
        checkedAt: "2026-12-29T10:00:00.000Z",
      },
      {
        id: "agy",
        displayName: "AGY",
        defaultDestination: "https://approved.example.invalid/agy",
        timeoutMs: 30000,
        available: false,
        version: null,
        isolationVerified: false,
        reason: "binary_not_found",
        checkedAt: "2026-12-29T10:00:00.000Z",
      },
      {
        id: "codex",
        displayName: "Codex",
        defaultDestination: "https://approved.example.invalid/codex",
        timeoutMs: 30000,
        available: true,
        version: "0.9.1",
        isolationVerified: true,
        checkedAt: "2026-12-29T10:00:00.000Z",
      },
    ];

    const sampleAudit: AuditEventItem[] = [
      {
        id: "ev-1",
        createdAt: "2026-12-29T10:05:00.000Z",
        actorUserId: "u-member-1",
        projectId: "billing-core",
        action: "diagnose",
        backendId: "opencode",
        outcome: "completed",
        reasonCode: null,
        candidateFileCount: 12,
        snippetCount: 4,
        snippetBytes: 2048,
        durationMs: 420,
      },
    ];

    render(
      <div>
        <AdminMembersPanel csrfToken="test-csrf-token" initialMembers={SAMPLE_MEMBERS} />
        <AdminBackendsPanel initialBackends={sampleBackends} />
        <AdminAuditPanel initialEvents={sampleAudit} />
      </div>,
    );

    const passwordInput = screen.getByLabelText("初始密码（至少 12 位）") as HTMLInputElement;
    expect(passwordInput.value).toBe("");

    expect(screen.getByText("binary_not_found")).toBeInTheDocument();
    expect(screen.getByText(/默认保留 30 天/)).toBeInTheDocument();
    expect(screen.getByText(/严禁存储原始提问文本/)).toBeInTheDocument();
  });

  it("handles 401 unauthenticated response in DiagnoseWorkbench with non-empty permission_denied label and re-login prompt", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ status: "unauthenticated", error: "unauthenticated" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    );

    render(<DiagnoseWorkbench csrfToken="test-csrf-token" initialProjects={SAMPLE_PROJECTS} />);

    fireEvent.change(screen.getByLabelText("问题现象与脱敏报错描述"), {
      target: { value: "任务完成后汇总进度未更新" },
    });
    fireEvent.click(screen.getByRole("button", { name: "开始定位" }));

    await waitFor(() => {
      expect(screen.getByTestId("diagnosis-status-region")).toHaveTextContent("权限不足");
    });
    expect(screen.getByTestId("diagnosis-report-panel")).toHaveTextContent(/会话已失效|重新登录/);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("renders complete audit actor UUIDs with wrapping and a placeholder for missing IDs", () => {
    const actorUserId = "12345678-1234-4123-8123-123456789abc";
    const actorEvent: AuditEventItem = {
      id: "ev-1",
      createdAt: "2026-12-29T10:05:00.000Z",
      actorUserId,
      projectId: "billing-core",
      action: "diagnose",
      backendId: "opencode",
      outcome: "completed",
      reasonCode: null,
      candidateFileCount: 12,
      snippetCount: 4,
      snippetBytes: 2048,
      durationMs: 420,
    };

    render(
      <AdminAuditPanel
        initialEvents={[actorEvent, { ...actorEvent, id: "ev-2", actorUserId: null }]}
      />,
    );

    const uuidCell = screen.getByRole("cell", { name: actorUserId });
    expect(uuidCell).not.toHaveClass("truncate");
    expect(uuidCell).toHaveClass("wrap-anywhere");
    expect(screen.getByRole("cell", { name: "—" })).toBeInTheDocument();
  });

  it("supports pagination controls (上一页/下一页) and resets to page 1 on filter submit in AdminAuditPanel", async () => {
    const makeEvents = (count: number, prefix: string): AuditEventItem[] =>
      Array.from({ length: count }, (_, idx) => ({
        id: `${prefix}-${idx + 1}`,
        createdAt: "2026-12-29T10:05:00.000Z",
        actorUserId: "u-member-1",
        projectId: "billing-core",
        action: "diagnose",
        backendId: "opencode",
        outcome: "completed",
        reasonCode: null,
        candidateFileCount: 10,
        snippetCount: 2,
        snippetBytes: 512,
        durationMs: 120,
      }));

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ events: makeEvents(20, "p1") }));
    render(<AdminAuditPanel />);

    await waitFor(() => {
      expect(screen.getByText("第 1 页")).toBeInTheDocument();
    });

    const prevBtn = screen.getByRole("button", { name: "上一页" });
    const nextBtn = screen.getByRole("button", { name: "下一页" });
    expect(prevBtn).toBeDisabled();
    expect(nextBtn).not.toBeDisabled();

    fetchSpy
      .mockReset()
      .mockResolvedValueOnce(Response.json({}, { status: 500 }))
      .mockResolvedValueOnce(Response.json({ events: makeEvents(5, "p2") }))
      .mockResolvedValueOnce(Response.json({ events: makeEvents(3, "filtered") }));
    fireEvent.change(screen.getByLabelText("项目 ID"), { target: { value: "failed" } });
    fireEvent.click(screen.getByRole("button", { name: "查询" }));
    await screen.findByRole("alert");
    fireEvent.click(nextBtn);
    await waitFor(() => {
      expect(screen.getByText("第 2 页")).toBeInTheDocument();
    });
    expect(String(fetchSpy.mock.calls[1]?.[0])).not.toContain("failed");
    expect(fetchSpy).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining("limit=20&offset=20"),
      expect.any(Object),
    );
    expect(screen.getByRole("button", { name: "上一页" })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: "下一页" })).toBeDisabled();

    fireEvent.change(screen.getByLabelText("项目 ID"), { target: { value: "billing-core" } });
    fireEvent.click(screen.getByRole("button", { name: "查询" }));
    await waitFor(() => {
      expect(screen.getByText("第 1 页")).toBeInTheDocument();
    });
    expect(fetchSpy).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining("offset=0"),
      expect.any(Object),
    );
  });
});

import { AppShell } from "@/components/AppShell";
const router = { replace: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router }));
it("keeps the session visible after a failed logout", async () => {
  vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ user: SAMPLE_MEMBERS[0], csrfToken: "csrf" }))
    .mockResolvedValueOnce(Response.json({}, { status: 500 }));
  render(
    <AppShell activeNav="diagnose" title="定位">
      会话内容
    </AppShell>,
  );
  const button = screen.getByLabelText("退出登录");
  expect.soft(button).toBeDisabled();
  await screen.findByText("会话内容");
  fireEvent.click(button);
  await screen.findByRole("alert");
  expect(router.replace).not.toHaveBeenCalled();
  expect(button).toBeEnabled();
});
it("sends only a single membership intent", async () => {
  const spy = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(Response.json({ project: SAMPLE_ADMIN_PROJECTS[0] }));
  render(
    <AdminProjectsPanel
      csrfToken="token"
      initialProjects={SAMPLE_ADMIN_PROJECTS}
      initialMembers={SAMPLE_MEMBERS}
    />,
  );
  fireEvent.click(screen.getByRole("checkbox"));
  expect(JSON.parse(String(spy.mock.calls[0]?.[1]?.body))).toEqual({
    membership: { userId: "u-member-1", grant: false },
  });
});
it("blocks last admin demotion", () => {
  render(<AdminMembersPanel csrfToken="token" initialMembers={SAMPLE_MEMBERS} />);
  expect(screen.getByText("改为成员")).toBeDisabled();
});
it("describes only project-level permission", () => {
  render(<DiagnoseWorkbench csrfToken="token" initialProjects={SAMPLE_PROJECTS} />);
  expect(screen.queryByText(/批准向指定后端/)).toBeNull();
});
it("does not label implementation-only uncertainty as a document conflict", () => {
  render(
    <DiagnoseWorkbench
      csrfToken="token"
      initialProjects={SAMPLE_PROJECTS}
      initialStatus="completed"
      initialResult={{
        status: "completed",
        hasConflict: true,
        evidenceKinds: ["source"],
        summary: "现有线索存在冲突",
      }}
    />,
  );
  expect(screen.getByRole("alert")).not.toHaveTextContent("规则与实现冲突");
});
