"use client";

import { CheckCircle2, Lock, RefreshCw, ShieldAlert } from "lucide-react";
import { useEffect, useState } from "react";
import type { BackendId } from "@/domain/types";
import { useWorkbenchSession } from "./AppShell";
import {
  apiFetchJson,
  BACKEND_DISPLAY_LABELS,
  type AdminProjectItem,
  type AuthUser,
} from "./workbench-types";

export interface AdminProjectsPanelProps {
  csrfToken?: string;
  initialProjects?: AdminProjectItem[];
  initialMembers?: AuthUser[];
}

export function AdminProjectsPanel({
  csrfToken: propCsrfToken,
  initialProjects,
  initialMembers,
}: AdminProjectsPanelProps) {
  const session = useWorkbenchSession();
  const csrfToken = propCsrfToken ?? session.csrfToken;

  const [projects, setProjects] = useState<AdminProjectItem[]>(initialProjects ?? []);
  const [members, setMembers] = useState<AuthUser[]>(initialMembers ?? []);
  const [loading, setLoading] = useState(!initialProjects || !initialMembers);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);

  async function loadData() {
    setLoading(true);
    setError(null);
    try {
      const [projRes, memRes] = await Promise.all([
        apiFetchJson<{ projects?: AdminProjectItem[]; error?: string }>("/api/admin/projects"),
        apiFetchJson<{ members?: AuthUser[]; error?: string }>("/api/admin/members"),
      ]);
      if (!projRes.ok || !memRes.ok) {
        setError("加载项目或成员列表失败，请确认管理员权限与检索服务状态。");
        return;
      }
      setProjects(projRes.data.projects ?? []);
      setMembers(memRes.data.members ?? []);
    } catch {
      setError("网络异常，无法加载项目授权信息。");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (initialProjects && initialMembers) {
      return;
    }
    let active = true;
    async function fetchInitial() {
      try {
        const [projRes, memRes] = await Promise.all([
          apiFetchJson<{ projects?: AdminProjectItem[]; error?: string }>("/api/admin/projects"),
          apiFetchJson<{ members?: AuthUser[]; error?: string }>("/api/admin/members"),
        ]);
        if (!active) return;
        if (!projRes.ok || !memRes.ok) {
          setError("加载项目或成员列表失败，请确认管理员权限与检索服务状态。");
          return;
        }
        setProjects(projRes.data.projects ?? []);
        setMembers(memRes.data.members ?? []);
      } catch {
        if (!active) return;
        setError("网络异常，无法加载项目授权信息。");
      } finally {
        if (active) setLoading(false);
      }
    }
    void fetchInitial();
    return () => {
      active = false;
    };
  }, [initialProjects, initialMembers]);

  async function patchProject(
    projectId: string,
    payload: {
      selectedBackendId?: BackendId;
      enabled?: boolean;
      membership?: { userId: string; grant: boolean };
    },
  ) {
    setSavingId(projectId);
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetchJson<{ project?: AdminProjectItem; message?: string }>(
        `/api/admin/projects/${encodeURIComponent(projectId)}`,
        {
          method: "PATCH",
          csrfToken,
          body: payload,
        },
      );
      if (!res.ok || !res.data.project) {
        setError(res.data.message ?? "更新项目配置失败。");
        return;
      }
      const updated = res.data.project;
      setProjects((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
      setNotice(`已保存项目「${updated.displayName}」的授权与后端设置。`);
    } catch {
      setError("网络异常，保存项目设置失败。");
    } finally {
      setSavingId(null);
    }
  }

  function handleToggleMember(project: AdminProjectItem, userId: string, checked: boolean) {
    void patchProject(project.id, { membership: { userId, grant: checked } });
  }

  const assignableMembers = members.filter((m) => m.role === "member");

  return (
    <div className="flex flex-col gap-4">
      {/* Deployer read-only lock banner */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--cl-border)] bg-[var(--cl-surface)] px-4 py-3">
        <div className="flex items-start gap-2.5 text-sm">
          <Lock className="mt-0.5 h-4 w-4 shrink-0 text-[var(--cl-accent)]" aria-hidden="true" />
          <div>
            <div className="font-semibold text-[var(--cl-ink)]">
              代码根目录由部署启动配置只读锁定
            </div>
            <p className="mt-0.5 m-0 text-xs text-[var(--cl-muted)]">
              受控目录白名单仅在服务启动时从外部只读策略文件加载，管理界面不提供新增或编辑根目录入口；修改目录需由部署方更新策略并重启服务。
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => void loadData()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-md border border-[var(--cl-border-strong)] bg-[var(--cl-surface)] px-3 py-1.5 text-xs font-medium text-[var(--cl-ink)] hover:bg-[var(--cl-surface-subtle)] disabled:opacity-50"
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          <span>刷新列表</span>
        </button>
      </div>

      {error ? (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-md border border-[var(--cl-danger)] bg-[var(--cl-danger-bg)] px-4 py-2.5 text-sm text-[var(--cl-danger)]"
        >
          <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </div>
      ) : null}

      {notice ? (
        <div
          role="status"
          className="flex items-center gap-2 rounded-md border border-[var(--cl-success)] bg-[var(--cl-success-bg)] px-4 py-2.5 text-sm text-[var(--cl-success)]"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{notice}</span>
        </div>
      ) : null}

      {loading ? (
        <div
          role="status"
          className="rounded-lg border border-[var(--cl-border)] bg-[var(--cl-surface)] p-6 text-sm text-[var(--cl-muted)]"
        >
          正在加载项目授权配置…
        </div>
      ) : projects.length === 0 ? (
        <div className="rounded-lg border border-[var(--cl-border)] bg-[var(--cl-surface)] p-6 text-sm text-[var(--cl-muted)]">
          当前部署策略下未发现可管理项目。
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4">
          {projects.map((project) => {
            const isSaving = savingId === project.id;
            const approvedList = project.allowedDestinations.filter(
              (d) => d.allowSnippetTransmission,
            );

            return (
              <section
                key={project.id}
                aria-label={`项目 ${project.displayName}`}
                className="rounded-lg border border-[var(--cl-border)] bg-[var(--cl-surface)] p-5"
              >
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--cl-border)] pb-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-[15px] font-semibold text-[var(--cl-ink)]">
                        {project.displayName}
                      </h2>
                      <span className="rounded bg-[var(--cl-surface-subtle)] px-2 py-0.5 text-xs text-[var(--cl-muted)]">
                        {project.id}
                      </span>
                      <span className="inline-flex items-center gap-1 rounded bg-[var(--cl-accent-soft)] px-2 py-0.5 text-xs font-medium text-[var(--cl-accent)]">
                        <Lock className="h-3 w-3" aria-hidden="true" />
                        根目录由部署启动配置只读锁定
                      </span>
                    </div>

                    <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                      <span
                        className={`rounded px-2 py-0.5 font-medium ${
                          project.allowSnippetTransmission
                            ? "bg-[var(--cl-success-bg)] text-[var(--cl-success)]"
                            : "bg-[var(--cl-warning-bg)] text-[var(--cl-warning)]"
                        }`}
                      >
                        {project.allowSnippetTransmission
                          ? "外发披露：已批准向以下受控目的地传输脱敏摘要"
                          : "外发披露：默认拒绝向外部后端传输摘要"}
                      </span>
                      {approvedList.length > 0 ? (
                        <span className="text-[var(--cl-muted)]">
                          批准目的地：
                          {approvedList
                            .map((d) => `${BACKEND_DISPLAY_LABELS[d.backendId]}(${d.destination})`)
                            .join("、")}
                        </span>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={isSaving}
                      onClick={() => void patchProject(project.id, { enabled: !project.enabled })}
                      className={`rounded-md border px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50 ${
                        project.enabled
                          ? "border-[var(--cl-success)] bg-[var(--cl-success-bg)] text-[var(--cl-success)]"
                          : "border-[var(--cl-danger)] bg-[var(--cl-danger-bg)] text-[var(--cl-danger)]"
                      }`}
                    >
                      {project.enabled ? "项目已启用（点击停用）" : "项目已停用（点击启用）"}
                    </button>
                  </div>
                </div>

                <div className="mt-4 grid grid-cols-1 gap-5 lg:grid-cols-[280px_1fr]">
                  {/* Deployer-approved backend selector */}
                  <div>
                    <label
                      htmlFor={`backend-${project.id}`}
                      className="mb-1.5 block text-xs font-semibold text-[var(--cl-ink)]"
                    >
                      模型后端选择
                    </label>
                    <select
                      id={`backend-${project.id}`}
                      aria-label="模型后端选择"
                      value={project.selectedBackendId}
                      disabled={isSaving}
                      onChange={(e) =>
                        void patchProject(project.id, {
                          selectedBackendId: e.target.value as BackendId,
                        })
                      }
                      className="w-full rounded-md border border-[var(--cl-border-strong)] bg-[var(--cl-surface)] px-3 py-2 text-sm text-[var(--cl-ink)] disabled:bg-[var(--cl-surface-subtle)]"
                    >
                      {!project.allowedBackendIds.includes(project.selectedBackendId) && (
                        <option value={project.selectedBackendId} disabled>
                          原后端已失效，请重新选择
                        </option>
                      )}
                      {project.allowedBackendIds.map((backendId) => (
                        <option key={backendId} value={backendId}>
                          {BACKEND_DISPLAY_LABELS[backendId]}（{backendId}）
                        </option>
                      ))}
                    </select>
                    <p className="mt-1.5 m-0 text-xs text-[var(--cl-muted)]">
                      仅允许选择部署策略白名单内的推理后端，不可自动回退。
                    </p>
                  </div>

                  {/* Member access checkboxes */}
                  <div>
                    <div className="mb-1.5 text-xs font-semibold text-[var(--cl-ink)]">
                      成员访问授权（勾选即刻生效，取消勾选立即撤销）
                    </div>
                    {assignableMembers.length === 0 ? (
                      <div className="rounded-md border border-[var(--cl-border)] bg-[var(--cl-surface-subtle)] px-3 py-2 text-xs text-[var(--cl-muted)]">
                        暂无普通成员账号，请先在「成员管理」中创建成员。
                      </div>
                    ) : (
                      <div className="flex flex-wrap gap-2.5">
                        {assignableMembers.map((member) => {
                          const checked = project.memberUserIds.includes(member.id);
                          const inputId = `member-${project.id}-${member.id}`;
                          return (
                            <label
                              key={member.id}
                              htmlFor={inputId}
                              className={`inline-flex cursor-pointer items-center gap-2 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${
                                checked
                                  ? "border-[var(--cl-accent)] bg-[var(--cl-accent-soft)] text-[var(--cl-accent)]"
                                  : "border-[var(--cl-border)] bg-[var(--cl-surface-subtle)] text-[var(--cl-ink)]"
                              }`}
                            >
                              <input
                                id={inputId}
                                type="checkbox"
                                checked={checked}
                                disabled={isSaving}
                                onChange={(e) =>
                                  handleToggleMember(project, member.id, e.target.checked)
                                }
                                className="h-3.5 w-3.5 accent-[var(--cl-accent)]"
                              />
                              <span>{member.username}</span>
                              {member.status === "disabled" ? (
                                <span className="text-[11px] text-[var(--cl-danger)]">
                                  （已停用）
                                </span>
                              ) : null}
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
