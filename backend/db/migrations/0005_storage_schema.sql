-- Storage domain schema (docs/STORAGE.md §3.1), merged by runtime.
-- FK target is `instance(id)` (our table name); storage does not own migrations.
CREATE TABLE storage_worlds (
  id                TEXT PRIMARY KEY,
  instance_id       TEXT NOT NULL REFERENCES instance (id) ON DELETE RESTRICT,
  rel_path          TEXT NOT NULL,
  level_name        TEXT,
  data_version      INTEGER,
  version_name      TEXT,
  level_fingerprint TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','missing','candidate')),
  first_seen_at_ms  INTEGER NOT NULL,
  last_seen_at_ms   INTEGER NOT NULL,
  UNIQUE (instance_id, rel_path)
);
CREATE INDEX idx_storage_worlds_instance ON storage_worlds (instance_id);
CREATE INDEX idx_storage_worlds_fingerprint ON storage_worlds (instance_id, level_fingerprint);

CREATE TABLE storage_snapshots (
  id                  TEXT PRIMARY KEY,
  instance_id         TEXT NOT NULL REFERENCES instance (id) ON DELETE RESTRICT,
  world_id            TEXT NOT NULL REFERENCES storage_worlds (id) ON DELETE RESTRICT,
  kind                TEXT NOT NULL CHECK (kind IN ('manual','scheduled','pre_restore','pre_upgrade','post_stop')),
  consistency         TEXT NOT NULL CHECK (consistency IN ('quiesced','stopped','unknown')),
  state               TEXT NOT NULL CHECK (state IN ('creating','ready','failed','deleting','deleted')),
  created_at_ms       INTEGER NOT NULL,
  completed_at_ms     INTEGER,
  game_version        TEXT,
  core_type           TEXT,
  core_version        TEXT,
  loader_type         TEXT,
  loader_version      TEXT,
  java_runtime_id     TEXT,
  java_vendor         TEXT,
  java_build          TEXT,
  java_arch           TEXT,
  java_verified       INTEGER CHECK (java_verified IN (0,1)),
  server_jar_sha256   TEXT,
  manifest_format     INTEGER NOT NULL DEFAULT 1,
  manifest_path       TEXT NOT NULL,
  manifest_sha256     TEXT NOT NULL,
  total_files         INTEGER NOT NULL,
  total_bytes         INTEGER NOT NULL,
  clone_used          INTEGER NOT NULL DEFAULT 0 CHECK (clone_used IN (0,1)),
  error_code          TEXT,
  error_message       TEXT,
  parent_snapshot_id  TEXT REFERENCES storage_snapshots (id) ON DELETE RESTRICT
);
CREATE INDEX idx_storage_snapshots_instance_created ON storage_snapshots (instance_id, created_at_ms DESC);
CREATE INDEX idx_storage_snapshots_world ON storage_snapshots (world_id, created_at_ms DESC);

CREATE TABLE storage_restore_jobs (
  id                      TEXT PRIMARY KEY,
  instance_id             TEXT NOT NULL REFERENCES instance (id) ON DELETE RESTRICT,
  snapshot_id             TEXT NOT NULL REFERENCES storage_snapshots (id) ON DELETE RESTRICT,
  target_world_id         TEXT NOT NULL REFERENCES storage_worlds (id) ON DELETE RESTRICT,
  mode                    TEXT NOT NULL CHECK (mode IN ('sandbox','production')),
  state                   TEXT NOT NULL CHECK (state IN ('pending','running','verifying','swapping','done','failed','cancelled')),
  pre_restore_snapshot_id TEXT REFERENCES storage_snapshots (id) ON DELETE RESTRICT,
  started_at_ms           INTEGER,
  finished_at_ms          INTEGER,
  checks_json             TEXT,
  error_code              TEXT,
  error_message           TEXT
);
CREATE INDEX idx_storage_restore_jobs_instance ON storage_restore_jobs (instance_id, started_at_ms DESC);

CREATE TABLE storage_schedules (
  id             TEXT PRIMARY KEY,
  instance_id    TEXT NOT NULL REFERENCES instance (id) ON DELETE RESTRICT,
  kind           TEXT NOT NULL CHECK (kind IN ('save','snapshot')),
  rrule_json     TEXT NOT NULL,
  retention_json TEXT,
  enabled        INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  next_run_at_ms INTEGER,
  last_run_at_ms INTEGER
);
