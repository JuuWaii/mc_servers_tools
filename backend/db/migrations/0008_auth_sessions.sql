-- R6: short-lived remote sessions (token hash only), revocable, instance-scoped.
CREATE TABLE auth_session (
  id               TEXT PRIMARY KEY,
  token_hash       TEXT NOT NULL UNIQUE,
  actor            TEXT NOT NULL,
  client_name      TEXT,
  scopes_json      TEXT NOT NULL,
  instance_ids_json TEXT,
  created_at_ms    INTEGER NOT NULL,
  expires_at_ms    INTEGER NOT NULL,
  revoked_at_ms    INTEGER
);
CREATE INDEX idx_auth_session_expiry ON auth_session (expires_at_ms);
