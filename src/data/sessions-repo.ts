import crypto from "node:crypto";
import type { Pool } from "pg";

export interface SessionRecord {
  id: string;
  userId: string;
  tokenHash: string;
  csrfToken: string;
  expiresAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
}

interface SessionRow {
  id: string;
  user_id: string;
  token_hash: string;
  csrf_token: string;
  expires_at: Date;
  revoked_at: Date | null;
  created_at: Date;
}

function mapSessionRow(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    userId: row.user_id,
    tokenHash: row.token_hash,
    csrfToken: row.csrf_token,
    expiresAt: new Date(row.expires_at),
    revokedAt: row.revoked_at ? new Date(row.revoked_at) : null,
    createdAt: new Date(row.created_at),
  };
}

export async function createSession(
  pool: Pool,
  input: {
    userId: string;
    tokenHash: string;
    csrfToken: string;
    expiresAt: Date;
  },
): Promise<SessionRecord> {
  const id = crypto.randomUUID();
  const result = await pool.query<SessionRow>(
    `INSERT INTO sessions (id, user_id, token_hash, csrf_token, expires_at)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, user_id, token_hash, csrf_token, expires_at, revoked_at, created_at`,
    [id, input.userId, input.tokenHash, input.csrfToken, input.expiresAt],
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error("Failed to create session record");
  }
  return mapSessionRow(row);
}

export async function findActiveSessionByTokenHash(
  pool: Pool,
  tokenHash: string,
  now: Date = new Date(),
): Promise<SessionRecord | null> {
  const result = await pool.query<SessionRow>(
    `SELECT id, user_id, token_hash, csrf_token, expires_at, revoked_at, created_at
     FROM sessions
     WHERE token_hash = $1
       AND revoked_at IS NULL
       AND expires_at > $2`,
    [tokenHash, now],
  );
  const row = result.rows[0];
  return row ? mapSessionRow(row) : null;
}

export async function revokeSession(
  pool: Pool,
  tokenHash: string,
  now: Date = new Date(),
): Promise<boolean> {
  const result = await pool.query(
    `UPDATE sessions
     SET revoked_at = $2
     WHERE token_hash = $1
       AND revoked_at IS NULL`,
    [tokenHash, now],
  );
  return (result.rowCount ?? 0) > 0;
}

export async function revokeAllUserSessions(
  pool: Pool,
  userId: string,
  now: Date = new Date(),
): Promise<number> {
  const result = await pool.query(
    `UPDATE sessions
     SET revoked_at = $2
     WHERE user_id = $1
       AND revoked_at IS NULL`,
    [userId, now],
  );
  return result.rowCount ?? 0;
}

export const sessionsRepo = {
  createSession,
  findActiveSessionByTokenHash,
  revokeSession,
  revokeAllUserSessions,
};
