import { recordAuditEvent } from "@/data/audit-repo";
import { getProjectSettings, isUserAuthorizedForProject } from "@/data/projects-repo";
import {
  chargeExtractionBudget,
  checkAndRecordSimilarityFingerprint,
  reserveRequestQuota,
} from "@/data/quota-repo";
import { findActiveSessionByTokenHash } from "@/data/sessions-repo";
import { findUserById } from "@/data/users-repo";
import {
  verifyAndRenderDiagnosis,
  type DiagnosisCategoryCode,
  type NextStepActionCode,
} from "@/domain/diagnosis";
import {
  assertNoLeakedArtifacts,
  computeQuestionFingerprint,
  detectAbusePatterns,
  sanitizeQuestion,
} from "@/domain/sanitization";
import type {
  BackendId,
  ConfidenceLevel,
  DiagnosisOutcome,
  DiagnosisStatus,
  EvidenceId,
  EvidenceKind,
  IssuedEvidenceItem,
} from "@/domain/types";
import type { AuthenticatedActor } from "./auth-service";
import type { WebDeps } from "./config";

export interface DiagnoseInput {
  projectId: string;
  question: string;
}

export interface DiagnoseApiResponse {
  status: DiagnosisStatus;
  outcome?: DiagnosisOutcome;
  confidence?: ConfidenceLevel;
  moduleAlias?: string | null;
  categoryCode?: DiagnosisCategoryCode | null;
  actionCode?: NextStepActionCode | null;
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

export interface DiagnoseExecutionResult {
  httpStatus: number;
  body: DiagnoseApiResponse;
}

async function getLiveProjectAccess(deps: WebDeps, actor: AuthenticatedActor, projectId: string) {
  const [session, user, settings, member] = await Promise.all([
    findActiveSessionByTokenHash(deps.pool, actor.tokenHash),
    findUserById(deps.pool, actor.user.id),
    getProjectSettings(deps.pool, projectId),
    isUserAuthorizedForProject(deps.pool, actor.user.id, projectId),
  ]);

  if (!session || session.id !== actor.sessionId || session.userId !== actor.user.id) {
    return { reason: "session_inactive" } as const;
  }
  if (user?.status !== "active") return { reason: "account_disabled" } as const;
  if (settings?.enabled === false) return { reason: "project_disabled" } as const;
  if (user.role !== "admin" && !member) return { reason: "membership_required" } as const;
  return { reason: null, settings } as const;
}

export async function executeDiagnosis(
  deps: WebDeps,
  actor: AuthenticatedActor,
  input: DiagnoseInput,
): Promise<DiagnoseExecutionResult> {
  const startedAt = Date.now();
  const requestedProjectId = typeof input.projectId === "string" ? input.projectId.trim() : "";
  const question = typeof input.question === "string" ? input.question.trim() : "";

  if (
    !requestedProjectId ||
    requestedProjectId.length > 64 ||
    !question ||
    question.length > 2000
  ) {
    return {
      httpStatus: 400,
      body: {
        status: "insufficient_evidence",
        reasonCode: "invalid_request",
        summary: "请求参数不完整或超出长度限制，请选择项目并输入有效问题描述。",
      },
    };
  }

  async function denyAccess(
    projectId: string | null,
    reasonCode: string,
  ): Promise<DiagnoseExecutionResult> {
    await recordAuditEvent(deps.pool, {
      actorUserId: actor.user.id,
      projectId,
      action: "diagnose",
      outcome: "permission_denied",
      reasonCode,
      durationMs: Date.now() - startedAt,
    });
    return {
      httpStatus: 403,
      body: {
        status: "permission_denied",
        reasonCode: "permission_denied",
        summary: "您当前无权访问该项目或项目已停用，请联系管理员核实权限。",
      },
    };
  }

  // Resolve the request against deployer policy before using its project ID in storage.
  let metadata;
  try {
    metadata = await deps.getPublicMetadata();
  } catch {
    await recordAuditEvent(deps.pool, {
      actorUserId: actor.user.id,
      projectId: null,
      action: "diagnose",
      outcome: "backend_unavailable",
      reasonCode: "retrieval_metadata_unavailable",
      durationMs: Date.now() - startedAt,
    });
    return {
      httpStatus: 503,
      body: {
        status: "backend_unavailable",
        reasonCode: "retrieval_metadata_unavailable",
        summary: "受控检索服务暂不可用，请稍后重试。",
      },
    };
  }

  const projectMeta = metadata.projects.find((p) => p.id === requestedProjectId);
  if (!projectMeta) return denyAccess(null, "project_not_found");
  const projectId = projectMeta.id;
  const access = await getLiveProjectAccess(deps, actor, projectId);
  if (access.reason !== null) return denyAccess(projectId, access.reason);
  const projectSettings = access.settings;

  // Step 2: Selected backend & destination approval check (fail closed, no auto-fallback)
  const selectedBackendId =
    projectSettings?.defaultBackendId ?? projectMeta.allowedBackendIds[0] ?? null;

  if (!selectedBackendId || !projectMeta.allowedBackendIds.includes(selectedBackendId)) {
    await recordAuditEvent(deps.pool, {
      actorUserId: actor.user.id,
      projectId,
      backendId: selectedBackendId,
      action: "diagnose",
      outcome: "backend_unavailable",
      reasonCode: "backend_not_allowed",
      durationMs: Date.now() - startedAt,
    });
    return {
      httpStatus: 503,
      body: {
        status: "backend_unavailable",
        reasonCode: "backend_not_allowed",
        ...(selectedBackendId ? { backendId: selectedBackendId } : {}),
        summary: "当前项目未配置受允许的模型后端，已中止本次定位。",
      },
    };
  }

  const backendMeta = metadata.backends.find((b) => b.id === selectedBackendId);
  const destinationApproved =
    projectMeta.allowSnippetTransmission === true &&
    backendMeta !== undefined &&
    projectMeta.allowedDestinations.some(
      (dest) =>
        dest.backendId === selectedBackendId &&
        dest.allowSnippetTransmission === true &&
        dest.destination === backendMeta.defaultDestination,
    );

  if (!destinationApproved) {
    await recordAuditEvent(deps.pool, {
      actorUserId: actor.user.id,
      projectId,
      backendId: selectedBackendId,
      action: "diagnose",
      outcome: "backend_unavailable",
      reasonCode: "destination_not_approved",
      durationMs: Date.now() - startedAt,
    });
    return {
      httpStatus: 503,
      body: {
        status: "backend_unavailable",
        reasonCode: "destination_not_approved",
        backendId: selectedBackendId,
        summary: "当前项目的模型后端未获批准接收脱敏摘要，已按默认拒绝策略中止本次定位。",
      },
    };
  }

  // Step 3: Abuse/prompt-injection & sequential similarity check
  const abuse = detectAbusePatterns(question);
  if (abuse.blocked) {
    await recordAuditEvent(deps.pool, {
      actorUserId: actor.user.id,
      projectId,
      backendId: selectedBackendId,
      action: "diagnose",
      outcome: "permission_denied",
      reasonCode: abuse.reason ?? "abuse_detected",
      durationMs: Date.now() - startedAt,
    });
    return {
      httpStatus: 400,
      body: {
        status: "permission_denied",
        reasonCode: abuse.reason ?? "abuse_detected",
        backendId: selectedBackendId,
        summary: "问题描述触发安全防护策略，请仅描述业务现象与预期行为后重试。",
      },
    };
  }

  const sanitized = sanitizeQuestion(question);
  if (sanitized.normalized.length === 0) {
    return {
      httpStatus: 400,
      body: {
        status: "insufficient_evidence",
        reasonCode: "empty_sanitized_question",
        backendId: selectedBackendId,
        summary: "问题描述缺少有效业务线索，请补充具体现象后重试。",
      },
    };
  }

  const fp = computeQuestionFingerprint(sanitized.normalized, deps.config.fingerprintSalt);
  const similarity = await checkAndRecordSimilarityFingerprint(deps.pool, {
    userId: actor.user.id,
    projectId,
    simhash64: fp.simhash64,
    shingleHashes: fp.shingleHashes,
  });
  if (similarity.blocked) {
    await recordAuditEvent(deps.pool, {
      actorUserId: actor.user.id,
      projectId,
      backendId: selectedBackendId,
      action: "diagnose",
      outcome: "quota_exceeded",
      reasonCode: "sequential_probe_detected",
      durationMs: Date.now() - startedAt,
    });
    return {
      httpStatus: 429,
      body: {
        status: "quota_exceeded",
        reasonCode: "sequential_probe_detected",
        backendId: selectedBackendId,
        summary: "短时间内检测到连续相似探测请求，已触发防提取保护，请稍后重试。",
      },
    };
  }

  // Step 4: Atomic request quota reservation BEFORE retrieval
  const quota = await reserveRequestQuota(deps.pool, {
    userId: actor.user.id,
    projectId,
  });
  if (!quota.allowed) {
    await recordAuditEvent(deps.pool, {
      actorUserId: actor.user.id,
      projectId,
      backendId: selectedBackendId,
      action: "diagnose",
      outcome: "quota_exceeded",
      reasonCode: quota.reason,
      durationMs: Date.now() - startedAt,
    });
    return {
      httpStatus: 429,
      body: {
        status: "quota_exceeded",
        reasonCode: quota.reason,
        backendId: selectedBackendId,
        summary: "当前请求已达到配额上限，请稍后再试。",
      },
    };
  }

  // Step 5: Retrieval IPC call
  let retrieval;
  try {
    retrieval = await deps.retrievalClient.retrieve({
      projectId,
      sanitizedQuestion: sanitized.normalized,
      tokens: sanitized.tokens,
    });
  } catch {
    await recordAuditEvent(deps.pool, {
      actorUserId: actor.user.id,
      projectId,
      backendId: selectedBackendId,
      action: "diagnose",
      outcome: "backend_unavailable",
      reasonCode: "retrieval_unavailable",
      durationMs: Date.now() - startedAt,
    });
    return {
      httpStatus: 503,
      body: {
        status: "backend_unavailable",
        reasonCode: "retrieval_unavailable",
        backendId: selectedBackendId,
        summary: "受控检索服务暂不可用，请稍后重试。",
      },
    };
  }

  // Step 6: If insufficient evidence, audit and return
  if (retrieval.status !== "ok" || retrieval.snippets.length === 0) {
    const access = await getLiveProjectAccess(deps, actor, projectId);
    if (access.reason !== null) return denyAccess(projectId, access.reason);
    await recordAuditEvent(deps.pool, {
      actorUserId: actor.user.id,
      projectId,
      backendId: selectedBackendId,
      action: "diagnose",
      outcome: "insufficient_evidence",
      reasonCode: retrieval.status,
      candidateFileCount: retrieval.stats.candidateFilesScanned,
      snippetCount: retrieval.stats.snippetsSelected,
      snippetBytes: retrieval.stats.snippetBytesTotal,
      durationMs: Date.now() - startedAt,
    });
    return {
      httpStatus: 200,
      body: {
        status: "insufficient_evidence",
        outcome: "insufficient_evidence",
        confidence: "low",
        moduleAlias: null,
        categoryCode: null,
        actionCode: null,
        evidenceIds: [],
        evidenceKinds: [],
        hasConflict: false,
        summary: "当前可用依据不足，暂无法确定明确根因，建议补充问题现象或核对相关业务规则",
        evidenceSummary: "暂无足够依据",
        nextStep: "补充问题发生场景与预期状态变化后再次定位",
        uncertaintyNotice: null,
        backendId: selectedBackendId,
      },
    };
  }

  // Step 7: Atomic extraction budget charge BEFORE inference
  const budget = await chargeExtractionBudget(deps.pool, {
    userId: actor.user.id,
    projectId,
    fileHashes: retrieval.touchedFileHashes,
    snippetBytes: retrieval.stats.snippetBytesTotal,
  });
  if (!budget.allowed) {
    await recordAuditEvent(deps.pool, {
      actorUserId: actor.user.id,
      projectId,
      backendId: selectedBackendId,
      action: "diagnose",
      outcome: "quota_exceeded",
      reasonCode: budget.reason,
      candidateFileCount: retrieval.stats.candidateFilesScanned,
      snippetCount: retrieval.stats.snippetsSelected,
      snippetBytes: retrieval.stats.snippetBytesTotal,
      durationMs: Date.now() - startedAt,
    });
    return {
      httpStatus: 429,
      body: {
        status: "quota_exceeded",
        reasonCode: budget.reason,
        backendId: selectedBackendId,
        summary: "24 小时累计提取预算已达上限，已中止本次分析。",
      },
    };
  }

  // Step 8: Inference IPC call (strictly selected backend, no auto-fallback)
  const beforeInference = await getLiveProjectAccess(deps, actor, projectId);
  if (beforeInference.reason !== null) return denyAccess(projectId, beforeInference.reason);
  if (
    (beforeInference.settings?.defaultBackendId ?? projectMeta.allowedBackendIds[0]) !==
    selectedBackendId
  ) {
    await recordAuditEvent(deps.pool, {
      actorUserId: actor.user.id,
      projectId,
      backendId: selectedBackendId,
      action: "diagnose",
      outcome: "backend_unavailable",
      reasonCode: "backend_changed",
      durationMs: Date.now() - startedAt,
    });
    return {
      httpStatus: 503,
      body: {
        status: "backend_unavailable",
        reasonCode: "backend_changed",
        summary: "项目后端已变更，请重新发起定位。",
      },
    };
  }
  let infResult;
  try {
    infResult = await deps.inferenceClient.diagnose({
      backendId: selectedBackendId,
      destination: backendMeta.defaultDestination,
      projectId,
      sanitizedQuestion: sanitized.normalized,
      allowedModuleAliases: projectMeta.publicModules,
      snippets: retrieval.snippets.map((s) => ({
        id: s.id,
        kind: s.kind,
        moduleAlias: s.moduleAlias,
        title: s.title,
        excerpt: s.excerpt,
        hasConflictHint: s.hasConflictHint,
      })),
      ...(backendMeta ? { timeoutMs: backendMeta.timeoutMs } : {}),
    });
  } catch {
    infResult = null;
  }

  const afterInference = await getLiveProjectAccess(deps, actor, projectId);
  if (afterInference.reason !== null) return denyAccess(projectId, afterInference.reason);

  if (!infResult) {
    await recordAuditEvent(deps.pool, {
      actorUserId: actor.user.id,
      projectId,
      backendId: selectedBackendId,
      action: "diagnose",
      outcome: "backend_unavailable",
      reasonCode: "inference_unavailable",
      candidateFileCount: retrieval.stats.candidateFilesScanned,
      snippetCount: retrieval.stats.snippetsSelected,
      snippetBytes: retrieval.stats.snippetBytesTotal,
      durationMs: Date.now() - startedAt,
    });
    return {
      httpStatus: 503,
      body: {
        status: "backend_unavailable",
        reasonCode: "inference_unavailable",
        backendId: selectedBackendId,
        summary: "模型推理后端当前不可用，未自动切换其他后端，请稍后重试。",
      },
    };
  }

  if (!infResult.ok) {
    const outcome =
      infResult.status === "insufficient_evidence"
        ? "insufficient_evidence"
        : "backend_unavailable";
    await recordAuditEvent(deps.pool, {
      actorUserId: actor.user.id,
      projectId,
      backendId: selectedBackendId,
      action: "diagnose",
      outcome,
      reasonCode: infResult.errorCode,
      candidateFileCount: retrieval.stats.candidateFilesScanned,
      snippetCount: retrieval.stats.snippetsSelected,
      snippetBytes: retrieval.stats.snippetBytesTotal,
      durationMs: Date.now() - startedAt,
    });

    if (outcome === "insufficient_evidence") {
      return {
        httpStatus: 200,
        body: {
          status: "insufficient_evidence",
          outcome: "insufficient_evidence",
          confidence: "low",
          moduleAlias: null,
          categoryCode: null,
          actionCode: null,
          evidenceIds: [],
          evidenceKinds: [],
          hasConflict: false,
          summary: "当前可用依据不足，暂无法确定明确根因，建议补充问题现象或核对相关业务规则",
          evidenceSummary: "暂无足够依据",
          nextStep: "补充问题发生场景与预期状态变化后再次定位",
          uncertaintyNotice: null,
          reasonCode: infResult.errorCode,
          backendId: selectedBackendId,
        },
      };
    }

    return {
      httpStatus: 503,
      body: {
        status: "backend_unavailable",
        reasonCode: infResult.errorCode,
        backendId: selectedBackendId,
        summary: "模型推理后端当前不可用或已超时，未自动切换其他后端，请稍后重试。",
      },
    };
  }

  // Step 9: Closed-template verification & rendering + leak assertion
  const issuedEvidenceMap: Partial<Record<EvidenceId, IssuedEvidenceItem>> = {};
  for (const s of retrieval.snippets) {
    issuedEvidenceMap[s.id] = {
      id: s.id,
      kind: s.kind,
      moduleAlias: s.moduleAlias,
      hasConflictHint: s.hasConflictHint,
    };
  }

  const report = verifyAndRenderDiagnosis(infResult.output, {
    projectId,
    allowedModuleAliases: projectMeta.publicModules,
    issuedEvidenceMap,
  });

  const leakCheck = assertNoLeakedArtifacts(report, []);
  const finalBody: DiagnoseApiResponse = leakCheck.clean
    ? {
        ...report,
        ...(report.rejectionReason ? { reasonCode: report.rejectionReason } : {}),
        backendId: selectedBackendId,
      }
    : {
        status: "insufficient_evidence",
        outcome: "insufficient_evidence",
        confidence: "low",
        moduleAlias: null,
        categoryCode: null,
        actionCode: null,
        evidenceIds: [],
        evidenceKinds: [],
        hasConflict: false,
        summary: "当前可用依据不足，暂无法确定明确根因，建议补充问题现象或核对相关业务规则",
        evidenceSummary: "暂无足够依据",
        nextStep: "补充问题发生场景与预期状态变化后再次定位",
        uncertaintyNotice: null,
        reasonCode: "leak_detected",
        backendId: selectedBackendId,
      };

  // Step 10: Sanitized audit event
  await recordAuditEvent(deps.pool, {
    actorUserId: actor.user.id,
    projectId,
    backendId: selectedBackendId,
    action: "diagnose",
    outcome: finalBody.status,
    reasonCode: finalBody.reasonCode ?? null,
    candidateFileCount: retrieval.stats.candidateFilesScanned,
    snippetCount: retrieval.stats.snippetsSelected,
    snippetBytes: retrieval.stats.snippetBytesTotal,
    durationMs: Date.now() - startedAt,
  });

  return {
    httpStatus: 200,
    body: finalBody,
  };
}
