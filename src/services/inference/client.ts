import http from "node:http";
import type {
  AdapterDiagnoseResult,
  InferenceBackendsResponse,
  InferenceDiagnoseRequest,
  InferenceHealthResponse,
  InferenceListenTarget,
} from "./types";

export class InferenceClientError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message?: string) {
    super(message ?? `Inference IPC request failed (${statusCode}: ${code})`);
    this.name = "InferenceClientError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface InferenceClientOptions {
  target: InferenceListenTarget;
  authToken: string;
  timeoutMs?: number;
}

export class InferenceClient {
  private readonly target: InferenceListenTarget;
  private readonly authToken: string;
  private readonly timeoutMs: number;

  constructor(opts: InferenceClientOptions) {
    this.target = opts.target;
    this.authToken = opts.authToken;
    this.timeoutMs = opts.timeoutMs ?? 60_000;
  }

  private requestJson<T>(
    method: "GET" | "POST",
    reqPath: string,
    body?: unknown,
    timeout = this.timeoutMs,
  ): Promise<T> {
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
              timeout,
            }
          : {
              host: this.target.host,
              port: this.target.port,
              path: reqPath,
              method,
              headers,
              timeout,
            };

      const req = http.request(reqOpts, (res) => {
        const chunks: Buffer[] = [];
        const interrupted = () => reject(new InferenceClientError(503, "connection_error"));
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
            reject(new InferenceClientError(statusCode, "invalid_response"));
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
          reject(new InferenceClientError(statusCode, errCode));
        });
      });

      req.on("timeout", () => {
        req.destroy(new InferenceClientError(504, "timeout", "Inference IPC request timed out"));
      });

      req.on("error", (err) => {
        if (err instanceof InferenceClientError) {
          reject(err);
          return;
        }
        reject(new InferenceClientError(503, "connection_error", err.message));
      });

      if (payload !== undefined) {
        req.write(payload);
      }
      req.end();
    });
  }

  health(): Promise<InferenceHealthResponse> {
    return this.requestJson<InferenceHealthResponse>("GET", "/health");
  }

  listBackends(): Promise<InferenceBackendsResponse> {
    return this.requestJson<InferenceBackendsResponse>("GET", "/backends");
  }

  diagnose(req: InferenceDiagnoseRequest): Promise<AdapterDiagnoseResult> {
    return this.requestJson<AdapterDiagnoseResult>(
      "POST",
      "/diagnose",
      req,
      req.timeoutMs && Number.isInteger(req.timeoutMs) && req.timeoutMs > 0
        ? Math.min(req.timeoutMs, 300_000) + 15_000
        : this.timeoutMs,
    );
  }
}

export function createInferenceClient(opts: InferenceClientOptions): InferenceClient {
  return new InferenceClient(opts);
}
