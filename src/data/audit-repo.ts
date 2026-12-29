import crypto from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { BackendId } from "../domain/types";

export interface SanitizedAuditEventInput {
  actorUserId?: string | null;
  projectId?: string | null;
  action: string;
  backendId?: BackendId | null;
  outcome: string;
  reasonCode?: string | null;
  candidateFileCount?: number | null;
  snippetCount?: number | null;
  snippetBytes?: number | null;
  durationMs?: number | null;
  createdAt?: Date;
}

export interface AuditEventRecord {
  id: string;
  createdAt: Date;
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

export interface AuditEventFilter {
  actorUserId?: string;
  projectId?: string;
  action?: string;
  outcome?: string;
  since?: Date;
  until?: Date;
  limit?: number;
  offset?: number;
}

interface AuditEventRow {
  id: string;
  created_at: Date;
  actor_user_id: string | null;
  project_id: string | null;
  action: string;
  backend_id: BackendId | null;
  outcome: string;
  reason_code: string | null;
  candidate_file_count: number | null;
  snippet_count: number | null;
  snippet_bytes: number | null;
  duration_ms: number | null;
}

const DEFAULT_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

function mapAuditRow(row: AuditEventRow): AuditEventRecord {
  return {
    id: row.id,
    createdAt: new Date(row.created_at),
    actorUserId: row.actor_user_id,
    projectId: row.project_id,
    action: row.action,
    backendId: row.backend_id,
    outcome: row.outcome,
    reasonCode: row.reason_code,
    candidateFileCount: row.candidate_file_count,
    snippetCount: row.snippet_count,
    snippetBytes: row.snippet_bytes,
    durationMs: row.duration_ms,
  };
}

export async function recordAuditEvent(
  pool: Pool | PoolClient,
  event: SanitizedAuditEventInput,
): Promise<AuditEventRecord> {
  const id = crypto.randomUUID();
  const createdAt = event.createdAt ?? new Date();

  const result = await pool.query<AuditEventRow>(
    `INSERT INTO audit_events (
       id,
       created_at,
       actor_user_id,
       project_id,
       action,
       backend_id,
       outcome,
       reason_code,
       candidate_file_count,
       snippet_count,
       snippet_bytes,
       duration_ms
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     RETURNING
       id,
       created_at,
       actor_user_id,
       project_id,
       action,
       backend_id,
       outcome,
       reason_code,
       candidate_file_count,
       snippet_count,
       snippet_bytes,
       duration_ms`,
    [
      id,
      createdAt,
      event.actorUserId ?? null,
      event.projectId ?? null,
      event.action,
      event.backendId ?? null,
      event.outcome,
      event.reasonCode ?? null,
      event.candidateFileCount ?? null,
      event.snippetCount ?? null,
      event.snippetBytes ?? null,
      event.durationMs ?? null,
    ],
  );

  const row = result.rows[0];
  if (!row) {
    throw new Error("Failed to insert audit event");
  }
  return mapAuditRow(row);
}

export async function queryAuditEvents(
  pool: Pool,
  filter: AuditEventFilter = {},
): Promise<AuditEventRecord[]> {
  const conditions: string[] = [];
  const values: unknown[] = [];

  if (filter.actorUserId !== undefined) {
    values.push(filter.actorUserId);
    conditions.push(`actor_user_id = $${values.length}`);
  }
  if (filter.projectId !== undefined) {
    values.push(filter.projectId);
    conditions.push(`project_id = $${values.length}`);
  }
  if (filter.action !== undefined) {
    values.push(filter.action);
    conditions.push(`action = $${values.length}`);
  }
  if (filter.outcome !== undefined) {
    values.push(filter.outcome);
    conditions.push(`outcome = $${values.length}`);
  }
  if (filter.since !== undefined) {
    values.push(filter.since);
    conditions.push(`created_at >= $${values.length}`);
  }
  if (filter.until !== undefined) {
    values.push(filter.until);
    conditions.push(`created_at <= $${values.length}`);
  }

  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 100), 1), 500);
  const offset = Math.max(Math.trunc(filter.offset ?? 0), 0);

  values.push(limit);
  const limitParam = `$${values.length}`;
  values.push(offset);
  const offsetParam = `$${values.length}`;

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const result = await pool.query<AuditEventRow>(
    `SELECT
       id,
       created_at,
       actor_user_id,
       project_id,
       action,
       backend_id,
       outcome,
       reason_code,
       candidate_file_count,
       snippet_count,
       snippet_bytes,
       duration_ms
     FROM audit_events
     ${whereClause}
     ORDER BY created_at DESC,id DESC
     LIMIT ${limitParam} OFFSET ${offsetParam}`,
    values,
  );

  return result.rows.map(mapAuditRow);
}

export async function pruneExpiredAuditEvents(
  pool: Pool,
  retentionDays: number = DEFAULT_RETENTION_DAYS,
  now: Date = new Date(),
): Promise<number> {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
    throw new RangeError("retentionDays must be a positive number");
  }

  const cutoff = new Date(now.getTime() - retentionDays * DAY_MS);
  const result = await pool.query(`DELETE FROM audit_events WHERE created_at < $1`, [cutoff]);
  return result.rowCount ?? 0;
}

export const auditRepo = {
  recordAuditEvent,
  queryAuditEvents,
  pruneExpiredAuditEvents,
};
