import { describe, expect, it } from "vitest";
import {
  DIAGNOSIS_CATEGORY_TEMPLATES,
  ModelDiagnosisSchema,
  NEXT_STEP_ACTION_TEMPLATES,
  verifyAndRenderDiagnosis,
} from "@/domain/diagnosis";
import { assertNoLeakedArtifacts } from "@/domain/sanitization";
import type { RenderContext } from "@/domain/types";

function createRenderContext(overrides: Partial<RenderContext> = {}): RenderContext {
  return {
    projectId: "nebula-workflow",
    allowedModuleAliases: ["进度汇总模块", "状态变更事件模块"],
    issuedEvidenceMap: {
      "EV-1": {
        id: "EV-1",
        kind: "wiki",
        moduleAlias: "进度汇总模块",
      },
      "EV-2": {
        id: "EV-2",
        kind: "source",
        moduleAlias: "进度汇总模块",
      },
    },
    forbiddenMarkers: ["/srv/codelens/readonly/nebula-core", "src/progress/rollup.ts", "CANARY_99"],
    ...overrides,
  };
}

describe("ModelDiagnosisSchema and verifyAndRenderDiagnosis", () => {
  it("defines 16 closed category templates and 14 closed action templates", () => {
    expect(Object.keys(DIAGNOSIS_CATEGORY_TEMPLATES)).toHaveLength(16);
    expect(Object.keys(NEXT_STEP_ACTION_TEMPLATES)).toHaveLength(14);
  });

  it("renders a valid closed-enum diagnosis into deterministic source-free Chinese matching spec tone", () => {
    const modelOutput = {
      outcome: "likely_cause",
      confidence: "high",
      moduleAlias: "进度汇总模块",
      categoryCode: "recalculation_not_triggered",
      actionCode: "verify_state_change_events",
      evidenceIds: ["EV-1", "EV-2"],
    };

    expect(ModelDiagnosisSchema.safeParse(modelOutput).success).toBe(true);

    const ctx = createRenderContext();
    const report = verifyAndRenderDiagnosis(modelOutput, ctx);

    expect(report.status).toBe("completed");
    expect(report.outcome).toBe("likely_cause");
    expect(report.confidence).toBe("high");
    expect(report.moduleAlias).toBe("进度汇总模块");
    expect(report.evidenceIds).toEqual(["EV-1", "EV-2"]);
    expect(report.evidenceKinds).toEqual(["wiki", "source"]);
    expect(report.hasConflict).toBe(false);
    expect(report.summary).toBe(
      "进度汇总模块可能未触发重算，依据为规则文档与实现线索，建议核对状态变更事件",
    );

    const leakCheck = assertNoLeakedArtifacts(report, ctx.forbiddenMarkers ?? []);
    expect(leakCheck).toEqual({ clean: true, leaks: [] });
  });

  it("sets hasConflict and appends explicit uncertainty notice when evidence conflicts", () => {
    const report = verifyAndRenderDiagnosis(
      {
        outcome: "conflicting_evidence",
        confidence: "medium",
        moduleAlias: "进度汇总模块",
        categoryCode: "recalculation_not_triggered",
        actionCode: "compare_rule_and_implementation",
        evidenceIds: ["EV-1", "EV-2"],
      },
      createRenderContext(),
    );

    expect(report.status).toBe("completed");
    expect(report.hasConflict).toBe(true);
    expect(report.uncertaintyNotice).toBeTruthy();
    expect(report.summary).toContain("冲突");
    expect(report.summary).toContain("不确定性");
  });

  it("rejects extra keys like rawText or quote without leaking model text", () => {
    const rawWithSecret = {
      outcome: "likely_cause",
      confidence: "high",
      moduleAlias: "进度汇总模块",
      categoryCode: "recalculation_not_triggered",
      actionCode: "verify_state_change_events",
      evidenceIds: ["EV-1"],
      rawText: "LEAK_ME_CANARY_99 const secret = 1;",
      quote: "src/progress/rollup.ts:42",
    };

    expect(ModelDiagnosisSchema.safeParse(rawWithSecret).success).toBe(false);

    const report = verifyAndRenderDiagnosis(rawWithSecret, createRenderContext());
    expect(report.status).toBe("insufficient_evidence");
    expect(report.rejectionReason).toBe("invalid_model_output");
    expect(JSON.stringify(report)).not.toContain("LEAK_ME_CANARY_99");
    expect(JSON.stringify(report)).not.toContain("rollup.ts");
  });

  it("rejects forged evidence IDs such as EV-9 or unissued EV-3", () => {
    const forgedOutOfRange = verifyAndRenderDiagnosis(
      {
        outcome: "likely_cause",
        confidence: "high",
        moduleAlias: "进度汇总模块",
        categoryCode: "recalculation_not_triggered",
        actionCode: "verify_state_change_events",
        evidenceIds: ["EV-9"],
      },
      createRenderContext(),
    );
    expect(forgedOutOfRange.status).toBe("insufficient_evidence");
    expect(forgedOutOfRange.rejectionReason).toBe("invalid_model_output");

    const forgedUnissued = verifyAndRenderDiagnosis(
      {
        outcome: "likely_cause",
        confidence: "high",
        moduleAlias: "进度汇总模块",
        categoryCode: "recalculation_not_triggered",
        actionCode: "verify_state_change_events",
        evidenceIds: ["EV-3"],
      },
      createRenderContext(),
    );
    expect(forgedUnissued.status).toBe("insufficient_evidence");
    expect(forgedUnissued.rejectionReason).toBe("forged_evidence_id");
  });

  it("rejects spoofed moduleAlias not present in issued evidence or whitelist", () => {
    const spoofedNotInEvidence = verifyAndRenderDiagnosis(
      {
        outcome: "likely_cause",
        confidence: "high",
        moduleAlias: "状态变更事件模块",
        categoryCode: "recalculation_not_triggered",
        actionCode: "verify_state_change_events",
        evidenceIds: ["EV-1"],
      },
      createRenderContext(),
    );
    expect(spoofedNotInEvidence.status).toBe("insufficient_evidence");
    expect(spoofedNotInEvidence.rejectionReason).toBe("spoofed_module_alias");

    const spoofedNotInWhitelist = verifyAndRenderDiagnosis(
      {
        outcome: "likely_cause",
        confidence: "high",
        moduleAlias: "未知注入模块 /etc/passwd",
        categoryCode: "recalculation_not_triggered",
        actionCode: "verify_state_change_events",
        evidenceIds: ["EV-1"],
      },
      createRenderContext(),
    );
    expect(spoofedNotInWhitelist.status).toBe("insufficient_evidence");
    expect(spoofedNotInWhitelist.rejectionReason).toBe("spoofed_module_alias");
    expect(JSON.stringify(spoofedNotInWhitelist)).not.toContain("/etc/passwd");
  });

  it("rejects unknown categoryCode or actionCode cleanly", () => {
    const report = verifyAndRenderDiagnosis(
      {
        outcome: "likely_cause",
        confidence: "medium",
        moduleAlias: "进度汇总模块",
        categoryCode: "free_text_hallucination",
        actionCode: "verify_state_change_events",
        evidenceIds: ["EV-1"],
      },
      createRenderContext(),
    );

    expect(report.status).toBe("insufficient_evidence");
    expect(report.rejectionReason).toBe("invalid_model_output");
  });
});
it("does not claim a cross-source conflict for implementation alone", () => {
  const r = verifyAndRenderDiagnosis(
    {
      outcome: "conflicting_evidence",
      confidence: "medium",
      moduleAlias: "进度汇总模块",
      categoryCode: "recalculation_not_triggered",
      actionCode: "verify_state_change_events",
      evidenceIds: ["EV-2"],
    },
    createRenderContext(),
  );
  expect(r.uncertaintyNotice).toBeTruthy();
  expect(r.uncertaintyNotice).not.toContain("文档");
});
