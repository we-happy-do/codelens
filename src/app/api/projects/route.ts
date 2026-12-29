import { listAuthorizedProjectsForActor } from "@/services/web/admin-service";
import { authenticateRequest, jsonResponse } from "@/services/web/auth-service";
import { getWebDeps } from "@/services/web/config";

export async function GET(req: Request): Promise<Response> {
  const deps = getWebDeps();
  const auth = await authenticateRequest(deps, req);
  if (!auth.ok) {
    return jsonResponse({ status: auth.code, error: auth.code }, { status: auth.status });
  }

  try {
    const projects = await listAuthorizedProjectsForActor(deps, auth.actor);
    return jsonResponse({ projects });
  } catch {
    return jsonResponse(
      { status: "backend_unavailable", error: "retrieval_unavailable" },
      { status: 503 },
    );
  }
}
