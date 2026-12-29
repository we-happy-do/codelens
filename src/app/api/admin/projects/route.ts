import { listAdminProjects } from "@/services/web/admin-service";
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

  try {
    const projects = await listAdminProjects(deps);
    return jsonResponse({ projects });
  } catch {
    return jsonResponse(
      { status: "backend_unavailable", error: "retrieval_unavailable" },
      { status: 503 },
    );
  }
}
