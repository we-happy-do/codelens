import { jsonResponse } from "@/services/web/auth-service";
import { getWebDeps } from "@/services/web/config";

export async function GET(): Promise<Response> {
  const deps = getWebDeps();

  let dbOk = false;
  let retrievalOk = false;
  let inferenceOk = false;

  try {
    await deps.pool.query("SELECT 1");
    dbOk = true;
  } catch {
    dbOk = false;
  }

  try {
    const ret = await deps.retrievalClient.health();
    retrievalOk = ret.status === "ok";
  } catch {
    retrievalOk = false;
  }

  try {
    const inf = await deps.inferenceClient.health();
    inferenceOk = inf.status === "ok";
  } catch {
    inferenceOk = false;
  }

  const ok = dbOk && retrievalOk && inferenceOk;
  return jsonResponse(
    {
      status: ok ? "ok" : "degraded",
      checks: {
        db: dbOk,
        retrieval: retrievalOk,
        inference: inferenceOk,
      },
    },
    { status: ok ? 200 : 503 },
  );
}
