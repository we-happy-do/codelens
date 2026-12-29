"use client";

import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Lock,
  Send,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { DIAGNOSIS_STATUSES, type DiagnosisStatus } from "@/domain/types";
import { useWorkbenchSession } from "./AppShell";
import {
  apiFetchJson,
  BACKEND_DISPLAY_LABELS,
  CONFIDENCE_LABELS,
  DIAGNOSIS_STATUS_LABELS,
  type DiagnoseResponse,
  type UserProjectItem,
} from "./workbench-types";

export interface DiagnoseWorkbenchProps {
  csrfToken?: string;
  initialProjects?: UserProjectItem[];
  initialStatus?: DiagnosisStatus | "idle";
  initialResult?: DiagnoseResponse | null;
}

function isKnownDiagnosisStatus(value: unknown): value is DiagnosisStatus {
  return typeof value === "string" && (DIAGNOSIS_STATUSES as readonly string[]).includes(value);
}

function getStatusBadgeClasses(status: DiagnosisStatus): string {
  switch (status) {
    case "completed":
      return "bg-[var(--cl-success-bg)] text-[var(--cl-success)]";
    case "retrieving":
    case "analyzing":
      return "bg-[var(--cl-accent-soft)] text-[var(--cl-accent)]";
    case "insufficient_evidence":
    case "quota_exceeded":
      return "bg-[var(--cl-warning-bg)] text-[var(--cl-warning)]";
    case "permission_denied":
    case "backend_unavailable":
      return "bg-[var(--cl-danger-bg)] text-[var(--cl-danger)]";
  }
}

export function DiagnoseWorkbench({
  csrfToken: propCsrfToken,
  initialProjects,
  initialStatus = "idle",
  initialResult = null,
}: DiagnoseWorkbenchProps) {
  const session = useWorkbenchSession();
  const csrfToken = propCsrfToken ?? session.csrfToken;

  const [projects, setProjects] = useState<UserProjectItem[]>(initialProjects ?? []);
  const [projectsLoading, setProjectsLoading] = useState(!initialProjects);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string>(
    initialProjects?.[0]?.id ?? "",
  );
  const [question, setQuestion] = useState<string>("");
  const [status, setStatus] = useState<DiagnosisStatus | "idle">(initialStatus);
  const [result, setResult] = useState<DiagnoseResponse | null>(initialResult);
  const stepTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (initialProjects) {
      return;
    }
    let active = true;
    async function fetchProjects() {
      setProjectsLoading(true);
      setProjectsError(null);
      try {
        const res = await apiFetchJson<{ projects?: UserProjectItem[]; error?: string }>(
          "/api/projects",
        );
        if (!active) return;
        if (!res.ok) {
          setProjectsError(
            res.status === 403
              ? "当前账号无权查看项目列表。"
              : "受控检索服务暂不可用，无法加载项目列表。",
          );
          setProjects([]);
          return;
        }
        const list = res.data.projects ?? [];
        setProjects(list);
        setSelectedProjectId((prev) =>
          list.some((p) => p.id === prev) ? prev : (list[0]?.id ?? ""),
        );
      } catch {
        if (!active) return;
        setProjectsError("网络异常，无法加载授权项目列表。");
      } finally {
        if (active) setProjectsLoading(false);
      }
    }
    void fetchProjects();
    return () => {
      active = false;
    };
  }, [initialProjects]);

  useEffect(() => {
    return () => {
      if (stepTimerRef.current) {
        clearTimeout(stepTimerRef.current);
      }
    };
  }, []);

  const selectedProject = projects.find((p) => p.id === selectedProjectId) ?? null;
  const isBusy = status === "retrieving" || status === "analyzing";

  function handleProjectChange(nextProjectId: string) {
    if (stepTimerRef.current) {
      clearTimeout(stepTimerRef.current);
      stepTimerRef.current = null;
    }
    setSelectedProjectId(nextProjectId);
    // Reset ephemeral diagnosis state immediately when switching projects
    setStatus("idle");
    setResult(null);
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const trimmed = question.trim();
    if (!selectedProjectId || !trimmed || isBusy) {
      return;
    }

    setResult(null);
    setStatus("retrieving");

    stepTimerRef.current = setTimeout(() => {
      setStatus((prev) => (prev === "retrieving" ? "analyzing" : prev));
    }, 250);

    try {
      const res = await apiFetchJson<DiagnoseResponse>("/api/diagnose", {
        method: "POST",
        csrfToken,
        body: {
          projectId: selectedProjectId,
          question: trimmed,
        },
      });

      if (stepTimerRef.current) {
        clearTimeout(stepTimerRef.current);
        stepTimerRef.current = null;
      }

      if (res.status === 401) {
        setStatus("permission_denied");
        setResult({
          status: "permission_denied",
          reasonCode: "unauthenticated",
          summary: "登录会话已失效，请重新登录后再执行问题定位。",
          nextStep: "请刷新页面或前往登录页重新登录",
        });
        return;
      }

      const nextStatus: DiagnosisStatus = isKnownDiagnosisStatus(res.data.status)
        ? res.data.status
        : res.status === 403
          ? "permission_denied"
          : res.status === 429
            ? "quota_exceeded"
            : res.status >= 500
              ? "backend_unavailable"
              : "insufficient_evidence";

      setStatus(nextStatus);
      setResult({
        ...res.data,
        status: nextStatus,
        summary:
          res.data.summary ??
          (nextStatus === "permission_denied"
            ? "您当前无权执行该项目的定位请求，请核实授权状态。"
            : nextStatus === "quota_exceeded"
              ? "当前请求已达到配额上限，请稍后再试。"
              : "定位服务暂不可用，请稍后重试。"),
      });
    } catch {
      if (stepTimerRef.current) {
        clearTimeout(stepTimerRef.current);
        stepTimerRef.current = null;
      }
      setStatus("backend_unavailable");
      setResult({
        status: "backend_unavailable",
        summary: "无法连接问题定位服务，请稍后重试。",
      });
    }
  }

  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(360px,42%)_1fr]">
      {/* Left column: Authorized project + symptom input */}
      <section
        aria-label="问题输入面板"
        className="flex flex-col rounded-lg border border-[var(--cl-border)] bg-[var(--cl-surface)] p-5"
      >
        <div className="flex items-center justify-between border-b border-[var(--cl-border)] pb-3">
          <h2 className="text-[15px] font-semibold text-[var(--cl-ink)]">提交问题现象</h2>
          <span className="inline-flex items-center gap-1 rounded bg-[var(--cl-surface-subtle)] px-2 py-0.5 text-xs text-[var(--cl-muted)]">
            <Lock className="h-3.5 w-3.5" aria-hidden="true" />
            零源码展示
          </span>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="mt-4 flex flex-1 flex-col gap-4">
          <div>
            <label
              htmlFor="project-select"
              className="mb-1.5 block text-sm font-medium text-[var(--cl-ink)]"
            >
              授权项目
            </label>
            {projectsLoading ? (
              <div className="rounded-md border border-[var(--cl-border)] bg-[var(--cl-surface-subtle)] px-3 py-2 text-sm text-[var(--cl-muted)]">
                正在加载授权项目…
              </div>
            ) : projectsError ? (
              <div
                role="alert"
                className="rounded-md border border-[var(--cl-danger)] bg-[var(--cl-danger-bg)] px-3 py-2 text-sm text-[var(--cl-danger)]"
              >
                {projectsError}
              </div>
            ) : projects.length === 0 ? (
              <div className="rounded-md border border-[var(--cl-border)] bg-[var(--cl-surface-subtle)] px-3 py-2 text-sm text-[var(--cl-muted)]">
                暂无已授权项目，请联系管理员在「项目授权」中分配访问权限。
              </div>
            ) : (
              <select
                id="project-select"
                value={selectedProjectId}
                onChange={(e) => handleProjectChange(e.target.value)}
                disabled={isBusy}
                className="w-full rounded-md border border-[var(--cl-border-strong)] bg-[var(--cl-surface)] px-3 py-2 text-sm text-[var(--cl-ink)] disabled:bg-[var(--cl-surface-subtle)]"
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.displayName}（{p.id}）
                  </option>
                ))}
              </select>
            )}
          </div>

          {selectedProject ? (
            <div className="flex flex-wrap items-center gap-2 rounded-md border border-[var(--cl-border)] bg-[var(--cl-surface-subtle)] px-3 py-2 text-xs text-[var(--cl-muted)]">
              <span>
                当前后端：
                <strong className="font-semibold text-[var(--cl-ink)]">
                  {BACKEND_DISPLAY_LABELS[selectedProject.selectedBackendId]}
                </strong>
              </span>
              <span aria-hidden="true">·</span>
              <span>
                {selectedProject.allowSnippetTransmission
                  ? "项目已开启外发，仍需核验后端和目的地授权"
                  : "部署策略默认拒绝外发脱敏摘要"}
              </span>
            </div>
          ) : null}

          <div className="flex flex-1 flex-col">
            <label
              htmlFor="symptom-input"
              className="mb-1.5 block text-sm font-medium text-[var(--cl-ink)]"
            >
              问题现象与脱敏报错描述
            </label>
            <textarea
              id="symptom-input"
              rows={7}
              maxLength={2000}
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              disabled={isBusy || projects.length === 0}
              placeholder="请用中文描述触发场景、预期结果、实际现象及已脱敏的报错摘要（请勿粘贴密钥、Token 或敏感个人数据）…"
              className="w-full flex-1 resize-y rounded-md border border-[var(--cl-border-strong)] bg-[var(--cl-surface)] px-3 py-2.5 text-sm leading-6 text-[var(--cl-ink)] placeholder:text-[var(--cl-muted)] disabled:bg-[var(--cl-surface-subtle)]"
            />
            <div className="mt-1 flex items-center justify-between text-xs text-[var(--cl-muted)]">
              <span>仅支持业务现象定位，请勿要求输出源码或文件路径</span>
              <span className="tabular-nums">{question.length} / 2000</span>
            </div>
          </div>

          <div className="rounded-md border border-[var(--cl-border)] bg-[var(--cl-accent-soft)] px-3 py-2.5 text-xs leading-5 text-[var(--cl-ink)]">
            <div className="flex items-start gap-2">
              <ShieldCheck
                className="mt-0.5 h-4 w-4 shrink-0 text-[var(--cl-accent)]"
                aria-hidden="true"
              />
              <p className="m-0">
                隐私与防泄露保护：系统不持久化原始提问、源码片段或模型原始输出；定位结果仅返回模块别名与中文结构化建议，不展示代码、文件路径或外部链接。
              </p>
            </div>
          </div>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => {
                setQuestion("");
                setStatus("idle");
                setResult(null);
              }}
              disabled={isBusy}
              className="rounded-md border border-[var(--cl-border-strong)] bg-[var(--cl-surface)] px-3.5 py-2 text-sm font-medium text-[var(--cl-ink)] hover:bg-[var(--cl-surface-subtle)] disabled:opacity-50"
            >
              清空
            </button>
            <button
              type="submit"
              disabled={isBusy || !selectedProjectId || question.trim().length === 0}
              className="inline-flex items-center gap-1.5 rounded-md bg-[var(--cl-accent)] px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-[var(--cl-accent-hover)] disabled:opacity-50"
            >
              {isBusy ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <Send className="h-4 w-4" aria-hidden="true" />
              )}
              <span>{isBusy ? "定位中…" : "开始定位"}</span>
            </button>
          </div>
        </form>
      </section>

      {/* Right column: Status indicator + structured diagnosis report */}
      <section
        aria-label="定位结果面板"
        className="flex min-w-0 flex-col rounded-lg border border-[var(--cl-border)] bg-[var(--cl-surface)] p-5"
      >
        <div
          data-testid="diagnosis-status-region"
          role="status"
          aria-live="polite"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--cl-border)] pb-3"
        >
          <h2 className="text-[15px] font-semibold text-[var(--cl-ink)]">结构化定位结果</h2>
          {status !== "idle" ? (
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold ${getStatusBadgeClasses(status)}`}
            >
              {status === "retrieving" || status === "analyzing" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : status === "completed" ? (
                <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>{DIAGNOSIS_STATUS_LABELS[status]}</span>
            </span>
          ) : (
            <span className="rounded-full bg-[var(--cl-surface-subtle)] px-2.5 py-1 text-xs font-medium text-[var(--cl-muted)]">
              待提交
            </span>
          )}
        </div>

        <div data-testid="diagnosis-report-panel" className="mt-4 flex flex-1 flex-col gap-4">
          {status === "idle" ? (
            <div className="flex flex-1 flex-col items-center justify-center rounded-md border border-dashed border-[var(--cl-border)] bg-[var(--cl-bg)] p-8 text-center">
              <p className="text-sm font-medium text-[var(--cl-ink)]">
                选择授权项目并描述问题现象后，点击「开始定位」
              </p>
              <p className="mt-1.5 max-w-md text-xs leading-5 text-[var(--cl-muted)]">
                系统将在受控检索进程中匹配规则文档与实现线索，并通过隔离推理后端生成无源码泄露的中文定位结论。切换项目或退出登录会自动清空本次临时结果。
              </p>
            </div>
          ) : status === "retrieving" || status === "analyzing" ? (
            <div className="flex flex-col gap-3 rounded-md border border-[var(--cl-border)] bg-[var(--cl-surface-subtle)] p-5">
              <div className="flex items-center gap-2 text-sm font-semibold text-[var(--cl-accent)]">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                <span>
                  {status === "retrieving"
                    ? "检索中：正在受控只读目录内匹配规则文档与相关线索…"
                    : "分析中：正在隔离推理环境中汇总结构化定位结论…"}
                </span>
              </div>
              <div className="flex items-center gap-3 text-xs text-[var(--cl-muted)]">
                <span
                  className={status === "retrieving" ? "font-semibold text-[var(--cl-accent)]" : ""}
                >
                  1. 检索中
                </span>
                <span aria-hidden="true">→</span>
                <span
                  className={status === "analyzing" ? "font-semibold text-[var(--cl-accent)]" : ""}
                >
                  2. 分析中
                </span>
                <span aria-hidden="true">→</span>
                <span>3. 输出结论</span>
              </div>
            </div>
          ) : status === "completed" && result ? (
            <div className="flex flex-col gap-4">
              {/* Structured metadata grid */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="rounded-md border border-[var(--cl-border)] bg-[var(--cl-surface-subtle)] p-3">
                  <div className="text-xs text-[var(--cl-muted)]">疑似模块</div>
                  <div className="mt-1 text-sm font-semibold text-[var(--cl-ink)]">
                    {result.moduleAlias ?? "未定位到具体模块"}
                  </div>
                </div>
                <div className="rounded-md border border-[var(--cl-border)] bg-[var(--cl-surface-subtle)] p-3">
                  <div className="text-xs text-[var(--cl-muted)]">置信度</div>
                  <div className="mt-1 text-sm font-semibold text-[var(--cl-ink)]">
                    {result.confidence ? CONFIDENCE_LABELS[result.confidence] : "低置信度"}
                  </div>
                </div>
                <div className="rounded-md border border-[var(--cl-border)] bg-[var(--cl-surface-subtle)] p-3">
                  <div className="text-xs text-[var(--cl-muted)]">依据类型</div>
                  <div className="mt-1 text-sm font-semibold text-[var(--cl-ink)]">
                    {result.evidenceSummary ?? "规则文档与实现线索"}
                  </div>
                </div>
              </div>

              {/* Conflict uncertainty alert when hasConflict is true */}
              {result.hasConflict ? (
                <div
                  role="alert"
                  className="flex items-start gap-2.5 rounded-md border border-[var(--cl-warning)] bg-[var(--cl-warning-bg)] p-3.5 text-sm text-[var(--cl-warning)]"
                >
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <div>
                    <div className="font-semibold">
                      {result.evidenceKinds?.includes("wiki") &&
                      result.evidenceKinds.includes("source")
                        ? "存在规则与实现冲突"
                        : "现有线索存在冲突"}
                    </div>
                    <p className="mt-0.5 m-0 text-xs leading-5">
                      {result.uncertaintyNotice ??
                        "现有线索存在冲突，当前结论存在不确定性，建议优先人工复核"}
                    </p>
                  </div>
                </div>
              ) : null}

              {/* Server-rendered Chinese summary */}
              <div className="rounded-md border border-[var(--cl-border)] bg-[var(--cl-surface)] p-4">
                <div className="text-xs font-semibold text-[var(--cl-muted)]">定位结论</div>
                <p className="mt-1.5 m-0 text-sm leading-6 text-[var(--cl-ink)]">
                  {result.summary}
                </p>
              </div>

              {result.nextStep ? (
                <div className="rounded-md border border-[var(--cl-border)] bg-[var(--cl-surface-subtle)] p-4">
                  <div className="text-xs font-semibold text-[var(--cl-muted)]">建议排查方向</div>
                  <p className="mt-1.5 m-0 text-sm leading-6 text-[var(--cl-ink)]">
                    {result.nextStep}
                  </p>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="rounded-md border border-[var(--cl-border)] bg-[var(--cl-surface-subtle)] p-5">
              <div className="text-sm font-semibold text-[var(--cl-ink)]">
                {DIAGNOSIS_STATUS_LABELS[status]}
              </div>
              <p className="mt-1.5 m-0 text-sm leading-6 text-[var(--cl-muted)]">
                {result?.summary ?? "本次定位未返回有效结论，请稍后重试或联系管理员。"}
              </p>
              {result?.nextStep ? (
                <p className="mt-2 m-0 text-xs leading-5 text-[var(--cl-ink)]">
                  建议：{result.nextStep}
                </p>
              ) : null}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
