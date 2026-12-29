import type { Pool } from "pg";
import { createDbPool } from "@/data/pool";
import { createInferenceClient, type InferenceClient } from "@/services/inference/client";
import type { InferenceListenTarget } from "@/services/inference/types";
import {
  createRetrievalClient,
  type RetrievalClient,
  type RetrievalListenTarget,
  type RetrievalMetadataResponse,
} from "@/services/retrieval/client";

export interface WebConfig {
  databaseUrl: string;
  retrievalTarget: RetrievalListenTarget;
  inferenceTarget: InferenceListenTarget;
  retrievalAuthToken: string;
  inferenceAuthToken: string;
  cookieName: string;
  cookieSecure: boolean;
  sessionTtlMs: number;
  fingerprintSalt: string;
  allowedOrigins: string[];
}

export interface WebDeps {
  pool: Pool;
  retrievalClient: RetrievalClient;
  inferenceClient: InferenceClient;
  config: WebConfig;
  getPublicMetadata: (forceRefresh?: boolean) => Promise<RetrievalMetadataResponse>;
}

const DEFAULT_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const METADATA_CACHE_TTL_MS = 5_000;

export function parseListenTargetFromUrl(raw: string): RetrievalListenTarget {
  const trimmed = raw.trim();
  if (trimmed.startsWith("unix:")) {
    const socketPath = trimmed.slice("unix:".length).trim();
    if (!socketPath.startsWith("/")) {
      throw new Error("Unix socket target must be an absolute path");
    }
    return socketPath;
  }
  if (trimmed.startsWith("/")) {
    return trimmed;
  }

  const parsed = new URL(trimmed);
  if (parsed.protocol !== "http:") {
    throw new Error("Internal service URL must use http://127.0.0.1 or unix socket");
  }
  if (parsed.hostname !== "127.0.0.1") {
    throw new Error("Internal service TCP target must bind strictly to 127.0.0.1");
  }
  const port = Number(parsed.port || "80");
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error("Invalid internal service port");
  }
  return { host: "127.0.0.1", port };
}

export function fingerprintSalt(env: NodeJS.ProcessEnv) {
  const value = env["CODELENS_FINGERPRINT_SALT"]?.trim();
  if (env.NODE_ENV === "production" && Buffer.byteLength(value ?? "") < 32)
    throw Error("CODELENS_FINGERPRINT_SALT requires 32 bytes");
  return value || "codelens-fp-v1";
}
export function loadWebConfigFromEnv(env: NodeJS.ProcessEnv = process.env): WebConfig {
  const databaseUrl = env["DATABASE_URL"]?.trim();
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required for CodeLens Web service");
  }

  const retrievalSocket = env["CODELENS_RETRIEVAL_SOCKET"]?.trim();
  const retrievalUrl = env["CODELENS_RETRIEVAL_URL"]?.trim();
  const retrievalTarget = retrievalSocket
    ? parseListenTargetFromUrl(retrievalSocket)
    : parseListenTargetFromUrl(retrievalUrl || "http://127.0.0.1:4101");

  const inferenceSocket = env["CODELENS_INFERENCE_SOCKET"]?.trim();
  const inferenceUrl = env["CODELENS_INFERENCE_URL"]?.trim();
  const inferenceTarget = inferenceSocket
    ? parseListenTargetFromUrl(inferenceSocket)
    : parseListenTargetFromUrl(inferenceUrl || "http://127.0.0.1:4102");

  const retrievalAuthToken =
    env["CODELENS_INTERNAL_AUTH_TOKEN"]?.trim() || env["CODELENS_INTERNAL_TOKEN"]?.trim() || "";
  if (!retrievalAuthToken) {
    throw new Error("CODELENS_INTERNAL_AUTH_TOKEN is required for CodeLens Web service");
  }

  const inferenceAuthToken =
    env["CODELENS_INFERENCE_AUTH_TOKEN"]?.trim() ||
    env["CODELENS_INTERNAL_AUTH_TOKEN"]?.trim() ||
    env["CODELENS_INTERNAL_TOKEN"]?.trim() ||
    "";
  if (!inferenceAuthToken) {
    throw new Error("CODELENS_INFERENCE_AUTH_TOKEN is required for CodeLens Web service");
  }

  const rawCookieSecure = env["CODELENS_COOKIE_SECURE"]?.trim().toLowerCase();
  const cookieSecure =
    rawCookieSecure === "true"
      ? true
      : rawCookieSecure === "false"
        ? false
        : env["NODE_ENV"] === "production";

  const rawTtl = env["CODELENS_SESSION_TTL_MS"]?.trim();
  const parsedTtl = rawTtl === undefined ? DEFAULT_SESSION_TTL_MS : Number(rawTtl);
  if (!Number.isSafeInteger(parsedTtl) || parsedTtl < 60000 || parsedTtl > 8.64e15 - Date.now())
    throw Error("Invalid CODELENS_SESSION_TTL_MS");
  const sessionTtlMs = parsedTtl;
  const allowedOrigins = (env["CODELENS_ALLOWED_ORIGINS"] ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter((o) => o.length > 0);

  return {
    databaseUrl,
    retrievalTarget,
    inferenceTarget,
    retrievalAuthToken,
    inferenceAuthToken,
    cookieName: "codelens_session",
    cookieSecure,
    sessionTtlMs,
    fingerprintSalt: fingerprintSalt(env),
    allowedOrigins,
  };
}

export function createWebDeps(input: {
  pool: Pool;
  retrievalClient: RetrievalClient;
  inferenceClient: InferenceClient;
  config: WebConfig;
}): WebDeps {
  let cachedMetadata: RetrievalMetadataResponse | null = null;
  let cachedAt = 0;

  const getPublicMetadata = async (forceRefresh = false): Promise<RetrievalMetadataResponse> => {
    const now = Date.now();
    if (!forceRefresh && cachedMetadata && now - cachedAt < METADATA_CACHE_TTL_MS) {
      return cachedMetadata;
    }
    const fresh = await input.retrievalClient.metadata();
    cachedMetadata = fresh;
    cachedAt = now;
    return fresh;
  };

  return {
    pool: input.pool,
    retrievalClient: input.retrievalClient,
    inferenceClient: input.inferenceClient,
    config: input.config,
    getPublicMetadata,
  };
}

const globalForWebDeps = globalThis as unknown as {
  __codelensWebDeps?: WebDeps | null;
  __codelensTestWebDeps?: WebDeps | null;
};

export function setWebDepsForTest(deps: WebDeps | null): void {
  globalForWebDeps.__codelensTestWebDeps = deps;
}

export function getWebDeps(): WebDeps {
  if (globalForWebDeps.__codelensTestWebDeps) {
    return globalForWebDeps.__codelensTestWebDeps;
  }
  if (!globalForWebDeps.__codelensWebDeps) {
    const config = loadWebConfigFromEnv();
    const pool = createDbPool(config.databaseUrl);
    const retrievalClient = createRetrievalClient({
      target: config.retrievalTarget,
      authToken: config.retrievalAuthToken,
    });
    const inferenceClient = createInferenceClient({
      target: config.inferenceTarget,
      authToken: config.inferenceAuthToken,
    });
    globalForWebDeps.__codelensWebDeps = createWebDeps({
      pool,
      retrievalClient,
      inferenceClient,
      config,
    });
  }
  return globalForWebDeps.__codelensWebDeps;
}
