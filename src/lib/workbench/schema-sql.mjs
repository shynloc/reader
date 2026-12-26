export const statements = [
  `CREATE TABLE IF NOT EXISTS wb_users (id TEXT PRIMARY KEY, owner_slot INTEGER NOT NULL DEFAULT 1 UNIQUE CHECK(owner_slot=1), email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, password_hash TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS wb_sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES wb_users(id) ON DELETE CASCADE, expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
  `CREATE INDEX IF NOT EXISTS wb_sessions_expiry ON wb_sessions(expires_at)`,
  `CREATE TABLE IF NOT EXISTS wb_agents (id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, scopes JSONB NOT NULL DEFAULT '[]'::jsonb, revoked_at TIMESTAMPTZ, last_used_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS wb_records (id TEXT PRIMARY KEY, kind TEXT NOT NULL, data JSONB NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(data)='object'), revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), deleted_at TIMESTAMPTZ)`,
  `CREATE INDEX IF NOT EXISTS wb_records_kind_date ON wb_records(kind,updated_at DESC) WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS wb_records_data ON wb_records USING GIN(data)`,
  `CREATE TABLE IF NOT EXISTS wb_article_ingest_keys (key TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('identity','origin','observed')), article_id TEXT REFERENCES wb_records(id) ON DELETE SET NULL, url TEXT NOT NULL DEFAULT '', source_id TEXT NOT NULL DEFAULT '', details JSONB NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(details)='object'), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
  `CREATE INDEX IF NOT EXISTS wb_article_ingest_article ON wb_article_ingest_keys(article_id)`,
  `CREATE INDEX IF NOT EXISTS wb_article_ingest_source ON wb_article_ingest_keys(source_id) WHERE kind='origin'`,
  `CREATE TABLE IF NOT EXISTS wb_record_versions (record_id TEXT NOT NULL REFERENCES wb_records(id) ON DELETE CASCADE, revision INTEGER NOT NULL, data JSONB NOT NULL, actor_id TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY(record_id,revision))`,
  `CREATE TABLE IF NOT EXISTS wb_record_secrets (record_id TEXT PRIMARY KEY REFERENCES wb_records(id) ON DELETE CASCADE, encrypted TEXT NOT NULL, names JSONB NOT NULL DEFAULT '[]'::jsonb, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS wb_idempotency (actor_id TEXT NOT NULL, operation TEXT NOT NULL, key TEXT NOT NULL, fingerprint TEXT NOT NULL, result JSONB NOT NULL DEFAULT '{}'::jsonb, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY(actor_id,operation,key))`,
  `CREATE TABLE IF NOT EXISTS wb_audit (id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, actor_type TEXT NOT NULL, actor_name TEXT NOT NULL, action TEXT NOT NULL, resource_kind TEXT NOT NULL DEFAULT '', resource_id TEXT NOT NULL DEFAULT '', details JSONB NOT NULL DEFAULT '{}'::jsonb, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
  `CREATE INDEX IF NOT EXISTS wb_audit_created ON wb_audit(created_at DESC)`
];
