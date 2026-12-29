"use client";

import { Lock, LogIn, ShieldAlert } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { apiFetchJson, type AuthMeResponse } from "@/components/workbench-types";

export default function LoginPage() {
  const router = useRouter();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(null);

    try {
      const res = await apiFetchJson<Partial<AuthMeResponse> & { message?: string }>(
        "/api/auth/login",
        {
          method: "POST",
          body: {
            username: username.trim(),
            password,
          },
        },
      );

      if (!res.ok) {
        setError(res.data.message ?? "用户名或密码错误，或账号已停用。");
        return;
      }

      router.replace("/");
    } catch {
      setError("无法连接登录服务，请稍后重试。");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="flex min-h-screen w-full items-center justify-center bg-[var(--cl-bg)] p-6">
      <section
        aria-label="登录表单"
        className="w-full max-w-[400px] rounded-lg border border-[var(--cl-border)] bg-[var(--cl-surface)] p-7 shadow-xs"
      >
        <div className="flex items-center gap-2.5">
          <span
            className="flex h-9 w-9 items-center justify-center rounded-md bg-[var(--cl-accent)] text-sm font-bold text-white"
            aria-hidden="true"
          >
            CL
          </span>
          <div>
            <h1 className="text-lg font-bold tracking-tight text-[var(--cl-ink)]">CodeLens 登录</h1>
            <p className="m-0 text-xs text-[var(--cl-muted)]">受控检索与零源码泄露问题定位平台</p>
          </div>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="mt-6 flex flex-col gap-4">
          <div>
            <label
              htmlFor="login-username"
              className="mb-1.5 block text-sm font-medium text-[var(--cl-ink)]"
            >
              用户名
            </label>
            <input
              id="login-username"
              type="text"
              required
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="请输入用户名"
              className="w-full rounded-md border border-[var(--cl-border-strong)] bg-[var(--cl-surface)] px-3 py-2 text-sm text-[var(--cl-ink)]"
            />
          </div>

          <div>
            <label
              htmlFor="login-password"
              className="mb-1.5 block text-sm font-medium text-[var(--cl-ink)]"
            >
              密码
            </label>
            <input
              id="login-password"
              type="password"
              required
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="请输入登录密码"
              className="w-full rounded-md border border-[var(--cl-border-strong)] bg-[var(--cl-surface)] px-3 py-2 text-sm text-[var(--cl-ink)]"
            />
          </div>

          {error ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-md border border-[var(--cl-danger)] bg-[var(--cl-danger-bg)] px-3 py-2 text-xs text-[var(--cl-danger)]"
            >
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{error}</span>
            </div>
          ) : null}

          <button
            type="submit"
            disabled={submitting || !username.trim() || !password}
            className="mt-1 inline-flex h-10 w-full items-center justify-center gap-1.5 rounded-md bg-[var(--cl-accent)] px-4 text-sm font-medium text-white transition-colors hover:bg-[var(--cl-accent-hover)] disabled:opacity-50"
          >
            <LogIn className="h-4 w-4" aria-hidden="true" />
            <span>{submitting ? "登录中…" : "登录工作台"}</span>
          </button>
        </form>

        <div className="mt-5 flex items-start gap-2 border-t border-[var(--cl-border)] pt-4 text-xs text-[var(--cl-muted)]">
          <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <p className="m-0 leading-5">
            首次部署请由运维人员通过本地一次性初始化命令创建管理员账号；系统不提供任何默认凭证。
          </p>
        </div>
      </section>
    </main>
  );
}
