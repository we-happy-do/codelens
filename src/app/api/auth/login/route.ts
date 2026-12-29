import {
  buildSessionCookieHeader,
  jsonResponse,
  loginWithPassword,
  verifySameOrigin,
} from "@/services/web/auth-service";
import { getWebDeps } from "@/services/web/config";

export async function POST(req: Request): Promise<Response> {
  const deps = getWebDeps();

  if (!verifySameOrigin(req, deps.config.allowedOrigins)) {
    return jsonResponse(
      { error: "csrf_origin_mismatch", message: "请求来源不合法。" },
      { status: 403 },
    );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: "invalid_json", message: "请求体格式错误。" }, { status: 400 });
  }

  if (!body || typeof body !== "object") {
    return jsonResponse(
      { error: "invalid_request", message: "请提供用户名和密码。" },
      { status: 400 },
    );
  }

  const { username, password } = body as { username?: unknown; password?: unknown };
  if (typeof username !== "string" || typeof password !== "string") {
    return jsonResponse(
      { error: "invalid_request", message: "请提供用户名和密码。" },
      { status: 400 },
    );
  }

  const result = await loginWithPassword(deps, { username, password });
  if (!result.ok) {
    return jsonResponse(
      {
        error: result.code,
        message:
          result.code === "invalid_credentials"
            ? "用户名或密码错误，或账号已停用。"
            : "请求参数无效。",
      },
      { status: result.status },
    );
  }

  const setCookie = buildSessionCookieHeader(result.sessionToken, {
    secure: deps.config.cookieSecure,
    maxAgeSeconds: Math.floor(deps.config.sessionTtlMs / 1000),
    name: deps.config.cookieName,
  });

  return jsonResponse(
    {
      user: result.user,
      csrfToken: result.csrfToken,
    },
    {
      status: 200,
      headers: {
        "set-cookie": setCookie,
      },
    },
  );
}
