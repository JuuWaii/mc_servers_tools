-- Out-of-band user EULA consent. Runtime never creates/edits eula.txt.
CREATE TABLE instance_eula_nonce (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  nonce_hash TEXT NOT NULL UNIQUE,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  consumed_at_ms INTEGER
);
CREATE INDEX idx_eula_nonce_instance ON instance_eula_nonce (instance_id);

CREATE TABLE instance_eula_consent (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  eula_file_sha256 TEXT NOT NULL,
  eula_content_sha256 TEXT NOT NULL,
  nonce_id TEXT NOT NULL,
  recorded_at_ms INTEGER NOT NULL,
  recorded_by TEXT NOT NULL,
  source TEXT NOT NULL,
  revoked_at_ms INTEGER
);
CREATE INDEX idx_eula_consent_instance ON instance_eula_consent (instance_id);
