import { z } from "zod";
import {
  queryAuditEvents,
  recordAuditEvent,
  type AuditEventFilter,
  type AuditEventRecord,
} from "@/data/audit-repo";
import {
  getProjectSettings,
  listProjectMemberIds,
  listUserAuthorizedProjectIds,
  withProjectLock,
  replaceMembers,
  updateMembership,
  upsertProjectBackendSetting,
} from "@/data/projects-repo";
import {
  createUser,
  findUserById,
  findUserByUsername,
  listUsers,
  LastAdminError,
  updateUserStatusAndRole,
  type PublicUserRecord,
} from "@/data/users-repo";
import { BACKEND_IDS, type ApprovedDestination, type BackendId } from "@/domain/types";
import { hashPassword } from "@/security/crypto";
import type { AdapterProbeResult } from "@/services/inference/types";
import type { AuthenticatedActor } from "./auth-service";
import type { WebDeps } from "./config";

const USERNAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._@-]{2,63}$/;

const CreateMemberSchema = z
  .object({
    username: z.string().trim().regex(USERNAME_REGEX),
    password: z.string().min(12).max(128),
    role: z.enum(["admin", "member"]).default("member"),
  })
  .strict();

const UpdateMemberSchema = z
  .object({
    role: z.enum(["admin", "member"]).optional(),
    status: z.enum(["active", "disabled"]).optional(),
  })
  .strict()
  .refine((data) => data.role !== undefined || data.status !== undefined, {
    message: "At least one field must be provided",
  });

const UpdateProjectSchema = z
  .object({
    selectedBackendId: z.enum(BACKEND_IDS).optional(),
    enabled: z.boolean().optional(),
    membership: z
      .object({ userId: z.string().min(1).max(64), grant: z.boolean() })
      .strict()
      .optional(),
    memberUserIds: z.array(z.string().min(1).max(64)).max(500).optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.selectedBackendId !== undefined ||
      data.enabled !== undefined ||
      data.memberUserIds !== undefined ||
      data.membership !== undefined,
    { message: "At least one field must be provided" },
  )
  .refine((d) => !(d.membership && d.memberUserIds));

export interface UserProjectSummary {
  id: string;
  displayName: string;
  selectedBackendId: BackendId;
  allowedBackendIds: BackendId[];
  allowSnippetTransmission: boolean;
  publicModules: string[];
  enabled: boolean;
}

export interface AdminProjectSummary extends UserProjectSummary {
  allowedDestinations: ApprovedDestination[];
  memberUserIds: string[];
}

export interface AdminBackendSummary {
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

export type ServiceResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; code: string; message: string };

export async function listAuthorizedProjectsForActor(
  deps: WebDeps,
  actor: AuthenticatedActor,
): Promise<UserProjectSummary[]> {
  const metadata = await deps.getPublicMetadata();
  const allowedIds =
    actor.user.role === "admin"
      ? null
      : new Set(await listUserAuthorizedProjectIds(deps.pool, actor.user.id));

  const results: UserProjectSummary[] = [];
  for (const project of metadata.projects) {
    if (allowedIds !== null && !allowedIds.has(project.id)) {
      continue;
    }
    const settings = await getProjectSettings(deps.pool, project.id);
    const enabled = settings?.enabled ?? true;
    if (!enabled && actor.user.role !== "admin") {
      continue;
    }
    const selectedBackendId = settings?.defaultBackendId ?? project.allowedBackendIds[0]!;
    results.push({
      id: project.id,
      displayName: project.displayName,
      selectedBackendId,
      allowedBackendIds: [...project.allowedBackendIds],
      allowSnippetTransmission: project.allowSnippetTransmission,
      publicModules: [...project.publicModules],
      enabled,
    });
  }
  return results;
}

export async function listAdminMembers(deps: WebDeps): Promise<PublicUserRecord[]> {
  return listUsers(deps.pool);
}

function isPgErrorCode(err: unknown, code: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code: unknown }).code === code
  );
}

export async function createAdminMember(
  deps: WebDeps,
  actor: AuthenticatedActor,
  rawBody: unknown,
): Promise<ServiceResult<PublicUserRecord>> {
  const parsed = CreateMemberSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: "invalid_request",
      message: "用户名格式不合法或密码长度不足 12 位。",
    };
  }

  const existing = await findUserByUsername(deps.pool, parsed.data.username);
  if (existing) {
    return {
      ok: false,
      status: 409,
      code: "username_exists",
      message: "该用户名已存在。",
    };
  }

  let created;
  try {
    created = await createUser(deps.pool, {
      username: parsed.data.username,
      passwordHash: hashPassword(parsed.data.password),
      role: parsed.data.role,
      status: "active",
    });
  } catch (err) {
    if (isPgErrorCode(err, "23505")) {
      return {
        ok: false,
        status: 409,
        code: "username_exists",
        message: "该用户名已存在。",
      };
    }
    throw err;
  }

  await recordAuditEvent(deps.pool, {
    actorUserId: actor.user.id,
    action: "admin.member.create",
    outcome: "ok",
  });

  return {
    ok: true,
    status: 201,
    data: {
      id: created.id,
      username: created.username,
      role: created.role,
      status: created.status,
      createdAt: created.createdAt,
      updatedAt: created.updatedAt,
    },
  };
}

export async function updateAdminMember(
  deps: WebDeps,
  actor: AuthenticatedActor,
  targetUserId: string,
  rawBody: unknown,
): Promise<ServiceResult<PublicUserRecord>> {
  const parsed = UpdateMemberSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: "invalid_request",
      message: "成员更新参数不合法。",
    };
  }

  if (targetUserId === actor.user.id && parsed.data.status === "disabled") {
    return {
      ok: false,
      status: 400,
      code: "cannot_disable_self",
      message: "不能停用当前正在操作的管理员账号。",
    };
  }

  const existing = await findUserById(deps.pool, targetUserId);
  if (!existing) {
    return {
      ok: false,
      status: 404,
      code: "member_not_found",
      message: "未找到指定成员。",
    };
  }

  let updated;
  try {
    updated = await updateUserStatusAndRole(deps.pool, targetUserId, parsed.data);
  } catch (e) {
    if (e instanceof LastAdminError)
      return {
        ok: false,
        status: 400,
        code: "last_admin",
        message: "至少需要保留一名在职管理员。",
      };
    throw e;
  }
  if (!updated) {
    return {
      ok: false,
      status: 404,
      code: "member_not_found",
      message: "未找到指定成员。",
    };
  }

  await recordAuditEvent(deps.pool, {
    actorUserId: actor.user.id,
    action: "admin.member.update",
    outcome: "ok",
    reasonCode: parsed.data.status === "disabled" ? "member_disabled" : null,
  });

  return {
    ok: true,
    status: 200,
    data: {
      id: updated.id,
      username: updated.username,
      role: updated.role,
      status: updated.status,
      createdAt: updated.createdAt,
      updatedAt: updated.updatedAt,
    },
  };
}

export async function listAdminProjects(deps: WebDeps): Promise<AdminProjectSummary[]> {
  const metadata = await deps.getPublicMetadata();
  const projects: AdminProjectSummary[] = [];

  for (const project of metadata.projects) {
    const [settings, memberUserIds] = await Promise.all([
      getProjectSettings(deps.pool, project.id),
      listProjectMemberIds(deps.pool, project.id),
    ]);

    const selectedBackendId = settings?.defaultBackendId ?? project.allowedBackendIds[0]!;
    projects.push({
      id: project.id,
      displayName: project.displayName,
      selectedBackendId,
      allowedBackendIds: [...project.allowedBackendIds],
      allowedDestinations: project.allowedDestinations.map((d) => ({ ...d })),
      allowSnippetTransmission: project.allowSnippetTransmission,
      publicModules: [...project.publicModules],
      enabled: settings?.enabled ?? true,
      memberUserIds,
    });
  }

  return projects;
}

export async function updateAdminProject(
  deps: WebDeps,
  actor: AuthenticatedActor,
  projectId: string,
  rawBody: unknown,
): Promise<ServiceResult<AdminProjectSummary>> {
  // Strictly reject `roots` or any unknown field
  const parsed = UpdateProjectSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: "invalid_request",
      message: "项目配置更新包含不允许或非法的字段（根目录仅由部署策略只读配置）。",
    };
  }

  let metadata;
  try {
    metadata = await deps.getPublicMetadata();
  } catch {
    return {
      ok: false,
      status: 503,
      code: "retrieval_unavailable",
      message: "受控检索服务暂不可用，请稍后重试。",
    };
  }
  const project = metadata.projects.find((p) => p.id === projectId);
  if (!project) {
    return {
      ok: false,
      status: 404,
      code: "project_not_found",
      message: "未找到部署策略中声明的项目。",
    };
  }

  const patch = parsed.data;
  if (patch.selectedBackendId && !project.allowedBackendIds.includes(patch.selectedBackendId)) {
    return {
      ok: false,
      status: 400,
      code: "backend_not_allowed",
      message: "所选模型后端不在部署策略允许的后端白名单内。",
    };
  }
  try {
    return await withProjectLock(
      deps.pool,
      projectId,
      async (client): Promise<ServiceResult<AdminProjectSummary>> => {
        const current = await getProjectSettings(client, projectId);
        const nextBackendId =
          patch.selectedBackendId ?? current?.defaultBackendId ?? project.allowedBackendIds[0]!;
        const nextEnabled = patch.enabled ?? current?.enabled ?? true;
        if (patch.selectedBackendId || patch.enabled !== undefined)
          await upsertProjectBackendSetting(client, {
            projectId,
            defaultBackendId: nextBackendId,
            enabled: nextEnabled,
          });
        if (patch.memberUserIds) await replaceMembers(client, projectId, patch.memberUserIds);
        if (patch.membership) await updateMembership(client, projectId, patch.membership);
        const memberUserIds = await listProjectMemberIds(client, projectId);
        await recordAuditEvent(client, {
          actorUserId: actor.user.id,
          projectId,
          backendId: nextBackendId,
          action: "admin.project.update",
          outcome: "ok",
        });
        return {
          ok: true,
          status: 200,
          data: {
            id: project.id,
            displayName: project.displayName,
            selectedBackendId: nextBackendId,
            allowedBackendIds: [...project.allowedBackendIds],
            allowedDestinations: project.allowedDestinations.map((d) => ({ ...d })),
            allowSnippetTransmission: project.allowSnippetTransmission,
            publicModules: [...project.publicModules],
            enabled: nextEnabled,
            memberUserIds,
          },
        };
      },
    );
  } catch (err) {
    if (isPgErrorCode(err, "23503"))
      return {
        ok: false,
        status: 400,
        code: "invalid_member_id",
        message: "包含不存在的成员 ID，请核对后重试。",
      };
    throw err;
  }
}

export async function listAdminBackends(deps: WebDeps): Promise<AdminBackendSummary[]> {
  const [metadata, probeResp] = await Promise.all([
    deps.getPublicMetadata(),
    deps.inferenceClient.listBackends().catch(() => ({ backends: [] as AdapterProbeResult[] })),
  ]);

  const probeById = new Map<BackendId, AdapterProbeResult>();
  for (const probe of probeResp.backends) {
    probeById.set(probe.backendId, probe);
  }

  return metadata.backends.map((b) => {
    const probe = probeById.get(b.id);
    return {
      id: b.id,
      displayName: b.displayName,
      defaultDestination: b.defaultDestination,
      timeoutMs: b.timeoutMs,
      available: probe?.available ?? false,
      version: probe?.version ?? null,
      isolationVerified: probe?.isolationVerified ?? false,
      ...(probe?.reason ? { reason: probe.reason } : {}),
      checkedAt: probe?.checkedAt ?? null,
    };
  });
}

export async function listAdminAuditEvents(
  deps: WebDeps,
  filter: AuditEventFilter,
): Promise<AuditEventRecord[]> {
  return queryAuditEvents(deps.pool, filter);
}
