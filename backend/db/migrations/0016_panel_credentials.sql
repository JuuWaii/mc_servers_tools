-- R8 local DSH panel read-only credentials (task-34 slice).
-- Only hashes are stored; plaintext code/token never reach the database.
CREATE TABLE IF NOT EXISTS panel_credential (
  id TEXT PRIMARY KEY,
  credential_class TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  instance_ids_json TEXT NOT NULL,
  code_hash TEXT UNIQUE,
  code_expires_at_ms INTEGER,
  host_binding_hash TEXT,
  challenge_hash TEXT,
  actor TEXT NOT NULL,
  session_id TEXT,
  token_hash TEXT UNIQUE,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  used_at_ms INTEGER,
  revoked_at_ms INTEGER,
  last_used_at_ms INTEGER
);

CREATE INDEX IF NOT EXISTS panel_credential_token_hash_idx ON panel_credential(token_hash);
CREATE INDEX IF NOT EXISTS panel_credential_code_hash_idx ON panel_credential(code_hash);
CREATE INDEX IF NOT EXISTS panel_credential_expires_idx ON panel_credential(expires_at_ms);
