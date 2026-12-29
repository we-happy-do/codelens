import http from "node:http";
import type {
  RetrievalRequest,
  RetrievalResponse,
  RetrievalStats,
  SanitizedEvidenceSnippet,
} from "./retriever";
import type {
  PublicBackendMetadata,
  PublicProjectMetadata,
  RetrievalHealthResponse,
  RetrievalListenTarget,
  RetrievalMetadataResponse,
} from "./server";

export type {
  PublicBackendMetadata,
  PublicProjectMetadata,
  RetrievalHealthResponse,
  RetrievalListenTarget,
  RetrievalMetadataResponse,
  RetrievalRequest,
  RetrievalResponse,
  RetrievalStats,
  SanitizedEvidenceSnippet,
};

export class RetrievalClientError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message?: string) {
    super(message ?? `Retrieval IPC request failed (${statusCode}: ${code})`);
    this.name = "RetrievalClientError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface RetrievalClientOptions {
  target: RetrievalListenTarget;
  authToken: string;
  timeoutMs?: number;
}

export class RetrievalClient {
  private readonly target: RetrievalListenTarget;
  private readonly authToken: string;
  private readonly timeoutMs: number;

  constructor(opts: RetrievalClientOptions) {
    this.target = opts.target;
    this.authToken = opts.authToken;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  private requestJson<T>(method: "GET" | "POST", reqPath: string, body?: unknown): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const payload = body !== undefined ? JSON.stringify(body) : undefined;
      const headers: Record<string, string | number> = {
        "x-codelens-internal-token": this.authToken,
        accept: "application/json",
      };
      if (payload !== undefined) {
        headers["content-type"] = "application/json; charset=utf-8";
        headers["content-length"] = Buffer.byteLength(payload, "utf8");
      }

      const reqOpts: http.RequestOptions =
        typeof this.target === "string"
          ? {
              socketPath: this.target,
              path: reqPath,
              method,
              headers,
              timeout: this.timeoutMs,
            }
          : {
              host: this.target.host,
              port: this.target.port,
              path: reqPath,
              method,
              headers,
              timeout: this.timeoutMs,
            };

      const req = http.request(reqOpts, (res) => {
        const chunks: Buffer[] = [];
        const interrupted = () => reject(new RetrievalClientError(503, "connection_error"));
        res.once("error", interrupted);
        res.once("close", () => {
          if (!res.complete) interrupted();
        });
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const statusCode = res.statusCode ?? 500;
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: unknown = null;
          try {
            parsed = text.length > 0 ? (JSON.parse(text) as unknown) : null;
          } catch {
            reject(new RetrievalClientError(statusCode, "invalid_response"));
            return;
          }

          if (statusCode >= 200 && statusCode < 300) {
            resolve(parsed as T);
            return;
          }

          const errCode =
            parsed && typeof parsed === "object" && "error" in parsed
              ? String((parsed as { error: unknown }).error)
              : "request_failed";
          reject(new RetrievalClientError(statusCode, errCode));
        });
      });

      req.on("timeout", () => {
        req.destroy(new RetrievalClientError(504, "timeout", "Retrieval IPC request timed out"));
      });

      req.on("error", (err) => {
        if (err instanceof RetrievalClientError) {
          reject(err);
          return;
        }
        reject(new RetrievalClientError(503, "connection_error", err.message));
      });

      if (payload !== undefined) {
        req.write(payload);
      }
      req.end();
    });
  }

  health(): Promise<RetrievalHealthResponse> {
    return this.requestJson<RetrievalHealthResponse>("GET", "/health");
  }

  metadata(): Promise<RetrievalMetadataResponse> {
    return this.requestJson<RetrievalMetadataResponse>("GET", "/metadata");
  }

  retrieve(req: RetrievalRequest): Promise<RetrievalResponse> {
    return this.requestJson<RetrievalResponse>("POST", "/retrieve", req);
  }
}

export function createRetrievalClient(opts: RetrievalClientOptions): RetrievalClient {
  return new RetrievalClient(opts);
}
