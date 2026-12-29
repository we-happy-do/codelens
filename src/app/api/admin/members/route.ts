import { createAdminMember, listAdminMembers } from "@/services/web/admin-service";
import {
  authenticateRequest,
  jsonResponse,
  requireAdmin,
  verifyCsrfAndOrigin,
} from "@/services/web/auth-service";
import { getWebDeps } from "@/services/web/config";

export async function GET(req: Request): Promise<Response> {
  const deps = getWebDeps();
  const auth = await authenticateRequest(deps, req);
  if (!auth.ok) {
    return jsonResponse({ status: auth.code, error: auth.code }, { status: auth.status });
  }

  const adminCheck = requireAdmin(auth.actor);
  if (!adminCheck.ok) {
    return jsonResponse({ status: adminCheck.code, error: adminCheck.code }, { status: 403 });
  }

  const members = await listAdminMembers(deps);
  return jsonResponse({ members });
}

export async function POST(req: Request): Promise<Response> {
  const deps = getWebDeps();
  const auth = await authenticateRequest(deps, req);
  if (!auth.ok) {
    return jsonResponse({ status: auth.code, error: auth.code }, { status: auth.status });
  }

  const adminCheck = requireAdmin(auth.actor);
  if (!adminCheck.ok) {
    return jsonResponse({ status: adminCheck.code, error: adminCheck.code }, { status: 403 });
  }

  const csrf = verifyCsrfAndOrigin(req, auth.actor, deps.config.allowedOrigins);
  if (!csrf.ok) {
    return jsonResponse({ error: csrf.code }, { status: csrf.status });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: "invalid_json", message: "请求体格式无效。" }, { status: 400 });
  }

  const result = await createAdminMember(deps, auth.actor, body);
  if (!result.ok) {
    return jsonResponse({ error: result.code, message: result.message }, { status: result.status });
  }

  return jsonResponse({ member: result.data }, { status: result.status });
}
