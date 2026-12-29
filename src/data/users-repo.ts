import crypto from "node:crypto";
import type { Pool } from "pg";
import { hashPassword } from "../security/crypto";

export type UserRole = "admin" | "member";
export type UserStatus = "active" | "disabled";

export interface UserRecord {
  id: string;
  username: string;
  passwordHash: string;
  role: UserRole;
  status: UserStatus;
  createdAt: Date;
  updatedAt: Date;
}

export type PublicUserRecord = Omit<UserRecord, "passwordHash">;

interface UserRow {
  id: string;
  username: string;
  password_hash: string;
  role: UserRole;
  status: UserStatus;
  created_at: Date;
  updated_at: Date;
}

const USERNAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._@-]{2,63}$/;
const MIN_BOOTSTRAP_PASSWORD_LENGTH = 12;

function mapUserRow(row: UserRow): UserRecord {
  return {
    id: row.id,
    username: row.username,
    passwordHash: row.password_hash,
    role: row.role,
    status: row.status,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}

function mapPublicUserRow(row: Omit<UserRow, "password_hash">): PublicUserRecord {
  return {
    id: row.id,
    username: row.username,
    role: row.role,
    status: row.status,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}

export async function createUser(
  pool: Pool,
  input: {
    username: string;
    passwordHash: string;
    role: UserRole;
    status?: UserStatus;
  },
): Promise<UserRecord> {
  const id = crypto.randomUUID();
  const status: UserStatus = input.status ?? "active";
  const result = await pool.query<UserRow>(
    `INSERT INTO users (id, username, password_hash, role, status)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, username, password_hash, role, status, created_at, updated_at`,
    [id, input.username.trim(), input.passwordHash, input.role, status],
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error("Failed to insert user record");
  }
  return mapUserRow(row);
}

export async function findUserByUsername(pool: Pool, username: string): Promise<UserRecord | null> {
  const result = await pool.query<UserRow>(
    `SELECT id, username, password_hash, role, status, created_at, updated_at
     FROM users
     WHERE username = $1`,
    [username.trim()],
  );
  const row = result.rows[0];
  return row ? mapUserRow(row) : null;
}

export async function findUserById(pool: Pool, id: string): Promise<UserRecord | null> {
  const result = await pool.query<UserRow>(
    `SELECT id, username, password_hash, role, status, created_at, updated_at
     FROM users
     WHERE id = $1`,
    [id],
  );
  const row = result.rows[0];
  return row ? mapUserRow(row) : null;
}

export async function listUsers(pool: Pool): Promise<PublicUserRecord[]> {
  const result = await pool.query<Omit<UserRow, "password_hash">>(
    `SELECT id, username, role, status, created_at, updated_at
     FROM users
     ORDER BY created_at ASC, username ASC`,
  );
  return result.rows.map(mapPublicUserRow);
}

export class LastAdminError extends Error {}
export async function updateUserStatusAndRole(
  pool: Pool,
  id: string,
  updates: { role?: UserRole; status?: UserStatus },
): Promise<UserRecord | null> {
  const sets: string[] = [];
  const values: unknown[] = [];

  if (updates.role !== undefined) {
    values.push(updates.role);
    sets.push(`role = $${values.length}`);
  }
  if (updates.status !== undefined) {
    values.push(updates.status);
    sets.push(`status = $${values.length}`);
  }

  if (sets.length === 0) {
    return findUserById(pool, id);
  }

  sets.push("updated_at = NOW()");
  values.push(id);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(4001)");
    if (updates.role === "member" || updates.status === "disabled") {
      const admins = await client.query<{ id: string }>(
        "SELECT id FROM users WHERE role='admin' AND status='active'",
      );
      if (admins.rows.length === 1 && admins.rows[0]?.id === id) throw new LastAdminError();
    }
    const result = await client.query<UserRow>(
      `UPDATE users
     SET ${sets.join(", ")}
     WHERE id = $${values.length}
     RETURNING id, username, password_hash, role, status, created_at, updated_at`,
      values,
    );
    await client.query("COMMIT");
    const row = result.rows[0];
    return row ? mapUserRow(row) : null;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

export async function countAdmins(pool: Pool): Promise<number> {
  const result = await pool.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM users WHERE role = 'admin'`,
  );
  return result.rows[0]?.cnt ?? 0;
}

export async function bootstrapAdmin(
  pool: Pool,
  opts: { username: string; password: string },
): Promise<{ created: boolean; userId?: string; reason?: string }> {
  const username = opts.username.trim();
  if (!USERNAME_REGEX.test(username)) {
    return { created: false, reason: "invalid_username" };
  }
  if (typeof opts.password !== "string" || opts.password.length < MIN_BOOTSTRAP_PASSWORD_LENGTH) {
    return { created: false, reason: "weak_password" };
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(4001)");

    const adminCount = await client.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM users WHERE role = 'admin'`,
    );
    if ((adminCount.rows[0]?.cnt ?? 0) > 0) {
      await client.query("ROLLBACK");
      return { created: false, reason: "admin_already_exists" };
    }

    const id = crypto.randomUUID();
    const passwordHash = hashPassword(opts.password);
    await client.query(
      `INSERT INTO users (id, username, password_hash, role, status)
       VALUES ($1, $2, $3, 'admin', 'active')`,
      [id, username, passwordHash],
    );

    await client.query("COMMIT");
    return { created: true, userId: id };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export const usersRepo = {
  createUser,
  findUserByUsername,
  findUserById,
  listUsers,
  updateUserStatusAndRole,
  countAdmins,
  bootstrapAdmin,
};
