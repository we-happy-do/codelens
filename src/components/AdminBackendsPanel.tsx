"use client";

import { CheckCircle2, RefreshCw, ShieldAlert, XCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { apiFetchJson, type AdminBackendItem } from "./workbench-types";

export interface AdminBackendsPanelProps {
  initialBackends?: AdminBackendItem[];
}

export function AdminBackendsPanel({ initialBackends }: AdminBackendsPanelProps) {
  const [backends, setBackends] = useState<AdminBackendItem[]>(initialBackends ?? []);
  const [loading, setLoading] = useState(!initialBackends);
  const [error, setError] = useState<string | null>(null);

  async function loadBackends() {
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetchJson<{ backends?: AdminBackendItem[]; error?: string }>(
        "/api/admin/backends",
      );
      if (!res.ok) {
        setError("无法获取模型后端实时状态，请确认推理服务运行正常。");
        return;
      }
      setBackends(res.data.backends ?? []);
    } catch {
      setError("网络异常，无法连接后端探测接口。");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (initialBackends) return;
    let active = true;
    async function fetchInitial() {
      try {
        const res = await apiFetchJson<{ backends?: AdminBackendItem[]; error?: string }>(
          "/api/admin/backends",
        );
        if (!active) return;
        if (!res.ok) {
          setError("无法获取模型后端实时状态，请确认推理服务运行正常。");
          return;
        }
        setBackends(res.data.backends ?? []);
      } catch {
        if (!active) return;
        setError("网络异常，无法连接后端探测接口。");
      } finally {
        if (active) setLoading(false);
      }
    }
    void fetchInitial();
    return () => {
      active = false;
    };
  }, [initialBackends]);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--cl-border)] bg-[var(--cl-surface)] px-4 py-3">
        <div>
          <h2 className="text-[15px] font-semibold text-[var(--cl-ink)]">
            推理后端实时可用性与隔离状态
          </h2>
          <p className="mt-0.5 m-0 text-xs text-[var(--cl-muted)]">
            OpenCode、AGY 与 Codex
            均在独立推理进程中以受限参数运行；任一后端不可用时严格失败关闭，绝不自动切换提供商。
          </p>
        </div>

        <button
          type="button"
          onClick={() => void loadBackends()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-md border border-[var(--cl-border-strong)] bg-[var(--cl-surface)] px-3 py-1.5 text-xs font-medium text-[var(--cl-ink)] hover:bg-[var(--cl-surface-subtle)] disabled:opacity-50"
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          <span>重新探测</span>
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

      {loading ? (
        <div
          role="status"
          className="rounded-lg border border-[var(--cl-border)] bg-[var(--cl-surface)] p-6 text-sm text-[var(--cl-muted)]"
        >
          正在探测 OpenCode / AGY / Codex 后端状态…
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          {backends.map((backend) => (
            <section
              key={backend.id}
              aria-label={`后端 ${backend.displayName}`}
              className="flex flex-col gap-3 rounded-lg border border-[var(--cl-border)] bg-[var(--cl-surface)] p-5"
            >
              <div className="flex items-start justify-between gap-2 border-b border-[var(--cl-border)] pb-3">
                <div>
                  <h3 className="text-base font-semibold text-[var(--cl-ink)]">
                    {backend.displayName}
                  </h3>
                  <div className="mt-0.5 text-xs text-[var(--cl-muted)]">标识：{backend.id}</div>
                </div>
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-semibold ${
                    backend.available
                      ? "bg-[var(--cl-success-bg)] text-[var(--cl-success)]"
                      : "bg-[var(--cl-danger-bg)] text-[var(--cl-danger)]"
                  }`}
                >
                  {backend.available ? (
                    <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  <span>{backend.available ? "可用" : "不可用"}</span>
                </span>
              </div>

              <dl className="m-0 grid grid-cols-[96px_1fr] gap-y-2 text-xs">
                <dt className="text-[var(--cl-muted)]">CLI 版本</dt>
                <dd className="m-0 font-medium text-[var(--cl-ink)]">
                  {backend.version ?? "未检测到"}
                </dd>

                <dt className="text-[var(--cl-muted)]">隔离检查</dt>
                <dd className="m-0">
                  <span
                    className={`rounded px-1.5 py-0.5 font-medium ${
                      backend.isolationVerified
                        ? "bg-[var(--cl-success-bg)] text-[var(--cl-success)]"
                        : "bg-[var(--cl-warning-bg)] text-[var(--cl-warning)]"
                    }`}
                  >
                    {backend.isolationVerified ? "已通过隔离验证" : "未通过隔离验证"}
                  </span>
                </dd>

                <dt className="text-[var(--cl-muted)]">超时上限</dt>
                <dd className="tabular-nums m-0 font-medium text-[var(--cl-ink)]">
                  {Math.round(backend.timeoutMs / 1000)} 秒
                </dd>

                <dt className="text-[var(--cl-muted)]">默认目的地</dt>
                <dd className="m-0 break-all text-[var(--cl-ink)]">{backend.defaultDestination}</dd>

                <dt className="text-[var(--cl-muted)]">最近探测</dt>
                <dd className="tabular-nums m-0 text-[var(--cl-muted)]">
                  {backend.checkedAt ? new Date(backend.checkedAt).toLocaleString("zh-CN") : "—"}
                </dd>
              </dl>

              {!backend.available && backend.reason ? (
                <div className="mt-1 rounded-md border border-[var(--cl-danger)] bg-[var(--cl-danger-bg)] px-3 py-2 text-xs text-[var(--cl-danger)]">
                  阻断原因码：<strong>{backend.reason}</strong>
                </div>
              ) : null}
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
