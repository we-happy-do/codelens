import { Pool } from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { recordAuditEvent } from "@/data/audit-repo";
import { getProjectSettings, isUserAuthorizedForProject } from "@/data/projects-repo";
import {
  chargeExtractionBudget,
  checkAndRecordSimilarityFingerprint,
  reserveRequestQuota,
} from "@/data/quota-repo";
import { findActiveSessionByTokenHash } from "@/data/sessions-repo";
import { findUserById } from "@/data/users-repo";
import { createInferenceClient } from "@/services/inference/client";
import type { AdapterDiagnoseResult } from "@/services/inference/types";
import { createRetrievalClient, type RetrievalResponse } from "@/services/retrieval/client";
import type { AuthenticatedActor } from "@/services/web/auth-service";
import { createWebDeps, loadWebConfigFromEnv } from "@/services/web/config";
import { executeDiagnosis } from "@/services/web/diagnose-service";

vi.mock("@/data/audit-repo");
vi.mock("@/data/projects-repo");
vi.mock("@/data/quota-repo");
vi.mock("@/data/sessions-repo");
vi.mock("@/data/users-repo");

const input = { projectId: "demo", question: "进度为何没有更新？" };
const unknownProjectId = "CANARY_R3_UNKNOWN";
const actor: AuthenticatedActor = {
  sessionId: "demo-session",
  tokenHash: "demo-hash",
  csrfToken: "demo-csrf",
  user: {
    id: "demo-member",
    username: "demo-member",
    role: "member",
    status: "active",
    createdAt: new Date(0),
    updatedAt: new Date(0),
  },
};

const evidence: RetrievalResponse = {
  status: "ok",
  snippets: [
    {
      id: "EV-1",
      kind: "wiki",
      moduleAlias: "进度模块",
      title: "进度",
      excerpt: "进度",
      hasConflictHint: false,
      byteLength: 6,
    },
  ],
  touchedFileHashes: ["demo-hash"],
  stats: {
    candidateFilesScanned: 1,
    totalBytesRead: 6,
    snippetsSelected: 1,
    snippetBytesTotal: 6,
    wikiPagesUsed: 1,
    sourceFilesUsed: 0,
    hasPotentialWikiConflict: false,
  },
};
const completed: AdapterDiagnoseResult = {
  ok: true,
  durationMs: 1,
  backendId: "codex",
  output: {
    outcome: "likely_cause",
    confidence: "high",
    moduleAlias: "进度模块",
    categoryCode: "recalculation_not_triggered",
    actionCode: "verify_state_change_events",
    evidenceIds: ["EV-1"],
  },
};
const insufficient: AdapterDiagnoseResult = {
  ok: false,
  backendId: "codex",
  durationMs: 1,
  status: "insufficient_evidence",
  errorCode: "invalid_model_output",
};

function setup() {
  const opts = { target: "/synthetic", authToken: "synthetic" };
  const retrievalClient = createRetrievalClient(opts);
  const inferenceClient = createInferenceClient(opts);
  const metadata = vi.spyOn(retrievalClient, "metadata").mockResolvedValue({
    projects: [
      {
        id: "demo",
        displayName: "测试项目",
        publicModules: ["进度模块"],
        allowedBackendIds: ["codex"],
        allowSnippetTransmission: true,
        allowedDestinations: [
          { backendId: "codex", destination: "demo", allowSnippetTransmission: true },
        ],
      },
    ],
    backends: [
      { id: "codex", displayName: "测试后端", defaultDestination: "demo", timeoutMs: 200 },
    ],
  });
  const retrieve = vi.spyOn(retrievalClient, "retrieve").mockResolvedValue(evidence);
  const diagnose = vi.spyOn(inferenceClient, "diagnose").mockResolvedValue(completed);
  const deps = createWebDeps({
    pool: new Pool({ host: "/synthetic" }),
    retrievalClient,
    inferenceClient,
    config: loadWebConfigFromEnv({
      NODE_ENV: "test",
      DATABASE_URL: "synthetic",
      CODELENS_INTERNAL_TOKEN: "synthetic",
    }),
  });
  return { deps, metadata, retrieve, diagnose };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(findActiveSessionByTokenHash).mockResolvedValue({
    id: actor.sessionId,
    tokenHash: actor.tokenHash,
    csrfToken: actor.csrfToken,
    userId: actor.user.id,
    revokedAt: null,
    createdAt: new Date(0),
    expiresAt: new Date("2099-01-01"),
  });
  vi.mocked(findUserById).mockResolvedValue({ ...actor.user, passwordHash: "synthetic" });
  vi.mocked(getProjectSettings).mockResolvedValue(null);
  vi.mocked(isUserAuthorizedForProject).mockResolvedValue(true);
  vi.mocked(checkAndRecordSimilarityFingerprint).mockResolvedValue({
    blocked: false,
    nearDuplicatesCount: 0,
  });
  vi.mocked(reserveRequestQuota).mockResolvedValue({ allowed: true });
  vi.mocked(chargeExtractionBudget).mockResolvedValue({
    allowed: true,
    uniqueFiles24h: 1,
    bytes24h: 6,
  });
});

describe("diagnosis access and audit", () => {
  it("delivers verified evidence while membership is active", async () => {
    const { deps } = setup();
    expect(await executeDiagnosis(deps, actor, input)).toMatchObject({
      httpStatus: 200,
      body: { status: "completed", evidenceIds: ["EV-1"] },
    });
    expect(vi.mocked(recordAuditEvent).mock.calls.map(([, event]) => event)).toEqual([
      expect.objectContaining({ projectId: "demo", outcome: "completed" }),
    ]);
  });

  it.each(["membership", "session", "account", "project"] as const)(
    "withholds snippets when retrieval completes after a change to %s",
    async (change) => {
      const { deps, retrieve, diagnose } = setup();
      retrieve.mockImplementation(async () => {
        if (change === "membership") vi.mocked(isUserAuthorizedForProject).mockResolvedValue(false);
        if (change === "session") vi.mocked(findActiveSessionByTokenHash).mockResolvedValue(null);
        if (change === "account")
          vi.mocked(findUserById).mockResolvedValue({
            ...actor.user,
            passwordHash: "synthetic",
            status: "disabled",
          });
        if (change === "project")
          vi.mocked(getProjectSettings).mockResolvedValue({
            projectId: "demo",
            enabled: false,
            defaultBackendId: "codex",
            updatedAt: new Date(0),
          });
        return evidence;
      });
      const result = await executeDiagnosis(deps, actor, input);
      expect(result).toMatchObject({ httpStatus: 403, body: { status: "permission_denied" } });
      expect(diagnose).not.toHaveBeenCalled();
    },
  );

  it("stops before inference if the selected backend changes during retrieval", async () => {
    const { deps, retrieve, diagnose } = setup();
    retrieve.mockImplementation(async () => {
      vi.mocked(getProjectSettings).mockResolvedValue({
        projectId: "demo",
        enabled: true,
        defaultBackendId: "agy",
        updatedAt: new Date(0),
      });
      return evidence;
    });
    expect(await executeDiagnosis(deps, actor, input)).toMatchObject({
      httpStatus: 503,
      body: { reasonCode: "backend_changed" },
    });
    expect(diagnose).not.toHaveBeenCalled();
  });

  it("withholds an empty retrieval result after membership is revoked", async () => {
    const { deps, retrieve, diagnose } = setup();
    retrieve.mockImplementation(async () => {
      vi.mocked(isUserAuthorizedForProject).mockResolvedValue(false);
      return { ...evidence, status: "insufficient_evidence", snippets: [] };
    });
    expect(await executeDiagnosis(deps, actor, input)).toMatchObject({
      httpStatus: 403,
      body: { status: "permission_denied" },
    });
    expect(diagnose).not.toHaveBeenCalled();
  });

  it.each([
    ["completed", completed],
    ["insufficient", insufficient],
  ] as const)(
    "withholds the %s inference result after membership is revoked",
    async (_, inferenceResult) => {
      const { deps, diagnose } = setup();
      diagnose.mockImplementation(async () => {
        vi.mocked(isUserAuthorizedForProject).mockResolvedValue(false);
        return inferenceResult;
      });
      const result = await executeDiagnosis(deps, actor, input);
      expect(result).toMatchObject({ httpStatus: 403, body: { status: "permission_denied" } });
      expect(result.body).not.toHaveProperty("evidenceIds");
      expect(vi.mocked(recordAuditEvent).mock.calls.map(([, event]) => event)).toEqual([
        expect.objectContaining({ projectId: "demo", outcome: "permission_denied" }),
      ]);
    },
  );

  it("denies access when inference fails after membership is revoked", async () => {
    const { deps, diagnose } = setup();
    diagnose.mockImplementation(async () => {
      vi.mocked(isUserAuthorizedForProject).mockResolvedValue(false);
      throw new Error("synthetic failure");
    });
    expect(await executeDiagnosis(deps, actor, input)).toMatchObject({
      httpStatus: 403,
      body: { status: "permission_denied" },
    });
  });

  it.each([
    ["unknown project", false, 403, "project_not_found"],
    ["unavailable metadata", true, 503, "retrieval_metadata_unavailable"],
  ] as const)(
    "keeps unconfirmed input out of audit for %s",
    async (_, unavailable, status, reasonCode) => {
      const { deps, metadata } = setup();
      if (unavailable) metadata.mockRejectedValue(new Error("synthetic outage"));
      expect(
        (await executeDiagnosis(deps, actor, { ...input, projectId: unknownProjectId })).httpStatus,
      ).toBe(status);
      const events = vi.mocked(recordAuditEvent).mock.calls.map(([, event]) => event);
      expect(events).toEqual([expect.objectContaining({ projectId: null, reasonCode })]);
      expect(JSON.stringify(events)).not.toContain(unknownProjectId);
    },
  );
});
