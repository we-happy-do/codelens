import type { BackendId } from "@/domain/types";
import type {
  AdapterBackendConfig,
  AdapterDiagnoseInput,
  AdapterDiagnoseResult,
  AdapterProbeResult,
  AdapterRuntimeOptions,
  InferenceAdapter,
  InferenceRuntimeConfig,
} from "../types";
import { createAgyAdapter } from "./agy";
import { createCodexAdapter } from "./codex";
import { createOpenCodeAdapter } from "./opencode";

const DEFAULT_PROBE_TIMEOUT_MS = 5_000;

export interface AdapterRegistry {
  get(id: BackendId): InferenceAdapter | undefined;
  listIds(): BackendId[];
  probeAll(): Promise<AdapterProbeResult[]>;
  diagnose(backendId: BackendId, input: AdapterDiagnoseInput): Promise<AdapterDiagnoseResult>;
}

function buildAdapter(
  backend: AdapterBackendConfig,
  runtimeOpts: AdapterRuntimeOptions,
): InferenceAdapter {
  switch (backend.id) {
    case "opencode":
      return createOpenCodeAdapter(backend, runtimeOpts);
    case "agy":
      return createAgyAdapter(backend, runtimeOpts);
    case "codex":
      return createCodexAdapter(backend, runtimeOpts);
  }
}

export function createAdapterRegistry(cfg: InferenceRuntimeConfig): AdapterRegistry {
  const runtimeOpts: AdapterRuntimeOptions = {
    isolationVerified: cfg.isolationVerified,
    forbiddenProbePaths: cfg.forbiddenProbePaths,
    probeTimeoutMs: cfg.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
  };

  const adapters = new Map<BackendId, InferenceAdapter>();
  for (const backend of cfg.backends) {
    if (adapters.has(backend.id)) {
      throw new Error(`Duplicate inference backend configured: ${backend.id}`);
    }
    adapters.set(backend.id, buildAdapter(backend, runtimeOpts));
  }

  return {
    get(id: BackendId): InferenceAdapter | undefined {
      return adapters.get(id);
    },

    listIds(): BackendId[] {
      return Array.from(adapters.keys());
    },

    async probeAll(): Promise<AdapterProbeResult[]> {
      const results: AdapterProbeResult[] = [];
      for (const adapter of adapters.values()) {
        results.push(await adapter.probe());
      }
      return results;
    },

    async diagnose(
      backendId: BackendId,
      input: AdapterDiagnoseInput,
    ): Promise<AdapterDiagnoseResult> {
      const adapter = adapters.get(backendId);
      if (!adapter) {
        // Strictly fail closed — NEVER silently fall back to another backend
        return {
          ok: false,
          backendId,
          status: "backend_unavailable",
          errorCode: "backend_unavailable",
          durationMs: 0,
        };
      }
      return adapter.diagnose(input);
    },
  };
}
