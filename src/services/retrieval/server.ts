import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { z } from "zod";
import type { ApprovedDestination, BackendId, DeployerPolicy } from "@/domain/types";
import { sha256Hex, timingSafeEqualHex } from "@/security/crypto";
import type { FileOpenAuditEvent } from "@/security/fd-confined-fs";
import { retrieveProjectEvidence } from "./retriever";

export type RetrievalListenTarget = string | { host: "127.0.0.1"; port: number };

export interface PublicProjectMetadata {
  id: string;
  displayName: string;
  allowedBackendIds: BackendId[];
  allowedDestinations: ApprovedDestination[];
  allowSnippetTransmission: boolean;
  publicModules: string[];
}

export interface PublicBackendMetadata {
  id: BackendId;
  displayName: string;
  defaultDestination: string;
  timeoutMs: number;
}

export interface RetrievalMetadataResponse {
  projects: PublicProjectMetadata[];
  backends: PublicBackendMetadata[];
}

export interface RetrievalHealthResponse {
  status: "ok";
  service: "retrieval";
  projectCount: number;
}

export interface RetrievalServerOptions {
  policy: DeployerPolicy;
  authToken: string;
  hashSecret: string;
  listenTarget: RetrievalListenTarget;
  auditHook?: (e: FileOpenAuditEvent) => void;
}

export interface RetrievalServerHandle {
  start: () => Promise<{ listenTarget: RetrievalListenTarget }>;
  close: () => Promise<void>;
}

const MAX_BODY_BYTES = 64 * 1024;

const RetrieveBodySchema = z
  .object({
    projectId: z.string().min(1).max(64),
    sanitizedQuestion: z.string().min(1).max(2000),
    tokens: z.array(z.string().min(1).max(64)).max(128).optional(),
    maxCandidateFiles: z.number().int().positive().max(200).optional(),
    maxTotalReadBytes: z
      .number()
      .int()
      .positive()
      .max(8 * 1024 * 1024)
      .optional(),
    maxSnippets: z.number().int().positive().max(8).optional(),
    maxSnippetTotalBytes: z
      .number()
      .int()
      .positive()
      .max(12 * 1024)
      .optional(),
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

export function buildPublicMetadata(policy: DeployerPolicy): RetrievalMetadataResponse {
  return {
    projects: policy.projects.map((p) => ({
      id: p.id,
      displayName: p.displayName,
      allowedBackendIds: [...p.allowedBackends],
      allowedDestinations: p.transmissionPolicy.approvedDestinations.map((d) => ({
        backendId: d.backendId,
        destination: d.destination,
        allowSnippetTransmission: d.allowSnippetTransmission,
      })),
      allowSnippetTransmission: p.transmissionPolicy.allowSnippetTransmission,
      publicModules: p.moduleAliases.map((m) => m.alias),
    })),
    backends: policy.backends.map((b) => ({
      id: b.id,
      displayName: b.displayName,
      defaultDestination: b.defaultDestination,
      timeoutMs: b.timeoutMs,
    })),
  };
}

export function createRetrievalServer(opts: RetrievalServerOptions): RetrievalServerHandle {
  if (!opts.authToken || opts.authToken.trim().length === 0) {
    throw new Error("Retrieval server requires a non-empty authToken");
  }
  if (!opts.hashSecret || opts.hashSecret.trim().length === 0) {
    throw new Error("Retrieval server requires a non-empty hashSecret");
  }

  const expectedTokenHash = sha256Hex(opts.authToken);
  const publicMetadata = buildPublicMetadata(opts.policy);
  const allowedProjectIds = new Set(opts.policy.projects.map((p) => p.id));

  const server = http.createServer(async (req, res) => {
    try {
      if (!verifyInternalToken(req.headers["x-codelens-internal-token"], expectedTokenHash)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }

      const method = (req.method ?? "GET").toUpperCase();
      const urlPath = (req.url ?? "/").split("?")[0] ?? "/";

      if (method === "GET" && urlPath === "/health") {
        const health: RetrievalHealthResponse = {
          status: "ok",
          service: "retrieval",
          projectCount: opts.policy.projects.length,
        };
        sendJson(res, 200, health);
        return;
      }

      if (method === "GET" && urlPath === "/metadata") {
        sendJson(res, 200, publicMetadata);
        return;
      }

      if (method === "POST" && urlPath === "/retrieve") {
        let rawBody: unknown;
        try {
          rawBody = await readJsonBody(req);
        } catch (err) {
          const msg = err instanceof Error ? err.message : "invalid_json";
          sendJson(res, msg === "payload_too_large" ? 413 : 400, { error: msg });
          return;
        }

        const parsed = RetrieveBodySchema.safeParse(rawBody);
        if (!parsed.success) {
          sendJson(res, 400, { error: "invalid_request" });
          return;
        }

        if (!allowedProjectIds.has(parsed.data.projectId)) {
          sendJson(res, 403, { error: "project_forbidden" });
          return;
        }

        const result = retrieveProjectEvidence(opts.policy, parsed.data, {
          auditHook: opts.auditHook,
          hashSecret: opts.hashSecret,
        });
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

  let activeTarget: RetrievalListenTarget | null = null;

  const start = async (): Promise<{ listenTarget: RetrievalListenTarget }> => {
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
      throw new Error("Retrieval server TCP listener must bind strictly to 127.0.0.1");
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
