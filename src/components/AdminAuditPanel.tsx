"use client";

import { RefreshCw, ShieldAlert, ShieldCheck } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { apiFetchJson, OUTCOME_LABELS, type AuditEventItem } from "./workbench-types";

const PAGE_SIZE = 20;

interface AuditFilters {
  projectId?: string;
  action?: string;
  outcome?: string;
}

export interface AdminAuditPanelProps {
  initialEvents?: AuditEventItem[];
}

export function AdminAuditPanel({ initialEvents }: AdminAuditPanelProps) {
  const [events, setEvents] = useState<AuditEventItem[]>(initialEvents ?? []);
  const [loading, setLoading] = useState(!initialEvents);
  const [error, setError] = useState<string | null>(null);

  const [projectIdFilter, setProjectIdFilter] = useState("");
  const [actionFilter, setActionFilter] = useState("");
  const [outcomeFilter, setOutcomeFilter] = useState("");
  const [appliedFilters, setAppliedFilters] = useState<AuditFilters>({});
  const [page, setPage] = useState(1);

  async function loadEvents(filters: AuditFilters, targetPage: number) {
    setLoading(true);
    setError(null);
    const params = new URLSearchParams();
    params.set("limit", String(PAGE_SIZE));
    params.set("offset", String((targetPage - 1) * PAGE_SIZE));
    if (filters.projectId) params.set("projectId", filters.projectId);
    if (filters.action) params.set("action", filters.action);
    if (filters.outcome) params.set("outcome", filters.outcome);

    try {
      const res = await apiFetchJson<{ events?: AuditEventItem[]; error?: string }>(
        `/api/admin/audit?${params.toString()}`,
      );
      if (!res.ok) {
        setError("无法加载审计日志，请确认管理员权限。");
        return;
      }
      setEvents(res.data.events ?? []);
      setPage(targetPage);
    } catch {
      setError("网络异常，无法加载审计日志。");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (initialEvents) return;
    let active = true;
    async function fetchInitial() {
      try {
        const res = await apiFetchJson<{ events?: AuditEventItem[]; error?: string }>(
          `/api/admin/audit?limit=${PAGE_SIZE}&offset=0`,
        );
        if (!active) return;
        if (!res.ok) {
          setError("无法加载审计日志，请确认管理员权限。");
          return;
        }
        setEvents(res.data.events ?? []);
        setPage(1);
      } catch {
        if (!active) return;
        setError("网络异常，无法加载审计日志。");
      } finally {
        if (active) setLoading(false);
      }
    }
    void fetchInitial();
    return () => {
      active = false;
    };
  }, [initialEvents]);

  function handleFilterSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const nextFilters: AuditFilters = {
      projectId: projectIdFilter.trim() || undefined,
      action: actionFilter.trim() || undefined,
      outcome: outcomeFilter.trim() || undefined,
    };
    setAppliedFilters(nextFilters);
    void loadEvents(nextFilters, 1);
  }

  function handleReset() {
    setProjectIdFilter("");
    setActionFilter("");
    setOutcomeFilter("");
    setAppliedFilters({});
    void loadEvents({}, 1);
  }

  const hasPrevPage = page > 1;
  const hasNextPage = events.length >= PAGE_SIZE;

  return (
    <div className="flex flex-col gap-4">
      {/* Retention & zero-raw-text notice */}
      <div className="flex items-start gap-2.5 rounded-lg border border-[var(--cl-border)] bg-[var(--cl-accent-soft)] px-4 py-3 text-xs text-[var(--cl-ink)]">
        <ShieldCheck
          className="mt-0.5 h-4 w-4 shrink-0 text-[var(--cl-accent)]"
          aria-hidden="true"
        />
        <div>
          <span className="font-semibold">脱敏审计与保留策略：</span>
          <span>
            审计日志默认保留 30 天，仅记录脱敏元数据（时间、用户
            ID、项目、后端、状态/拦截原因码、候选文件数与摘要字节数），严禁存储原始提问文本、源码内容或模型原始输出。
          </span>
        </div>
      </div>

      {/* Filters */}
      <form
        onSubmit={handleFilterSubmit}
        className="flex flex-wrap items-end gap-3 rounded-lg border border-[var(--cl-border)] bg-[var(--cl-surface)] p-4"
      >
        <div className="min-w-[160px] flex-1">
          <label
            htmlFor="audit-project-filter"
            className="mb-1 block text-xs font-medium text-[var(--cl-ink)]"
          >
            项目 ID
          </label>
          <input
            id="audit-project-filter"
            type="text"
            value={projectIdFilter}
            onChange={(e) => setProjectIdFilter(e.target.value)}
            placeholder="例如 billing-core"
            className="w-full rounded-md border border-[var(--cl-border-strong)] bg-[var(--cl-surface)] px-3 py-1.5 text-sm text-[var(--cl-ink)]"
          />
        </div>

        <div className="min-w-[160px]">
          <label
            htmlFor="audit-action-filter"
            className="mb-1 block text-xs font-medium text-[var(--cl-ink)]"
          >
            操作类型
          </label>
          <select
            id="audit-action-filter"
            value={actionFilter}
            onChange={(e) => setActionFilter(e.target.value)}
            className="w-full rounded-md border border-[var(--cl-border-strong)] bg-[var(--cl-surface)] px-3 py-1.5 text-sm text-[var(--cl-ink)]"
          >
            <option value="">全部操作</option>
            <option value="diagnose">问题定位 (diagnose)</option>
            <option value="auth.login">登录 (auth.login)</option>
            <option value="auth.logout">退出 (auth.logout)</option>
            <option value="admin.member.create">创建成员</option>
            <option value="admin.member.update">更新成员</option>
            <option value="admin.project.update">更新项目授权</option>
          </select>
        </div>

        <div className="min-w-[160px]">
          <label
            htmlFor="audit-outcome-filter"
            className="mb-1 block text-xs font-medium text-[var(--cl-ink)]"
          >
            结果状态
          </label>
          <select
            id="audit-outcome-filter"
            value={outcomeFilter}
            onChange={(e) => setOutcomeFilter(e.target.value)}
            className="w-full rounded-md border border-[var(--cl-border-strong)] bg-[var(--cl-surface)] px-3 py-1.5 text-sm text-[var(--cl-ink)]"
          >
            <option value="">全部结果</option>
            <option value="completed">成功 (completed)</option>
            <option value="ok">成功 (ok)</option>
            <option value="insufficient_evidence">证据不足</option>
            <option value="permission_denied">权限不足</option>
            <option value="quota_exceeded">额度耗尽</option>
            <option value="backend_unavailable">后端不可用</option>
            <option value="denied">已拒绝 (denied)</option>
          </select>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="submit"
            disabled={loading}
            className="inline-flex h-[34px] items-center gap-1.5 rounded-md bg-[var(--cl-accent)] px-3.5 text-xs font-medium text-white hover:bg-[var(--cl-accent-hover)] disabled:opacity-50"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>查询</span>
          </button>
          <button
            type="button"
            onClick={handleReset}
            disabled={loading}
            className="h-[34px] rounded-md border border-[var(--cl-border-strong)] bg-[var(--cl-surface)] px-3 text-xs font-medium text-[var(--cl-ink)] hover:bg-[var(--cl-surface-subtle)] disabled:opacity-50"
          >
            重置
          </button>
        </div>
      </form>

      {error ? (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-md border border-[var(--cl-danger)] bg-[var(--cl-danger-bg)] px-4 py-2.5 text-sm text-[var(--cl-danger)]"
        >
          <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </div>
      ) : null}

      {/* Sanitized audit table */}
      <section
        aria-label="审计事件表"
        className="overflow-hidden rounded-lg border border-[var(--cl-border)] bg-[var(--cl-surface)]"
      >
        {loading ? (
          <div role="status" className="p-6 text-sm text-[var(--cl-muted)]">
            正在加载脱敏审计记录…
          </div>
        ) : events.length === 0 ? (
          <div className="p-6 text-sm text-[var(--cl-muted)]">暂无匹配的审计记录。</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-[var(--cl-border)] bg-[var(--cl-surface-subtle)] font-semibold text-[var(--cl-muted)]">
                  <th className="px-3 py-2.5">时间</th>
                  <th className="px-3 py-2.5">操作</th>
                  <th className="px-3 py-2.5">用户 ID</th>
                  <th className="px-3 py-2.5">项目</th>
                  <th className="px-3 py-2.5">后端</th>
                  <th className="px-3 py-2.5">结果 / 原因码</th>
                  <th className="px-3 py-2.5 text-right">候选 / 片段 / 字节</th>
                  <th className="px-3 py-2.5 text-right">耗时</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--cl-border)]">
                {events.map((ev) => (
                  <tr key={ev.id} className="hover:bg-[var(--cl-bg)]">
                    <td className="tabular-nums whitespace-nowrap px-3 py-2 text-[var(--cl-muted)]">
                      {new Date(ev.createdAt).toLocaleString("zh-CN")}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 font-medium text-[var(--cl-ink)]">
                      {ev.action}
                    </td>
                    <td className="max-w-[120px] truncate px-3 py-2 text-[var(--cl-muted)]">
                      {ev.actorUserId ?? "—"}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-[var(--cl-ink)]">
                      {ev.projectId ?? "—"}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-[var(--cl-muted)]">
                      {ev.backendId ?? "—"}
                    </td>
                    <td className="px-3 py-2">
                      <span className="font-medium text-[var(--cl-ink)]">
                        {OUTCOME_LABELS[ev.outcome] ?? ev.outcome}
                      </span>
                      {ev.reasonCode ? (
                        <span className="ml-1.5 rounded bg-[var(--cl-surface-subtle)] px-1.5 py-0.5 text-[11px] text-[var(--cl-muted)]">
                          {ev.reasonCode}
                        </span>
                      ) : null}
                    </td>
                    <td className="tabular-nums whitespace-nowrap px-3 py-2 text-right text-[var(--cl-muted)]">
                      {ev.candidateFileCount ?? "—"} / {ev.snippetCount ?? "—"} /{" "}
                      {ev.snippetBytes ?? "—"} B
                    </td>
                    <td className="tabular-nums whitespace-nowrap px-3 py-2 text-right text-[var(--cl-muted)]">
                      {ev.durationMs !== null ? `${ev.durationMs} ms` : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination bar */}
        <div className="flex items-center justify-between border-t border-[var(--cl-border)] bg-[var(--cl-surface-subtle)] px-4 py-2.5 text-xs text-[var(--cl-muted)]">
          <div className="flex items-center gap-3 tabular-nums">
            <span className="font-medium text-[var(--cl-ink)]">第 {page} 页</span>
            <span>
              本页 {events.length} 条（每页最多 {PAGE_SIZE} 条）
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!hasPrevPage || loading}
              onClick={() => void loadEvents(appliedFilters, Math.max(1, page - 1))}
              className="rounded border border-[var(--cl-border-strong)] bg-[var(--cl-surface)] px-3 py-1 text-xs font-medium text-[var(--cl-ink)] hover:bg-[var(--cl-bg)] disabled:opacity-50"
            >
              上一页
            </button>
            <button
              type="button"
              disabled={!hasNextPage || loading}
              onClick={() => void loadEvents(appliedFilters, page + 1)}
              className="rounded border border-[var(--cl-border-strong)] bg-[var(--cl-surface)] px-3 py-1 text-xs font-medium text-[var(--cl-ink)] hover:bg-[var(--cl-bg)] disabled:opacity-50"
            >
              下一页
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
