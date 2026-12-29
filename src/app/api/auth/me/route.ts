import { authenticateRequest, jsonResponse } from "@/services/web/auth-service";
import { getWebDeps } from "@/services/web/config";

export async function GET(req: Request): Promise<Response> {
  const deps = getWebDeps();
  const auth = await authenticateRequest(deps, req);
  if (!auth.ok) {
    return jsonResponse({ status: auth.code, error: auth.code }, { status: auth.status });
  }

  return jsonResponse({
    user: auth.actor.user,
    csrfToken: auth.actor.csrfToken,
  });
}
