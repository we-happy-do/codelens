import { RouteSchema } from "@/services/inference/route";
import fs from "node:fs";
import { z } from "zod";
import { BACKEND_IDS } from "@/domain/types";
import { createAdapterRegistry } from "@/services/inference/adapters/registry";
import { createInferenceServer } from "@/services/inference/server";
import type { AdapterBackendConfig, InferenceListenTarget } from "@/services/inference/types";

const BackendConfigItemSchema = z.object({
  id: z.enum(BACKEND_IDS),
  displayName: z.string().trim().min(1).max(80),
  binaryPath: z.string().trim().min(1).max(512),
  route: RouteSchema.optional(),
  defaultDestination: z.string().trim().min(1).max(200),
  timeoutMs: z.number().int().min(1000).max(300_000),
  authEnvVarNames: z.array(z.string().trim().min(1)).optional(),
});

const InferencePolicyFileSchema = z.object({
  schemaVersion: z.literal(1),
  backends: z.array(BackendConfigItemSchema).min(1),
});

const AdapterConfigArraySchema = z.array(BackendConfigItemSchema).min(1);

function resolveListenTarget(): InferenceListenTarget {
  const socketPath = process.env["CODELENS_INFERENCE_SOCKET"]?.trim();
  if (socketPath) {
    return socketPath;
  }
  const rawPort = process.env["CODELENS_INFERENCE_PORT"]?.trim() || "4102";
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid CODELENS_INFERENCE_PORT: "${rawPort}"`);
  }
  return { host: "127.0.0.1", port };
}

function loadBackendConfigs(): AdapterBackendConfig[] {
  const defaultAuthEnvVarNames = (process.env["CODELENS_ADAPTER_AUTH_ENV_VARS"] ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter((v) => v.length > 0);

  const inlineJson = process.env["CODELENS_ADAPTER_CONFIG_JSON"]?.trim();
  if (inlineJson) {
    const raw = JSON.parse(inlineJson) as unknown;
    const parsed = AdapterConfigArraySchema.parse(raw);
    return parsed.map((b) => ({
      ...b,
      authEnvVarNames: b.authEnvVarNames ?? defaultAuthEnvVarNames,
    }));
  }

  const configPath = process.env["CODELENS_ADAPTER_CONFIG_PATH"]?.trim();
  if (!configPath) {
    throw new Error(
      "CODELENS_ADAPTER_CONFIG_JSON or CODELENS_ADAPTER_CONFIG_PATH is required to start the inference server",
    );
  }

  const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as unknown;
  const parsed = InferencePolicyFileSchema.parse(raw);

  return parsed.backends.map((b) => ({
    id: b.id,
    displayName: b.displayName,
    binaryPath: b.binaryPath,
    defaultDestination: b.defaultDestination,
    route: b.route,
    timeoutMs: b.timeoutMs,
    authEnvVarNames: b.authEnvVarNames ?? defaultAuthEnvVarNames,
  }));
}

async function main(): Promise<void> {
  const authToken =
    process.env["CODELENS_INFERENCE_AUTH_TOKEN"]?.trim() ||
    process.env["CODELENS_INTERNAL_TOKEN"]?.trim();
  if (!authToken) {
    throw new Error(
      "CODELENS_INFERENCE_AUTH_TOKEN (or CODELENS_INTERNAL_TOKEN) is required to start the inference server",
    );
  }

  const forbiddenProbePaths = (process.env["CODELENS_FORBIDDEN_PROBE_PATHS"] ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter((v) => v.length > 0);

  const isolationVerifiedEnv = process.env["CODELENS_ISOLATION_VERIFIED"]?.trim().toLowerCase();
  const isolationVerified =
    isolationVerifiedEnv === "true" ? true : isolationVerifiedEnv === "false" ? false : undefined;

  const backends = loadBackendConfigs();
  for (const b of backends)
    if (!b.route || b.route.backendId !== b.id || b.route.destination !== b.defaultDestination)
      process.stderr.write("[inference] route disabled: " + b.id + "\n");
  const registry = createAdapterRegistry({
    backends,
    forbiddenProbePaths,
    isolationVerified,
  });

  const listenTarget = resolveListenTarget();
  const server = createInferenceServer({
    registry,
    authToken,
    listenTarget,
  });

  const started = await server.start();
  const targetDesc =
    typeof started.listenTarget === "string"
      ? `unix:${started.listenTarget}`
      : `http://${started.listenTarget.host}:${started.listenTarget.port}`;

  process.stdout.write(
    `[codelens-inference] listening on ${targetDesc} (backends=${backends.length})\n`,
  );

  const shutdown = async (): Promise<void> => {
    await server.close();
    process.exit(0);
  };

  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  process.stderr.write(
    `[codelens-inference] fatal startup error: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
