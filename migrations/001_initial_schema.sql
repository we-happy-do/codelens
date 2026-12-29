-- CodeLens Initial Schema (v001)
-- Strictly sanitized metadata only: zero columns for raw questions, prompts,
-- model output, source snippets, file paths, or Wiki body text.

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_token TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS project_memberships (
  project_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (project_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_project_memberships_user_id ON project_memberships(user_id);

CREATE TABLE IF NOT EXISTS project_settings (
  project_id TEXT PRIMARY KEY,
  default_backend_id TEXT NOT NULL CHECK (default_backend_id IN ('opencode', 'agy', 'codex')),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS quota_buckets (
  scope_type TEXT NOT NULL CHECK (scope_type IN ('user_minute', 'user_hour', 'project_hour')),
  scope_key TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (scope_type, scope_key, window_start)
);

CREATE INDEX IF NOT EXISTS idx_quota_buckets_window_start ON quota_buckets(window_start);

CREATE TABLE IF NOT EXISTS extraction_budget_files (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  file_hash TEXT NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (user_id, project_id, file_hash)
);

CREATE INDEX IF NOT EXISTS idx_extraction_budget_files_lookup
  ON extraction_budget_files(user_id, project_id, last_seen_at);

CREATE TABLE IF NOT EXISTS extraction_budget_bytes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  snippet_bytes INTEGER NOT NULL CHECK (snippet_bytes >= 0),
  recorded_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_extraction_budget_bytes_lookup
  ON extraction_budget_bytes(user_id, project_id, recorded_at);

CREATE TABLE IF NOT EXISTS query_fingerprints (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  simhash64 TEXT NOT NULL,
  shingle_hashes TEXT[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_query_fingerprints_lookup
  ON query_fingerprints(user_id, project_id, created_at);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  project_id TEXT,
  action TEXT NOT NULL,
  backend_id TEXT CHECK (backend_id IS NULL OR backend_id IN ('opencode', 'agy', 'codex')),
  outcome TEXT NOT NULL,
  reason_code TEXT,
  candidate_file_count INTEGER CHECK (candidate_file_count IS NULL OR candidate_file_count >= 0),
  snippet_count INTEGER CHECK (snippet_count IS NULL OR snippet_count >= 0),
  snippet_bytes INTEGER CHECK (snippet_bytes IS NULL OR snippet_bytes >= 0),
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0)
);

CREATE INDEX IF NOT EXISTS idx_audit_events_created_at ON audit_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_project_id ON audit_events(project_id);
CREATE INDEX IF NOT EXISTS idx_audit_events_actor_user_id ON audit_events(actor_user_id);
