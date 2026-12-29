import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { z } from "zod";
import { BACKEND_IDS, EVIDENCE_IDS } from "@/domain/types";
import { sha256Hex, timingSafeEqualHex } from "@/security/crypto";
import type { AdapterRegistry } from "./adapters/registry";
import type {
  InferenceBackendsResponse,
  InferenceHealthResponse,
  InferenceListenTarget,
} from "./types";

export interface InferenceServerOptions {
  registry: AdapterRegistry;
  authToken: string;
  listenTarget: InferenceListenTarget;
}

export interface InferenceServerHandle {
  start: () => Promise<{ listenTarget: InferenceListenTarget }>;
  close: () => Promise<void>;
}

const MAX_BODY_BYTES = 64 * 1024;

const InferenceSnippetSchema = z
  .object({
    id: z.enum(EVIDENCE_IDS),
    kind: z.enum(["wiki", "source"]),
    moduleAlias: z.string().min(1).max(64),
    title: z.string().min(1).max(200),
    excerpt: z.string().min(1).max(4096),
    hasConflictHint: z.boolean().optional(),
  })
  .strict();

const DiagnoseBodySchema = z
  .object({
    backendId: z.enum(BACKEND_IDS),
    projectId: z.string().min(1).max(64),
    destination: z.string().min(1).max(200),
    sanitizedQuestion: z.string().min(1).max(2000),
    allowedModuleAliases: z.array(z.string().min(1).max(64)).max(64),
    snippets: z.array(InferenceSnippetSchema).max(8),
    timeoutMs: z.number().int().positive().max(300_000).optional(),
  })
  .strict();

function sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload, "utf8"),
    "cache-control": "no-store",
  });
  res.end(payload);
}

function verifyInternalToken(
  headerValue: string | string[] | undefined,
  expectedHash: string,
): boolean {
  if (typeof headerValue !== "string" || headerValue.length === 0) {
    return false;
  }
  const actualHash = sha256Hex(headerValue);
  return timingSafeEqualHex(actualHash, expectedHash);
}

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        reject(new Error("payload_too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      try {
        const raw = Buffer.concat(chunks, total).toString("utf8");
        resolve(JSON.parse(raw) as unknown);
      } catch {
        reject(new Error("invalid_json"));
      }
    });

    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

export function createInferenceServer(opts: InferenceServerOptions): InferenceServerHandle {
  if (!opts.authToken || opts.authToken.trim().length === 0) {
    throw new Error("Inference server requires a non-empty authToken");
  }

  const expectedTokenHash = sha256Hex(opts.authToken);

  const server = http.createServer(async (req, res) => {
    try {
      if (!verifyInternalToken(req.headers["x-codelens-internal-token"], expectedTokenHash)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }

      const method = (req.method ?? "GET").toUpperCase();
      const urlPath = (req.url ?? "/").split("?")[0] ?? "/";

      if (method === "GET" && urlPath === "/health") {
        const health: InferenceHealthResponse = {
          status: "ok",
          service: "inference",
          backendCount: opts.registry.listIds().length,
        };
        sendJson(res, 200, health);
        return;
      }

      if (method === "GET" && urlPath === "/backends") {
        const backends = await opts.registry.probeAll();
        const body: InferenceBackendsResponse = { backends };
        sendJson(res, 200, body);
        return;
      }

      if (method === "POST" && urlPath === "/diagnose") {
        let rawBody: unknown;
        try {
          rawBody = await readJsonBody(req);
        } catch (err) {
          const msg = err instanceof Error ? err.message : "invalid_json";
          sendJson(res, msg === "payload_too_large" ? 413 : 400, { error: msg });
          return;
        }

        const parsed = DiagnoseBodySchema.safeParse(rawBody);
        if (!parsed.success) {
          const missingRoute = parsed.error.issues.some((i) =>
            ["backendId", "projectId", "destination"].includes(String(i.path[0])),
          );
          sendJson(res, missingRoute ? 503 : 400, {
            error: missingRoute ? "route_denied" : "invalid_request",
          });
          return;
        }

        const { backendId, ...diagnoseInput } = parsed.data;
        const result = await opts.registry.diagnose(backendId, diagnoseInput);
        if (!result.ok && result.errorCode === "route_denied") {
          sendJson(res, 503, { error: "route_denied" });
          return;
        }
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { error: "not_found" });
    } catch {
      if (!res.headersSent) {
        sendJson(res, 500, { error: "internal_error" });
      }
    }
  });

  let activeTarget: InferenceListenTarget | null = null;

  const start = async (): Promise<{ listenTarget: InferenceListenTarget }> => {
    if (typeof opts.listenTarget === "string") {
      const socketPath = opts.listenTarget;
      fs.mkdirSync(path.dirname(socketPath), { recursive: true });
      if (fs.existsSync(socketPath)) {
        fs.unlinkSync(socketPath);
      }

      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, () => {
          server.off("error", reject);
          resolve();
        });
      });

      fs.chmodSync(socketPath, 0o600);
      activeTarget = socketPath;
      return { listenTarget: socketPath };
    }

    const { host, port } = opts.listenTarget;
    if (host !== "127.0.0.1") {
      throw new Error("Inference server TCP listener must bind strictly to 127.0.0.1");
    }

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    const addr = server.address();
    const boundPort = typeof addr === "object" && addr ? addr.port : port;
    activeTarget = { host: "127.0.0.1", port: boundPort };
    return { listenTarget: activeTarget };
  };

  const close = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    if (typeof activeTarget === "string" && fs.existsSync(activeTarget)) {
      try {
        fs.unlinkSync(activeTarget);
      } catch {
        // Ignore cleanup race
      }
    }
    activeTarget = null;
  };

  return { start, close };
}
