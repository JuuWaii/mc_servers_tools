-- R114 private single-use start-attempt ledger scoped once-ever per migration.
-- Prepared/claimed markers only; no launch, gate, process or receipt authority.
CREATE TABLE instance_start_attempt (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL REFERENCES instance (id) ON DELETE RESTRICT,
  migration_id TEXT NOT NULL REFERENCES instance_migration (id) ON DELETE RESTRICT,
  config_evidence_sha256 TEXT NOT NULL CHECK (
    length(config_evidence_sha256) = 64 AND config_evidence_sha256 NOT GLOB '*[^0-9a-f]*'
  ),
  config_evidence_version INTEGER NOT NULL CHECK (config_evidence_version = 1),
  operation_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('prepared','claimed')),
  prepared_at_ms INTEGER NOT NULL,
  claimed_at_ms INTEGER,
  UNIQUE (migration_id),
  UNIQUE (instance_id, operation_id)
);
CREATE INDEX idx_start_attempt_instance_state ON instance_start_attempt (instance_id, state);
