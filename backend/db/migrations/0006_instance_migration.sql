-- R11 candidate version/core migration transaction (prepared -> switched -> rolled_back).
CREATE TABLE instance_migration (
  id                TEXT PRIMARY KEY,
  instance_id       TEXT NOT NULL REFERENCES instance (id) ON DELETE RESTRICT,
  from_mc_version   TEXT,
  from_core         TEXT,
  from_core_version TEXT,
  to_mc_version     TEXT NOT NULL,
  to_core           TEXT NOT NULL,
  to_core_version   TEXT,
  state             TEXT NOT NULL CHECK (state IN ('prepared','switched','rolled_back','failed')),
  candidate_dir     TEXT NOT NULL,
  backup_dir        TEXT,
  compatibility_json TEXT,
  created_at_ms     INTEGER NOT NULL,
  updated_at_ms     INTEGER NOT NULL
);
CREATE INDEX idx_instance_migration_instance ON instance_migration (instance_id, created_at_ms DESC);
