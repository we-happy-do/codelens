import { listAdminAuditEvents } from "@/services/web/admin-service";
import { authenticateRequest, jsonResponse, requireAdmin } from "@/services/web/auth-service";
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

  const url = new URL(req.url);
  const projectId = url.searchParams.get("projectId")?.trim() || undefined;
  const actorUserId = url.searchParams.get("actorUserId")?.trim() || undefined;
  const action = url.searchParams.get("action")?.trim() || undefined;
  const outcome = url.searchParams.get("outcome")?.trim() || undefined;
  const rawLimit = url.searchParams.get("limit");
  const rawOffset = url.searchParams.get("offset");

  const limit = rawLimit ? Number.parseInt(rawLimit, 10) : undefined;
  const offset = rawOffset ? Number.parseInt(rawOffset, 10) : undefined;

  const events = await listAdminAuditEvents(deps, {
    projectId,
    actorUserId,
    action,
    outcome,
    limit: Number.isFinite(limit) ? limit : undefined,
    offset: Number.isFinite(offset) ? offset : undefined,
  });

  return jsonResponse({ events });
}
