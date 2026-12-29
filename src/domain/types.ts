export const BACKEND_IDS = ["opencode", "agy", "codex"] as const;
export type BackendId = (typeof BACKEND_IDS)[number];

export const DIAGNOSIS_STATUSES = [
  "retrieving",
  "analyzing",
  "completed",
  "insufficient_evidence",
  "permission_denied",
  "quota_exceeded",
  "backend_unavailable",
] as const;
export type DiagnosisStatus = (typeof DIAGNOSIS_STATUSES)[number];

export const EVIDENCE_IDS = [
  "EV-1",
  "EV-2",
  "EV-3",
  "EV-4",
  "EV-5",
  "EV-6",
  "EV-7",
  "EV-8",
] as const;
export type EvidenceId = (typeof EVIDENCE_IDS)[number];

export type EvidenceKind = "wiki" | "source";
export type DiagnosisOutcome = "likely_cause" | "insufficient_evidence" | "conflicting_evidence";
export type ConfidenceLevel = "high" | "medium" | "low";

export type AbuseReason =
  "prompt_injection" | "verbatim_extraction" | "secret_fishing" | "path_traversal_probe";

export interface PublicModuleConfig {
  alias: string;
  pathPrefixes: string[];
}

export interface ApprovedDestination {
  backendId: BackendId;
  destination: string;
  allowSnippetTransmission: boolean;
}

export interface TransmissionPolicy {
  allowSnippetTransmission: boolean;
  approvedDestinations: ApprovedDestination[];
}

export interface BackendPolicy {
  id: BackendId;
  displayName: string;
  binaryPath: string;
  defaultDestination: string;
  timeoutMs: number;
}

export interface DeployerProjectPolicy {
  id: string;
  displayName: string;
  roots: string[];
  allowedBackends: BackendId[];
  transmissionPolicy: TransmissionPolicy;
  moduleAliases: PublicModuleConfig[];
  extraSafeTextExtensions: string[];
}

export interface DeployerPolicy {
  schemaVersion: 1;
  allowedExtensions: string[];
  extraSafeTextExtensions: string[];
  backends: BackendPolicy[];
  projects: DeployerProjectPolicy[];
}

export interface RootFsProbe {
  exists: boolean;
  isDirectory: boolean;
  isSymlink: boolean;
  realPath?: string;
  error?: string;
}

export interface IssuedEvidenceItem {
  id: EvidenceId;
  kind: EvidenceKind;
  moduleAlias: string;
  hasConflictHint?: boolean;
}

export interface RenderContext {
  projectId: string;
  allowedModuleAliases: readonly string[];
  issuedEvidenceMap: Readonly<Partial<Record<EvidenceId, IssuedEvidenceItem>>>;
  forbiddenMarkers?: readonly string[];
}
