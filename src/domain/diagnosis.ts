import { z } from "zod";
import { assertNoLeakedArtifacts } from "./sanitization";
import {
  EVIDENCE_IDS,
  type ConfidenceLevel,
  type DiagnosisOutcome,
  type EvidenceId,
  type EvidenceKind,
  type IssuedEvidenceItem,
  type RenderContext,
} from "./types";

export const DIAGNOSIS_CATEGORY_TEMPLATES = {
  recalculation_not_triggered: "可能未触发重算",
  state_transition_missing: "可能缺少状态流转分支",
  event_dispatch_skipped: "可能未发出预期事件",
  event_listener_unregistered: "可能未注册对应的事件监听",
  cache_invalidation_missing: "可能缺少缓存失效或刷新逻辑",
  async_race_condition: "可能存在异步并发时序竞争",
  filter_condition_mismatch: "可能存在过滤条件与规则不一致",
  permission_check_mismatch: "可能存在权限校验范围不一致",
  quota_or_limit_guard_triggered: "可能命中了配额或限流保护阈值",
  validation_rule_mismatch: "可能存在参数或业务校验规则偏差",
  idempotency_conflict: "可能存在幂等去重键冲突或重复吞并",
  retry_or_timeout_exhausted: "可能因超时或重试上限导致流程中断",
  data_aggregation_drift: "可能存在汇总统计口径偏差",
  transaction_rollback_or_partial_write: "可能存在事务回滚或部分写入未提交",
  config_default_override: "可能受默认配置或开关覆盖影响",
  dependency_contract_mismatch: "可能存在上下游契约字段语义不一致",
} as const;

export type DiagnosisCategoryCode = keyof typeof DIAGNOSIS_CATEGORY_TEMPLATES;

export const NEXT_STEP_ACTION_TEMPLATES = {
  verify_state_change_events: "核对状态变更事件",
  check_trigger_conditions: "检查重算或任务触发条件",
  review_event_subscription: "确认事件订阅与消费者绑定关系",
  inspect_cache_refresh_flow: "核查缓存失效与数据刷新时机",
  check_concurrency_locking: "检查并发写入顺序与原子锁约束",
  compare_rule_and_implementation: "对照规则文档与业务分支实现",
  verify_permission_membership: "核实角色权限与项目成员状态",
  review_quota_thresholds: "核对配额阈值与窗口统计规则",
  validate_input_boundaries: "检查输入边界条件与校验逻辑",
  audit_idempotency_keys: "核对幂等键生成策略与冲突处理",
  inspect_timeout_and_retry_policy: "排查超时配置与重试退避策略",
  reconcile_aggregation_metrics: "核对汇总口径与指标计算逻辑",
  check_transaction_boundaries: "检查数据库事务边界与异常处理",
  confirm_feature_flags_and_defaults: "确认运行开关与默认配置项",
} as const;

export type NextStepActionCode = keyof typeof NEXT_STEP_ACTION_TEMPLATES;

const DIAGNOSIS_CATEGORY_CODES = Object.keys(DIAGNOSIS_CATEGORY_TEMPLATES) as [
  DiagnosisCategoryCode,
  ...DiagnosisCategoryCode[],
];

const NEXT_STEP_ACTION_CODES = Object.keys(NEXT_STEP_ACTION_TEMPLATES) as [
  NextStepActionCode,
  ...NextStepActionCode[],
];

export const ModelDiagnosisSchema = z
  .object({
    outcome: z.enum(["likely_cause", "insufficient_evidence", "conflicting_evidence"]),
    confidence: z.enum(["high", "medium", "low"]),
    moduleAlias: z.string().min(1).max(64).nullable(),
    categoryCode: z.enum(DIAGNOSIS_CATEGORY_CODES).nullable(),
    actionCode: z.enum(NEXT_STEP_ACTION_CODES).nullable(),
    evidenceIds: z.array(z.enum(EVIDENCE_IDS)).max(8),
    hasConflict: z.boolean().optional(),
  })
  .strict();

export type ModelDiagnosisOutput = z.infer<typeof ModelDiagnosisSchema>;

export type RejectionReason =
  | "invalid_model_output"
  | "forged_evidence_id"
  | "spoofed_module_alias"
  | "empty_evidence"
  | "leak_detected";

export interface SafeDiagnosisReport {
  status: "completed" | "insufficient_evidence";
  outcome: DiagnosisOutcome;
  confidence: ConfidenceLevel;
  moduleAlias: string | null;
  categoryCode: DiagnosisCategoryCode | null;
  actionCode: NextStepActionCode | null;
  evidenceIds: EvidenceId[];
  evidenceKinds: EvidenceKind[];
  hasConflict: boolean;
  summary: string;
  evidenceSummary: string;
  nextStep: string;
  uncertaintyNotice: string | null;
  rejectionReason?: RejectionReason;
}

const UNCERTAINTY_CONFLICT_NOTICE =
  "规则文档与实现线索存在冲突，当前结论存在不确定性，建议优先人工复核";

function buildDowngradedReport(rejectionReason?: RejectionReason): SafeDiagnosisReport {
  return {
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
    ...(rejectionReason ? { rejectionReason } : {}),
  };
}

function renderEvidenceKindSummary(kinds: readonly EvidenceKind[]): string {
  const hasWiki = kinds.includes("wiki");
  const hasSource = kinds.includes("source");
  if (hasWiki && hasSource) return "规则文档与实现线索";
  if (hasWiki) return "规则文档";
  if (hasSource) return "实现线索";
  return "暂无足够依据";
}

export function verifyAndRenderDiagnosis(
  modelRaw: unknown,
  context: RenderContext,
): SafeDiagnosisReport {
  const parsed = ModelDiagnosisSchema.safeParse(modelRaw);
  if (!parsed.success) {
    return buildDowngradedReport("invalid_model_output");
  }

  const data = parsed.data;
  const uniqueEvidenceIds = Array.from(new Set(data.evidenceIds));
  const verifiedItems: IssuedEvidenceItem[] = [];

  for (const evId of uniqueEvidenceIds) {
    const issued = context.issuedEvidenceMap[evId];
    if (!issued) {
      return buildDowngradedReport("forged_evidence_id");
    }
    verifiedItems.push(issued);
  }

  if (data.outcome === "insufficient_evidence") {
    return buildDowngradedReport();
  }

  if (verifiedItems.length === 0) {
    return buildDowngradedReport("empty_evidence");
  }

  if (!data.moduleAlias || !data.categoryCode || !data.actionCode) {
    return buildDowngradedReport("invalid_model_output");
  }

  const matchedAllowedAlias = context.allowedModuleAliases.find(
    (alias) => alias === data.moduleAlias,
  );
  if (!matchedAllowedAlias) {
    return buildDowngradedReport("spoofed_module_alias");
  }

  const aliasSupportedByEvidence = verifiedItems.some(
    (item) => item.moduleAlias === matchedAllowedAlias,
  );
  if (!aliasSupportedByEvidence) {
    return buildDowngradedReport("spoofed_module_alias");
  }

  const evidenceKinds: EvidenceKind[] = [];
  if (verifiedItems.some((item) => item.kind === "wiki")) {
    evidenceKinds.push("wiki");
  }
  if (verifiedItems.some((item) => item.kind === "source")) {
    evidenceKinds.push("source");
  }

  const evidenceSummary = renderEvidenceKindSummary(evidenceKinds);
  const categoryPhrase = DIAGNOSIS_CATEGORY_TEMPLATES[data.categoryCode];
  const actionPhrase = NEXT_STEP_ACTION_TEMPLATES[data.actionCode];

  const hasConflict =
    data.outcome === "conflicting_evidence" ||
    data.hasConflict === true ||
    verifiedItems.some((item) => item.hasConflictHint === true);

  const baseSummary = `${matchedAllowedAlias}${categoryPhrase}，依据为${evidenceSummary}，建议${actionPhrase}`;
  const uncertaintyNotice = hasConflict
    ? evidenceKinds.length === 2
      ? UNCERTAINTY_CONFLICT_NOTICE
      : "现有线索存在冲突，当前结论存在不确定性，建议人工复核"
    : null;
  const summary = uncertaintyNotice ? `${baseSummary}；${uncertaintyNotice}` : baseSummary;

  const report: SafeDiagnosisReport = {
    status: "completed",
    outcome: hasConflict ? "conflicting_evidence" : data.outcome,
    confidence: data.confidence,
    moduleAlias: matchedAllowedAlias,
    categoryCode: data.categoryCode,
    actionCode: data.actionCode,
    evidenceIds: uniqueEvidenceIds,
    evidenceKinds,
    hasConflict,
    summary,
    evidenceSummary,
    nextStep: `建议${actionPhrase}`,
    uncertaintyNotice,
  };

  const leakCheck = assertNoLeakedArtifacts(report, context.forbiddenMarkers ?? []);
  if (!leakCheck.clean) {
    return buildDowngradedReport("leak_detected");
  }

  return report;
}
