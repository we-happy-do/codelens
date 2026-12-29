import type { ModelDiagnosisOutput } from "@/domain/diagnosis";
import type { BackendId, EvidenceId, EvidenceKind } from "@/domain/types";

export interface InferenceSnippet {
  id: EvidenceId;
  kind: EvidenceKind;
  moduleAlias: string;
  title: string;
  excerpt: string;
  hasConflictHint?: boolean;
}

export interface AdapterDiagnoseInput {
  destination: string;
  projectId: string;
  sanitizedQuestion: string;
  allowedModuleAliases: string[];
  snippets: InferenceSnippet[];
  timeoutMs?: number;
}

export type AdapterErrorCode =
  | "backend_unavailable"
  | "route_denied"
  | "timeout"
  | "invalid_model_output"
  | "isolation_failed"
  | "capability_unsupported";

export type AdapterDiagnoseResult =
  | {
      ok: true;
      backendId: BackendId;
      output: ModelDiagnosisOutput;
      durationMs: number;
    }
  | {
      ok: false;
      backendId: BackendId;
      status: "backend_unavailable" | "insufficient_evidence";
      errorCode: AdapterErrorCode;
      durationMs: number;
    };

export interface AdapterProbeResult {
  backendId: BackendId;
  displayName: string;
  available: boolean;
  version: string | null;
  binaryPath: string;
  isolationVerified: boolean;
  reason?: string;
  checkedAt: string;
}

export interface InferenceAdapter {
  readonly id: BackendId;
  readonly displayName: string;
  probe(): Promise<AdapterProbeResult>;
  diagnose(req: AdapterDiagnoseInput): Promise<AdapterDiagnoseResult>;
}

export interface AdapterBackendConfig {
  id: BackendId;
  displayName: string;
  binaryPath: string;
  defaultDestination?: string;
  route?: { backendId: BackendId; projectIds: string[]; destination: string; socketPath: string };
  timeoutMs: number;
  authEnvVarNames?: string[];
}

export interface InferenceRuntimeConfig {
  backends: AdapterBackendConfig[];
  isolationVerified?: boolean;
  forbiddenProbePaths?: string[];
  probeTimeoutMs?: number;
}

export interface AdapterRuntimeOptions {
  isolationVerified?: boolean;
  forbiddenProbePaths?: readonly string[];
  probeTimeoutMs: number;
}

export type InferenceListenTarget = string | { host: "127.0.0.1"; port: number };

export interface InferenceHealthResponse {
  status: "ok";
  service: "inference";
  backendCount: number;
}

export interface InferenceBackendsResponse {
  backends: AdapterProbeResult[];
}

export interface InferenceDiagnoseRequest extends AdapterDiagnoseInput {
  backendId: BackendId;
}
