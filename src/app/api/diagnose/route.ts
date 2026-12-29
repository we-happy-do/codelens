import {
  authenticateRequest,
  jsonResponse,
  verifyCsrfAndOrigin,
} from "@/services/web/auth-service";
import { getWebDeps } from "@/services/web/config";
import { executeDiagnosis } from "@/services/web/diagnose-service";

export async function POST(req: Request): Promise<Response> {
  const deps = getWebDeps();
  const auth = await authenticateRequest(deps, req);
  if (!auth.ok) {
    return jsonResponse({ status: auth.code, error: auth.code }, { status: auth.status });
  }

  const csrf = verifyCsrfAndOrigin(req, auth.actor, deps.config.allowedOrigins);
  if (!csrf.ok) {
    return jsonResponse({ status: "permission_denied", error: csrf.code }, { status: csrf.status });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonResponse(
      { status: "insufficient_evidence", error: "invalid_json", summary: "请求体格式无效。" },
      { status: 400 },
    );
  }

  if (!body || typeof body !== "object") {
    return jsonResponse(
      { status: "insufficient_evidence", error: "invalid_request", summary: "请求参数无效。" },
      { status: 400 },
    );
  }

  const { projectId, question } = body as { projectId?: unknown; question?: unknown };
  const result = await executeDiagnosis(deps, auth.actor, {
    projectId: typeof projectId === "string" ? projectId : "",
    question: typeof question === "string" ? question : "",
  });

  return jsonResponse(result.body, { status: result.httpStatus });
}
