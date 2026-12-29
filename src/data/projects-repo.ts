import type { Pool } from "pg";
import type { BackendId } from "../domain/types";

export interface ProjectSettingsRecord {
  projectId: string;
  defaultBackendId: BackendId;
  enabled: boolean;
  updatedAt: Date;
}

interface ProjectSettingsRow {
  project_id: string;
  default_backend_id: BackendId;
  enabled: boolean;
  updated_at: Date;
}

function mapProjectSettingsRow(row: ProjectSettingsRow): ProjectSettingsRecord {
  return {
    projectId: row.project_id,
    defaultBackendId: row.default_backend_id,
    enabled: row.enabled,
    updatedAt: new Date(row.updated_at),
  };
}

export async function listUserAuthorizedProjectIds(pool: Pool, userId: string): Promise<string[]> {
  const result = await pool.query<{ project_id: string }>(
    `SELECT project_id
     FROM project_memberships
     WHERE user_id = $1
     ORDER BY project_id ASC`,
    [userId],
  );
  return result.rows.map((r) => r.project_id);
}

export async function isUserAuthorizedForProject(
  pool: Pool,
  userId: string,
  projectId: string,
): Promise<boolean> {
  const result = await pool.query<{ ok: number }>(
    `SELECT 1 AS ok
     FROM project_memberships
     WHERE user_id = $1 AND project_id = $2
     LIMIT 1`,
    [userId, projectId],
  );
  return result.rows.length > 0;
}

export async function listProjectMemberIds(pool: Pool, projectId: string): Promise<string[]> {
  const result = await pool.query<{ user_id: string }>(
    `SELECT user_id
     FROM project_memberships
     WHERE project_id = $1
     ORDER BY user_id ASC`,
    [projectId],
  );
  return result.rows.map((r) => r.user_id);
}

export async function setProjectMembers(
  pool: Pool,
  projectId: string,
  userIds: readonly string[],
): Promise<void> {
  const uniqueUserIds = Array.from(new Set(userIds));
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM project_memberships WHERE project_id = $1", [projectId]);
    for (const userId of uniqueUserIds) {
      await client.query(
        `INSERT INTO project_memberships (project_id, user_id)
         VALUES ($1, $2)
         ON CONFLICT (project_id, user_id) DO NOTHING`,
        [projectId, userId],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function getProjectSettings(
  pool: Pool,
  projectId: string,
): Promise<ProjectSettingsRecord | null> {
  const result = await pool.query<ProjectSettingsRow>(
    `SELECT project_id, default_backend_id, enabled, updated_at
     FROM project_settings
     WHERE project_id = $1`,
    [projectId],
  );
  const row = result.rows[0];
  return row ? mapProjectSettingsRow(row) : null;
}

export async function upsertProjectBackendSetting(
  pool: Pool,
  input: {
    projectId: string;
    defaultBackendId: BackendId;
    enabled?: boolean;
  },
): Promise<ProjectSettingsRecord> {
  const enabled = input.enabled ?? true;
  const result = await pool.query<ProjectSettingsRow>(
    `INSERT INTO project_settings (project_id, default_backend_id, enabled, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (project_id) DO UPDATE
     SET default_backend_id = EXCLUDED.default_backend_id,
         enabled = EXCLUDED.enabled,
         updated_at = NOW()
     RETURNING project_id, default_backend_id, enabled, updated_at`,
    [input.projectId, input.defaultBackendId, enabled],
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error("Failed to upsert project settings");
  }
  return mapProjectSettingsRow(row);
}

export const projectsRepo = {
  listUserAuthorizedProjectIds,
  isUserAuthorizedForProject,
  listProjectMemberIds,
  setProjectMembers,
  getProjectSettings,
  upsertProjectBackendSetting,
};
