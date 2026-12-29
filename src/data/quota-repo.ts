import crypto from "node:crypto";
import type { Pool } from "pg";
import { hammingDistance64, jaccardSimilarity } from "../domain/sanitization";

export interface RequestQuotaLimits {
  userPerMinute: number;
  userPerHour: number;
  projectPerHour: number;
}

export interface ExtractionBudgetLimits {
  maxUniqueFiles24h: number;
  maxBytes24h: number;
}

export const DEFAULT_REQUEST_QUOTA_LIMITS: RequestQuotaLimits = {
  userPerMinute: 5,
  userPerHour: 30,
  projectPerHour: 120,
};

export const DEFAULT_EXTRACTION_BUDGET_LIMITS: ExtractionBudgetLimits = {
  maxUniqueFiles24h: 120,
  maxBytes24h: 96 * 1024,
};

export type ReserveRequestQuotaResult =
  | { allowed: true }
  | {
      allowed: false;
      reason: "user_minute_limit" | "user_hour_limit" | "project_hour_limit";
    };

export type ChargeExtractionBudgetResult =
  | { allowed: true; uniqueFiles24h: number; bytes24h: number }
  | {
      allowed: false;
      reason: "cumulative_files_exceeded" | "cumulative_bytes_exceeded";
    };

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const SIMILARITY_WINDOW_MS = 10 * MINUTE_MS;
const SIMHASH_NEAR_DUPLICATE_MAX_DISTANCE = 6;
const JACCARD_NEAR_DUPLICATE_MIN_SCORE = 0.65;
const NEAR_DUPLICATE_BLOCK_THRESHOLD = 3;

function floorWindow(date: Date, windowMs: number): Date {
  return new Date(Math.floor(date.getTime() / windowMs) * windowMs);
}

export async function reserveRequestQuota(
  pool: Pool,
  params: {
    userId: string;
    projectId: string;
    now?: Date;
    limits?: Partial<RequestQuotaLimits>;
  },
): Promise<ReserveRequestQuotaResult> {
  const now = params.now ?? new Date();
  const limits: RequestQuotaLimits = {
    userPerMinute: params.limits?.userPerMinute ?? DEFAULT_REQUEST_QUOTA_LIMITS.userPerMinute,
    userPerHour: params.limits?.userPerHour ?? DEFAULT_REQUEST_QUOTA_LIMITS.userPerHour,
    projectPerHour: params.limits?.projectPerHour ?? DEFAULT_REQUEST_QUOTA_LIMITS.projectPerHour,
  };

  const minuteWindow = floorWindow(now, MINUTE_MS);
  const hourWindow = floorWindow(now, HOUR_MS);
  const userScopeKey = `${params.userId}:${params.projectId}`;
  const projectScopeKey = params.projectId;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(1001, hashtext($1))", [params.projectId]);

    const currentRows = await client.query<{
      scope_type: "user_minute" | "user_hour" | "project_hour";
      request_count: number;
    }>(
      `SELECT scope_type, request_count
       FROM quota_buckets
       WHERE (scope_type = 'user_minute' AND scope_key = $1 AND window_start = $2)
          OR (scope_type = 'user_hour' AND scope_key = $1 AND window_start = $3)
          OR (scope_type = 'project_hour' AND scope_key = $4 AND window_start = $3)
       FOR UPDATE`,
      [userScopeKey, minuteWindow, hourWindow, projectScopeKey],
    );

    let userMinuteCount = 0;
    let userHourCount = 0;
    let projectHourCount = 0;

    for (const row of currentRows.rows) {
      if (row.scope_type === "user_minute") {
        userMinuteCount = row.request_count;
      } else if (row.scope_type === "user_hour") {
        userHourCount = row.request_count;
      } else if (row.scope_type === "project_hour") {
        projectHourCount = row.request_count;
      }
    }

    if (userMinuteCount + 1 > limits.userPerMinute) {
      await client.query("ROLLBACK");
      return { allowed: false, reason: "user_minute_limit" };
    }
    if (userHourCount + 1 > limits.userPerHour) {
      await client.query("ROLLBACK");
      return { allowed: false, reason: "user_hour_limit" };
    }
    if (projectHourCount + 1 > limits.projectPerHour) {
      await client.query("ROLLBACK");
      return { allowed: false, reason: "project_hour_limit" };
    }

    const upsertSql = `
      INSERT INTO quota_buckets (scope_type, scope_key, window_start, request_count, updated_at)
      VALUES ($1, $2, $3, 1, $4)
      ON CONFLICT (scope_type, scope_key, window_start)
      DO UPDATE SET
        request_count = quota_buckets.request_count + 1,
        updated_at = EXCLUDED.updated_at
    `;

    await client.query(upsertSql, ["user_minute", userScopeKey, minuteWindow, now]);
    await client.query(upsertSql, ["user_hour", userScopeKey, hourWindow, now]);
    await client.query(upsertSql, ["project_hour", projectScopeKey, hourWindow, now]);

    await client.query("COMMIT");
    return { allowed: true };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function chargeExtractionBudget(
  pool: Pool,
  params: {
    userId: string;
    projectId: string;
    fileHashes: readonly string[];
    snippetBytes: number;
    now?: Date;
    limits?: Partial<ExtractionBudgetLimits>;
  },
): Promise<ChargeExtractionBudgetResult> {
  if (!Number.isFinite(params.snippetBytes) || params.snippetBytes < 0) {
    throw new RangeError("snippetBytes must be a non-negative finite number");
  }

  const now = params.now ?? new Date();
  const cutoff = new Date(now.getTime() - DAY_MS);
  const limits: ExtractionBudgetLimits = {
    maxUniqueFiles24h:
      params.limits?.maxUniqueFiles24h ?? DEFAULT_EXTRACTION_BUDGET_LIMITS.maxUniqueFiles24h,
    maxBytes24h: params.limits?.maxBytes24h ?? DEFAULT_EXTRACTION_BUDGET_LIMITS.maxBytes24h,
  };

  const incomingHashes = Array.from(
    new Set(params.fileHashes.map((h) => h.trim()).filter((h) => h.length > 0)),
  );
  const snippetBytes = Math.trunc(params.snippetBytes);
  const lockKey = `${params.userId}:${params.projectId}`;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(2001, hashtext($1))", [lockKey]);

    const existingFilesResult = await client.query<{ file_hash: string }>(
      `SELECT file_hash
       FROM extraction_budget_files
       WHERE user_id = $1 AND project_id = $2 AND last_seen_at >= $3`,
      [params.userId, params.projectId, cutoff],
    );

    const uniqueFileSet = new Set(existingFilesResult.rows.map((r) => r.file_hash));
    for (const h of incomingHashes) {
      uniqueFileSet.add(h);
    }
    const projectedUniqueFiles = uniqueFileSet.size;

    const bytesResult = await client.query<{ total_bytes: string | number }>(
      `SELECT COALESCE(SUM(snippet_bytes), 0)::bigint AS total_bytes
       FROM extraction_budget_bytes
       WHERE user_id = $1 AND project_id = $2 AND recorded_at >= $3`,
      [params.userId, params.projectId, cutoff],
    );
    const existingBytes = Number(bytesResult.rows[0]?.total_bytes ?? 0);
    const projectedBytes = existingBytes + snippetBytes;

    if (projectedUniqueFiles > limits.maxUniqueFiles24h) {
      await client.query("ROLLBACK");
      return { allowed: false, reason: "cumulative_files_exceeded" };
    }

    if (projectedBytes > limits.maxBytes24h) {
      await client.query("ROLLBACK");
      return { allowed: false, reason: "cumulative_bytes_exceeded" };
    }

    for (const fileHash of incomingHashes) {
      await client.query(
        `INSERT INTO extraction_budget_files (user_id, project_id, file_hash, last_seen_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, project_id, file_hash)
         DO UPDATE SET last_seen_at = GREATEST(extraction_budget_files.last_seen_at,EXCLUDED.last_seen_at)`,
        [params.userId, params.projectId, fileHash, now],
      );
    }

    if (snippetBytes > 0) {
      await client.query(
        `INSERT INTO extraction_budget_bytes (id, user_id, project_id, snippet_bytes, recorded_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [crypto.randomUUID(), params.userId, params.projectId, snippetBytes, now],
      );
    }

    await client.query("COMMIT");
    return {
      allowed: true,
      uniqueFiles24h: projectedUniqueFiles,
      bytes24h: projectedBytes,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function checkAndRecordSimilarityFingerprint(
  pool: Pool,
  params: {
    userId: string;
    projectId: string;
    simhash64: string;
    shingleHashes: readonly string[];
    now?: Date;
  },
): Promise<{ blocked: boolean; nearDuplicatesCount: number }> {
  const now = params.now ?? new Date();
  const cutoff = new Date(now.getTime() - SIMILARITY_WINDOW_MS);
  const lockKey = `${params.userId}:${params.projectId}`;
  const shingles = Array.from(params.shingleHashes);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(3001, hashtext($1))", [lockKey]);

    const recent = await client.query<{
      simhash64: string;
      shingle_hashes: string[] | null;
    }>(
      `SELECT simhash64, shingle_hashes
       FROM query_fingerprints
       WHERE user_id = $1 AND project_id = $2 AND created_at >= $3`,
      [params.userId, params.projectId, cutoff],
    );

    let priorMatches = 0;
    for (const row of recent.rows) {
      const priorShingles = row.shingle_hashes ?? [];
      const simhashClose =
        hammingDistance64(row.simhash64, params.simhash64) <= SIMHASH_NEAR_DUPLICATE_MAX_DISTANCE;
      const jaccardClose =
        shingles.length > 0 &&
        priorShingles.length > 0 &&
        jaccardSimilarity(priorShingles, shingles) >= JACCARD_NEAR_DUPLICATE_MIN_SCORE;

      if (simhashClose || jaccardClose) {
        priorMatches += 1;
      }
    }

    await client.query(
      `INSERT INTO query_fingerprints (id, user_id, project_id, simhash64, shingle_hashes, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [crypto.randomUUID(), params.userId, params.projectId, params.simhash64, shingles, now],
    );

    await client.query("COMMIT");

    const nearDuplicatesCount = priorMatches + 1;
    return {
      blocked: nearDuplicatesCount >= NEAR_DUPLICATE_BLOCK_THRESHOLD,
      nearDuplicatesCount,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export const quotaRepo = {
  reserveRequestQuota,
  chargeExtractionBudget,
  checkAndRecordSimilarityFingerprint,
};
