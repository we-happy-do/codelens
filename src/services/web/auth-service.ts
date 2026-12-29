import { recordAuditEvent } from "@/data/audit-repo";
import { createSession, findActiveSessionByTokenHash, revokeSession } from "@/data/sessions-repo";
import {
  findUserById,
  findUserByUsername,
  type PublicUserRecord,
  type UserRecord,
} from "@/data/users-repo";
import {
  generateOpaqueToken,
  sha256Hex,
  timingSafeEqualHex,
  verifyPassword,
} from "@/security/crypto";
import type { WebDeps } from "./config";

export const SESSION_COOKIE_NAME = "codelens_session";
export const CSRF_HEADER_NAME = "x-csrf-token";

export interface AuthenticatedActor {
  user: PublicUserRecord;
  sessionId: string;
  tokenHash: string;
  csrfToken: string;
}

export type AuthCheckResult =
  | { ok: true; actor: AuthenticatedActor }
  | {
      ok: false;
      status: 401 | 403;
      code: "unauthenticated" | "permission_denied";
      reason?: string;
    };

export type CsrfCheckResult =
  { ok: true } | { ok: false; status: 403; code: "csrf_invalid" | "csrf_origin_mismatch" };

export type LoginResult =
  | {
      ok: true;
      user: PublicUserRecord;
      sessionToken: string;
      csrfToken: string;
      expiresAt: Date;
    }
  | {
      ok: false;
      status: 400 | 401;
      code: "invalid_request" | "invalid_credentials";
    };

function toPublicUser(user: UserRecord): PublicUserRecord {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    status: user.status,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

export function jsonResponse(
  body: unknown,
  init?: { status?: number; headers?: Record<string, string> },
): Response {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  if (init?.headers) {
    for (const [k, v] of Object.entries(init.headers)) {
      headers.set(k, v);
    }
  }
  return new Response(JSON.stringify(body), {
    status: init?.status ?? 200,
    headers,
  });
}

export function parseCookieHeader(cookieHeader: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!cookieHeader) {
    return map;
  }
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) {
      continue;
    }
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key.length > 0) {
      map.set(key, value);
    }
  }
  return map;
}

export function buildSessionCookieHeader(
  token: string,
  opts: { secure: boolean; maxAgeSeconds: number; name?: string },
): string {
  const name = opts.name ?? SESSION_COOKIE_NAME;
  const parts = [
    `${name}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.trunc(opts.maxAgeSeconds))}`,
  ];
  if (opts.secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function buildClearSessionCookieHeader(opts: { secure: boolean; name?: string }): string {
  return buildSessionCookieHeader("", {
    secure: opts.secure,
    maxAgeSeconds: 0,
    name: opts.name,
  });
}

export function verifySameOrigin(req: Request, allowedOrigins: readonly string[] = []): boolean {
  const originHeader = req.headers.get("origin");
  if (!originHeader) {
    return true;
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originHeader);
  } catch {
    return false;
  }

  const normalizedOrigin = parsedOrigin.origin;
  if (allowedOrigins.includes(normalizedOrigin)) {
    return true;
  }

  const hostHeader = req.headers.get("host");
  if (hostHeader) {
    if (parsedOrigin.host === hostHeader) {
      return true;
    }
  }

  try {
    const reqUrl = new URL(req.url);
    if (reqUrl.origin === normalizedOrigin) {
      return true;
    }
  } catch {
    // Ignore malformed req.url
  }

  return false;
}

export function verifyCsrfAndOrigin(
  req: Request,
  actor: AuthenticatedActor,
  allowedOrigins: readonly string[] = [],
): CsrfCheckResult {
  if (!verifySameOrigin(req, allowedOrigins)) {
    return { ok: false, status: 403, code: "csrf_origin_mismatch" };
  }

  const providedToken = req.headers.get(CSRF_HEADER_NAME)?.trim() ?? "";
  if (!providedToken || !timingSafeEqualHex(providedToken, actor.csrfToken)) {
    return { ok: false, status: 403, code: "csrf_invalid" };
  }

  return { ok: true };
}

export async function loginWithPassword(
  deps: WebDeps,
  input: { username: string; password: string },
): Promise<LoginResult> {
  const username = typeof input.username === "string" ? input.username.trim() : "";
  const password = typeof input.password === "string" ? input.password : "";

  if (!username || !password) {
    return { ok: false, status: 400, code: "invalid_request" };
  }

  const user = await findUserByUsername(deps.pool, username);
  if (!user) {
    await recordAuditEvent(deps.pool, {
      action: "auth.login",
      outcome: "denied",
      reasonCode: "invalid_credentials",
    });
    return { ok: false, status: 401, code: "invalid_credentials" };
  }

  if (user.status !== "active") {
    await recordAuditEvent(deps.pool, {
      actorUserId: user.id,
      action: "auth.login",
      outcome: "denied",
      reasonCode: "account_disabled",
    });
    return { ok: false, status: 401, code: "invalid_credentials" };
  }

  const passwordValid = verifyPassword(password, user.passwordHash);
  if (!passwordValid) {
    await recordAuditEvent(deps.pool, {
      actorUserId: user.id,
      action: "auth.login",
      outcome: "denied",
      reasonCode: "invalid_credentials",
    });
    return { ok: false, status: 401, code: "invalid_credentials" };
  }

  const sessionToken = generateOpaqueToken(32);
  const csrfToken = generateOpaqueToken(32);
  const tokenHash = sha256Hex(sessionToken);
  const expiresAt = new Date(Date.now() + deps.config.sessionTtlMs);

  await createSession(deps.pool, {
    userId: user.id,
    tokenHash,
    csrfToken,
    expiresAt,
  });

  await recordAuditEvent(deps.pool, {
    actorUserId: user.id,
    action: "auth.login",
    outcome: "ok",
  });

  return {
    ok: true,
    user: toPublicUser(user),
    sessionToken,
    csrfToken,
    expiresAt,
  };
}

export async function logoutSession(deps: WebDeps, actor: AuthenticatedActor): Promise<void> {
  await revokeSession(deps.pool, actor.tokenHash);
  await recordAuditEvent(deps.pool, {
    actorUserId: actor.user.id,
    action: "auth.logout",
    outcome: "ok",
  });
}

export async function authenticateRequest(deps: WebDeps, req: Request): Promise<AuthCheckResult> {
  const cookies = parseCookieHeader(req.headers.get("cookie"));
  const rawToken = cookies.get(deps.config.cookieName);
  if (!rawToken || rawToken.length < 16) {
    return { ok: false, status: 401, code: "unauthenticated" };
  }

  const tokenHash = sha256Hex(rawToken);
  const session = await findActiveSessionByTokenHash(deps.pool, tokenHash);
  if (!session) {
    return { ok: false, status: 401, code: "unauthenticated" };
  }

  // Live per-request user status & role check (RF-4)
  const user = await findUserById(deps.pool, session.userId);
  if (!user) {
    return { ok: false, status: 401, code: "unauthenticated" };
  }

  if (user.status !== "active") {
    return {
      ok: false,
      status: 403,
      code: "permission_denied",
      reason: "account_disabled",
    };
  }

  return {
    ok: true,
    actor: {
      user: toPublicUser(user),
      sessionId: session.id,
      tokenHash: session.tokenHash,
      csrfToken: session.csrfToken,
    },
  };
}

export function requireAdmin(
  actor: AuthenticatedActor,
): { ok: true } | { ok: false; status: 403; code: "permission_denied" } {
  if (actor.user.role !== "admin") {
    return { ok: false, status: 403, code: "permission_denied" };
  }
  return { ok: true };
}
