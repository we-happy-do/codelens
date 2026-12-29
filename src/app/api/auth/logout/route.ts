import {
  authenticateRequest,
  buildClearSessionCookieHeader,
  jsonResponse,
  logoutSession,
  verifyCsrfAndOrigin,
} from "@/services/web/auth-service";
import { getWebDeps } from "@/services/web/config";

export async function POST(req: Request): Promise<Response> {
  const deps = getWebDeps();
  const auth = await authenticateRequest(deps, req);
  if (!auth.ok) {
    return jsonResponse({ status: auth.code, error: auth.code }, { status: auth.status });
  }

  const csrf = verifyCsrfAndOrigin(req, auth.actor, deps.config.allowedOrigins);
  if (!csrf.ok) {
    return jsonResponse({ error: csrf.code }, { status: csrf.status });
  }

  await logoutSession(deps, auth.actor);

  const clearCookie = buildClearSessionCookieHeader({
    secure: deps.config.cookieSecure,
    name: deps.config.cookieName,
  });

  return jsonResponse(
    { ok: true },
    {
      status: 200,
      headers: {
        "set-cookie": clearCookie,
      },
    },
  );
}
