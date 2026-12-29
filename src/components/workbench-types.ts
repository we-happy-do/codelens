import type {
  ApprovedDestination,
  BackendId,
  ConfidenceLevel,
  DiagnosisOutcome,
  DiagnosisStatus,
  EvidenceId,
  EvidenceKind,
} from "@/domain/types";

export interface AuthUser {
  id: string;
  username: string;
  role: "admin" | "member";
  status: "active" | "disabled";
  createdAt: string;
  updatedAt: string;
}

export interface AuthMeResponse {
  user: AuthUser;
  csrfToken: string;
}

export interface UserProjectItem {
  id: string;
  displayName: string;
  selectedBackendId: BackendId;
  allowedBackendIds: BackendId[];
  allowSnippetTransmission: boolean;
  publicModules: string[];
  enabled: boolean;
}

export interface AdminProjectItem extends UserProjectItem {
  allowedDestinations: ApprovedDestination[];
  memberUserIds: string[];
}

export interface AdminBackendItem {
  id: BackendId;
  displayName: string;
  defaultDestination: string;
  timeoutMs: number;
  available: boolean;
  version: string | null;
  isolationVerified: boolean;
  reason?: string;
  checkedAt: string | null;
}

export interface AuditEventItem {
  id: string;
  createdAt: string;
  actorUserId: string | null;
  projectId: string | null;
  action: string;
  backendId: BackendId | null;
  outcome: string;
  reasonCode: string | null;
  candidateFileCount: number | null;
  snippetCount: number | null;
  snippetBytes: number | null;
  durationMs: number | null;
}

export interface DiagnoseResponse {
  status: DiagnosisStatus;
  outcome?: DiagnosisOutcome;
  confidence?: ConfidenceLevel;
  moduleAlias?: string | null;
  categoryCode?: string | null;
  actionCode?: string | null;
  evidenceIds?: EvidenceId[];
  evidenceKinds?: EvidenceKind[];
  hasConflict?: boolean;
  summary: string;
  evidenceSummary?: string;
  nextStep?: string;
  uncertaintyNotice?: string | null;
  reasonCode?: string;
  backendId?: BackendId;
}

export const DIAGNOSIS_STATUS_LABELS: Record<DiagnosisStatus, string> = {
  retrieving: "检索中",
  analyzing: "分析中",
  completed: "成功",
  insufficient_evidence: "证据不足",
  permission_denied: "权限不足",
  quota_exceeded: "额度耗尽",
  backend_unavailable: "后端不可用",
};

export const CONFIDENCE_LABELS: Record<ConfidenceLevel, string> = {
  high: "高置信度",
  medium: "中置信度",
  low: "低置信度",
};

export const BACKEND_DISPLAY_LABELS: Record<BackendId, string> = {
  opencode: "OpenCode",
  agy: "AGY",
  codex: "Codex",
};

export const OUTCOME_LABELS: Record<string, string> = {
  ok: "成功",
  completed: "成功",
  insufficient_evidence: "证据不足",
  permission_denied: "权限不足",
  quota_exceeded: "额度耗尽",
  backend_unavailable: "后端不可用",
  denied: "已拒绝",
};

export async function apiFetchJson<T>(
  url: string,
  options?: {
    method?: "GET" | "POST" | "PATCH" | "DELETE";
    csrfToken?: string;
    body?: unknown;
  },
): Promise<{ ok: boolean; status: number; data: T }> {
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (options?.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (options?.csrfToken) {
    headers["X-CSRF-Token"] = options.csrfToken;
  }

  const res = await fetch(url, {
    method: options?.method ?? "GET",
    credentials: "same-origin",
    headers,
    ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });

  let data: T;
  try {
    data = (await res.json()) as T;
  } catch {
    data = {} as T;
  }

  return {
    ok: res.ok,
    status: res.status,
    data,
  };
}
