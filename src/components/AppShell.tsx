"use client";

import {
  Activity,
  FolderKey,
  LogOut,
  SearchCode,
  ShieldAlert,
  ShieldCheck,
  Users,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { apiFetchJson, type AuthMeResponse, type AuthUser } from "./workbench-types";

export type NavKey = "diagnose" | "projects" | "members" | "backends" | "audit";

interface WorkbenchSessionValue {
  user: AuthUser | null;
  csrfToken: string;
}

const WorkbenchSessionContext = createContext<WorkbenchSessionValue>({
  user: null,
  csrfToken: "",
});

export function useWorkbenchSession(): WorkbenchSessionValue {
  return useContext(WorkbenchSessionContext);
}

interface AppShellProps {
  activeNav: NavKey;
  title: string;
  requireAdmin?: boolean;
  onBeforeLogout?: () => void;
  children: ReactNode;
}

interface NavItem {
  key: NavKey;
  label: string;
  href: string;
  adminOnly: boolean;
  icon: typeof SearchCode;
}

const NAV_ITEMS: NavItem[] = [
  { key: "diagnose", label: "问题定位", href: "/", adminOnly: false, icon: SearchCode },
  {
    key: "projects",
    label: "项目授权",
    href: "/admin/projects",
    adminOnly: true,
    icon: FolderKey,
  },
  { key: "members", label: "成员管理", href: "/admin/members", adminOnly: true, icon: Users },
  {
    key: "backends",
    label: "后端状态",
    href: "/admin/backends",
    adminOnly: true,
    icon: Activity,
  },
  { key: "audit", label: "审计日志", href: "/admin/audit", adminOnly: true, icon: ShieldCheck },
];

export function AppShell({
  activeNav,
  title,
  requireAdmin = false,
  onBeforeLogout,
  children,
}: AppShellProps) {
  const router = useRouter();
  const [authState, setAuthState] = useState<"loading" | "authenticated" | "forbidden" | "unauth">(
    "loading",
  );
  const [user, setUser] = useState<AuthUser | null>(null);
  const [csrfToken, setCsrfToken] = useState<string>("");
  const [loggingOut, setLoggingOut] = useState(false);

  useEffect(() => {
    let active = true;
    async function loadSession() {
      try {
        const res = await apiFetchJson<AuthMeResponse & { error?: string }>("/api/auth/me");
        if (!active) return;

        if (res.status === 401 || !res.ok || !res.data.user) {
          if (res.status === 403) {
            setAuthState("forbidden");
            return;
          }
          setAuthState("unauth");
          router.replace("/login");
          return;
        }

        setUser(res.data.user);
        setCsrfToken(res.data.csrfToken);
        if (requireAdmin && res.data.user.role !== "admin") {
          setAuthState("forbidden");
        } else {
          setAuthState("authenticated");
        }
      } catch {
        if (!active) return;
        setAuthState("unauth");
        router.replace("/login");
      }
    }
    void loadSession();
    return () => {
      active = false;
    };
  }, [requireAdmin, router]);

  const [logoutError, setLogoutError] = useState(false);
  async function handleLogout() {
    if (loggingOut || !csrfToken) return;
    setLoggingOut(true);
    setLogoutError(false);
    try {
      const res = await apiFetchJson("/api/auth/logout", { method: "POST", csrfToken });
      if (!res.ok && res.status !== 401) throw Error();
    } catch {
      setLogoutError(true);
      setLoggingOut(false);
      return;
    }
    onBeforeLogout?.();
    setUser(null);
    setCsrfToken("");
    router.replace("/login");
  }
  const visibleNavItems = NAV_ITEMS.filter((item) => !item.adminOnly || user?.role === "admin");

  return (
    <WorkbenchSessionContext.Provider value={{ user, csrfToken }}>
      <div className="flex min-h-screen w-full max-w-full flex-col overflow-x-hidden bg-[var(--cl-bg)]">
        {/* Single-row 52px top bar */}
        <header className="sticky top-0 z-20 flex h-[52px] shrink-0 items-center justify-between border-b border-[var(--cl-border)] bg-[var(--cl-surface)] px-4">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex items-center gap-2">
              <span
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[var(--cl-accent)] text-xs font-bold text-white"
                aria-hidden="true"
              >
                CL
              </span>
              <span className="text-sm font-bold tracking-tight text-[var(--cl-ink)]">
                CodeLens
              </span>
            </div>
            <span className="h-4 w-px bg-[var(--cl-border)]" aria-hidden="true" />
            <h1 className="truncate text-base font-semibold text-[var(--cl-ink)]">{title}</h1>
          </div>

          <div className="flex shrink-0 items-center gap-2.5">
            {user ? (
              <div className="flex items-center gap-2 rounded-md border border-[var(--cl-border)] bg-[var(--cl-surface-subtle)] px-2.5 py-1 text-xs">
                <span className="max-w-[140px] truncate font-medium text-[var(--cl-ink)]">
                  {user.username}
                </span>
                <span className="rounded bg-[var(--cl-accent-soft)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--cl-accent)]">
                  {user.role === "admin" ? "管理员" : "成员"}
                </span>
              </div>
            ) : null}

            <button
              type="button"
              onClick={() => void handleLogout()}
              disabled={!csrfToken || loggingOut || authState === "unauth"}
              aria-label="退出登录"
              title="退出登录"
              className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-[var(--cl-border-strong)] bg-[var(--cl-surface)] text-[var(--cl-muted)] transition-colors hover:border-[var(--cl-danger)] hover:bg-[var(--cl-danger-bg)] hover:text-[var(--cl-danger)] disabled:opacity-50"
            >
              <LogOut className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </header>
        {logoutError && <p role="alert">退出失败，请重试。</p>}

        {/* Body: compact 72px left rail + main workspace */}
        <div className="flex min-w-0 flex-1">
          <nav
            aria-label="主导航"
            className="flex w-[72px] shrink-0 flex-col items-center gap-1.5 border-r border-[var(--cl-border)] bg-[var(--cl-surface)] py-3"
          >
            {visibleNavItems.map((item) => {
              const Icon = item.icon;
              const isActive = item.key === activeNav;
              return (
                <Link
                  key={item.key}
                  href={item.href}
                  aria-current={isActive ? "page" : undefined}
                  className={`flex w-[60px] flex-col items-center justify-center gap-1 rounded-md px-1 py-2 text-[11px] font-medium transition-colors ${
                    isActive
                      ? "bg-[var(--cl-accent-soft)] text-[var(--cl-accent)]"
                      : "text-[var(--cl-muted)] hover:bg-[var(--cl-surface-subtle)] hover:text-[var(--cl-ink)]"
                  }`}
                >
                  <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span className="leading-none">{item.label}</span>
                </Link>
              );
            })}
          </nav>

          <main className="min-w-0 flex-1 overflow-x-hidden p-5">
            {authState === "loading" ? (
              <div
                role="status"
                className="mx-auto max-w-[1600px] rounded-lg border border-[var(--cl-border)] bg-[var(--cl-surface)] p-6 text-sm text-[var(--cl-muted)]"
              >
                正在校验会话状态…
              </div>
            ) : authState === "unauth" ? (
              <div
                role="status"
                className="mx-auto max-w-[1600px] rounded-lg border border-[var(--cl-border)] bg-[var(--cl-surface)] p-6 text-sm text-[var(--cl-muted)]"
              >
                未登录或会话已失效，正在跳转到登录页…
              </div>
            ) : authState === "forbidden" ? (
              <section
                aria-label="权限不足提示"
                className="mx-auto max-w-xl rounded-lg border border-[var(--cl-danger)] bg-[var(--cl-surface)] p-6"
              >
                <div className="flex items-start gap-3">
                  <ShieldAlert
                    className="mt-0.5 h-5 w-5 shrink-0 text-[var(--cl-danger)]"
                    aria-hidden="true"
                  />
                  <div>
                    <h2 className="text-base font-semibold text-[var(--cl-danger)]">权限不足</h2>
                    <p className="mt-1 text-sm text-[var(--cl-muted)]">
                      当前账号不具备访问该管理视图的权限，或账号已被停用。请联系系统管理员核实角色与授权状态。
                    </p>
                    <div className="mt-4">
                      <Link
                        href="/"
                        className="inline-flex items-center rounded-md bg-[var(--cl-accent)] px-3.5 py-2 text-xs font-medium text-white hover:bg-[var(--cl-accent-hover)]"
                      >
                        返回问题定位
                      </Link>
                    </div>
                  </div>
                </div>
              </section>
            ) : (
              <div className="mx-auto w-full max-w-[1600px]">{children}</div>
            )}
          </main>
        </div>
      </div>
    </WorkbenchSessionContext.Provider>
  );
}
