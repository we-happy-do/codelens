"use client";

import { CheckCircle2, ShieldAlert, UserPlus } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { useWorkbenchSession } from "./AppShell";
import { apiFetchJson, type AuthUser } from "./workbench-types";

export interface AdminMembersPanelProps {
  csrfToken?: string;
  initialMembers?: AuthUser[];
}

export function AdminMembersPanel({
  csrfToken: propCsrfToken,
  initialMembers,
}: AdminMembersPanelProps) {
  const session = useWorkbenchSession();
  const csrfToken = propCsrfToken ?? session.csrfToken;

  const [members, setMembers] = useState<AuthUser[]>(initialMembers ?? []);
  const [loading, setLoading] = useState(!initialMembers);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [username, setUsername] = useState("");
  const [role, setRole] = useState<"member" | "admin">("member");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [updatingId, setUpdatingId] = useState<string | null>(null);

  useEffect(() => {
    if (initialMembers) return;
    let active = true;
    async function fetchInitial() {
      try {
        const res = await apiFetchJson<{ members?: AuthUser[]; error?: string }>(
          "/api/admin/members",
        );
        if (!active) return;
        if (!res.ok) {
          setError("加载成员列表失败，请确认管理员权限。");
          return;
        }
        setMembers(res.data.members ?? []);
      } catch {
        if (!active) return;
        setError("网络异常，无法加载成员列表。");
      } finally {
        if (active) setLoading(false);
      }
    }
    void fetchInitial();
    return () => {
      active = false;
    };
  }, [initialMembers]);

  async function handleCreateMember(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetchJson<{ member?: AuthUser; message?: string }>(
        "/api/admin/members",
        {
          method: "POST",
          csrfToken,
          body: {
            username: username.trim(),
            role,
            password,
          },
        },
      );
      if (!res.ok || !res.data.member) {
        setError(res.data.message ?? "创建成员失败，请检查用户名格式与密码长度（至少 12 位）。");
        return;
      }
      setMembers((prev) => [res.data.member!, ...prev]);
      setUsername("");
      setPassword("");
      setRole("member");
      setNotice(`已成功创建成员「${res.data.member.username}」。`);
    } catch {
      setError("网络异常，创建成员失败。");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleUpdateMember(
    member: AuthUser,
    patch: { role?: "admin" | "member"; status?: "active" | "disabled" },
  ) {
    setUpdatingId(member.id);
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetchJson<{ member?: AuthUser; message?: string }>(
        `/api/admin/members/${encodeURIComponent(member.id)}`,
        {
          method: "PATCH",
          csrfToken,
          body: patch,
        },
      );
      if (!res.ok || !res.data.member) {
        setError(res.data.message ?? "更新成员状态失败。");
        return;
      }
      const updated = res.data.member;
      setMembers((prev) => prev.map((m) => (m.id === updated.id ? updated : m)));
      setNotice(`已更新成员「${updated.username}」的状态与角色。`);
    } catch {
      setError("网络异常，更新成员失败。");
    } finally {
      setUpdatingId(null);
    }
  }

  return (
    <div className="flex flex-col gap-5">
      {/* Create member form (no default password) */}
      <section
        aria-label="新增成员"
        className="rounded-lg border border-[var(--cl-border)] bg-[var(--cl-surface)] p-5"
      >
        <h2 className="text-[15px] font-semibold text-[var(--cl-ink)]">新增成员账号</h2>
        <p className="mt-1 text-xs text-[var(--cl-muted)]">
          所有账号必须由管理员设置高强度初始密码（至少 12 位），系统不预设任何默认密码。
        </p>

        <form
          onSubmit={(e) => void handleCreateMember(e)}
          className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-[1fr_160px_1fr_auto] md:items-end"
        >
          <div>
            <label
              htmlFor="new-member-username"
              className="mb-1 block text-xs font-medium text-[var(--cl-ink)]"
            >
              用户名
            </label>
            <input
              id="new-member-username"
              type="text"
              required
              autoComplete="off"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="例如 dev_alice"
              className="w-full rounded-md border border-[var(--cl-border-strong)] bg-[var(--cl-surface)] px-3 py-2 text-sm text-[var(--cl-ink)]"
            />
          </div>

          <div>
            <label
              htmlFor="new-member-role"
              className="mb-1 block text-xs font-medium text-[var(--cl-ink)]"
            >
              角色
            </label>
            <select
              id="new-member-role"
              value={role}
              onChange={(e) => setRole(e.target.value as "member" | "admin")}
              className="w-full rounded-md border border-[var(--cl-border-strong)] bg-[var(--cl-surface)] px-3 py-2 text-sm text-[var(--cl-ink)]"
            >
              <option value="member">普通成员</option>
              <option value="admin">管理员</option>
            </select>
          </div>

          <div>
            <label
              htmlFor="new-member-password"
              className="mb-1 block text-xs font-medium text-[var(--cl-ink)]"
            >
              初始密码（至少 12 位）
            </label>
            <input
              id="new-member-password"
              type="password"
              required
              minLength={12}
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="请输入不少于 12 位密码"
              className="w-full rounded-md border border-[var(--cl-border-strong)] bg-[var(--cl-surface)] px-3 py-2 text-sm text-[var(--cl-ink)]"
            />
          </div>

          <button
            type="submit"
            disabled={submitting || !username.trim() || password.length < 12}
            className="inline-flex h-[38px] items-center justify-center gap-1.5 rounded-md bg-[var(--cl-accent)] px-4 text-sm font-medium text-white hover:bg-[var(--cl-accent-hover)] disabled:opacity-50"
          >
            <UserPlus className="h-4 w-4" aria-hidden="true" />
            <span>{submitting ? "创建中…" : "创建成员"}</span>
          </button>
        </form>
      </section>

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

      {/* Members table */}
      <section
        aria-label="成员列表"
        className="overflow-hidden rounded-lg border border-[var(--cl-border)] bg-[var(--cl-surface)]"
      >
        <div className="border-b border-[var(--cl-border)] px-5 py-3">
          <h2 className="text-[15px] font-semibold text-[var(--cl-ink)]">
            成员列表（共 {members.length} 人）
          </h2>
        </div>

        {loading ? (
          <div role="status" className="p-6 text-sm text-[var(--cl-muted)]">
            正在加载成员列表…
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-[var(--cl-border)] bg-[var(--cl-surface-subtle)] text-xs font-semibold text-[var(--cl-muted)]">
                  <th className="px-4 py-2.5">用户名</th>
                  <th className="px-4 py-2.5">角色</th>
                  <th className="px-4 py-2.5">状态</th>
                  <th className="px-4 py-2.5">创建时间</th>
                  <th className="px-4 py-2.5 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--cl-border)]">
                {members.map((member) => {
                  const isBusy = updatingId === member.id;
                  const isSelf = session.user?.id === member.id;
                  return (
                    <tr key={member.id} className="hover:bg-[var(--cl-bg)]">
                      <td className="px-4 py-2.5 font-medium text-[var(--cl-ink)]">
                        {member.username}
                        {isSelf ? (
                          <span className="ml-1.5 text-xs text-[var(--cl-muted)]">（当前）</span>
                        ) : null}
                      </td>
                      <td className="px-4 py-2.5">
                        <span
                          className={`rounded px-2 py-0.5 text-xs font-medium ${
                            member.role === "admin"
                              ? "bg-[var(--cl-accent-soft)] text-[var(--cl-accent)]"
                              : "bg-[var(--cl-surface-subtle)] text-[var(--cl-ink)]"
                          }`}
                        >
                          {member.role === "admin" ? "管理员" : "普通成员"}
                        </span>
                      </td>
                      <td className="px-4 py-2.5">
                        <span
                          className={`rounded px-2 py-0.5 text-xs font-medium ${
                            member.status === "active"
                              ? "bg-[var(--cl-success-bg)] text-[var(--cl-success)]"
                              : "bg-[var(--cl-danger-bg)] text-[var(--cl-danger)]"
                          }`}
                        >
                          {member.status === "active" ? "已启用" : "已停用"}
                        </span>
                      </td>
                      <td className="tabular-nums px-4 py-2.5 text-xs text-[var(--cl-muted)]">
                        {new Date(member.createdAt).toLocaleString("zh-CN")}
                      </td>
                      <td className="px-4 py-2.5 text-right">
                        <div className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            disabled={
                              isBusy ||
                              (member.role === "admin" &&
                                member.status === "active" &&
                                !members.some(
                                  (m) =>
                                    m.id !== member.id &&
                                    m.role === "admin" &&
                                    m.status === "active",
                                ))
                            }
                            onClick={() =>
                              void handleUpdateMember(member, {
                                role: member.role === "admin" ? "member" : "admin",
                              })
                            }
                            className="rounded border border-[var(--cl-border-strong)] bg-[var(--cl-surface)] px-2.5 py-1 text-xs font-medium text-[var(--cl-ink)] hover:bg-[var(--cl-surface-subtle)] disabled:opacity-50"
                          >
                            {member.role === "admin" ? "改为成员" : "设为管理员"}
                          </button>
                          <button
                            type="button"
                            disabled={isBusy || (isSelf && member.status === "active")}
                            onClick={() =>
                              void handleUpdateMember(member, {
                                status: member.status === "active" ? "disabled" : "active",
                              })
                            }
                            className={`rounded border px-2.5 py-1 text-xs font-medium disabled:opacity-50 ${
                              member.status === "active"
                                ? "border-[var(--cl-danger)] bg-[var(--cl-danger-bg)] text-[var(--cl-danger)]"
                                : "border-[var(--cl-success)] bg-[var(--cl-success-bg)] text-[var(--cl-success)]"
                            }`}
                          >
                            {member.status === "active" ? "停用" : "启用"}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
