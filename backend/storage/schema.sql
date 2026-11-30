-- storage 表 DDL 草案（供 backend/db 迁移合并；storage 模块不执行迁移、不建库）。
-- 约定（runtime 已确认）：单库 mc001.sqlite；表前缀 storage_；UUIDv7；epoch ms；RESTRICT。
-- 与 docs/STORAGE.md §3.1 保持一致；如 runtime 调整字段，以迁移文件为准。

CREATE TABLE storage_worlds (
  id                TEXT PRIMARY KEY,
  instance_id       TEXT NOT NULL REFERENCES instance(id) ON DELETE RESTRICT,
  rel_path          TEXT NOT NULL,
  level_name        TEXT,
  data_version      INTEGER,
  version_name      TEXT,
  level_fingerprint TEXT NOT NULL,
  kind              TEXT NOT NULL DEFAULT 'discovered',
  status            TEXT NOT NULL DEFAULT 'active',
  first_seen_at_ms  INTEGER NOT NULL,
  last_seen_at_ms   INTEGER NOT NULL,
  UNIQUE (instance_id, rel_path)
);
CREATE INDEX idx_storage_worlds_instance ON storage_worlds(instance_id);
CREATE INDEX idx_storage_worlds_fingerprint ON storage_worlds(instance_id, level_fingerprint);

CREATE TABLE storage_snapshots (
  id                  TEXT PRIMARY KEY,
  instance_id         TEXT NOT NULL REFERENCES instance(id) ON DELETE RESTRICT,
  world_id            TEXT NOT NULL REFERENCES storage_worlds(id) ON DELETE RESTRICT,
  kind                TEXT NOT NULL,
  consistency         TEXT NOT NULL,
  state               TEXT NOT NULL,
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
  java_verified       INTEGER,
  server_jar_sha256   TEXT,
  manifest_format     INTEGER NOT NULL DEFAULT 1,
  manifest_path       TEXT,
  manifest_sha256     TEXT,
  total_files         INTEGER NOT NULL DEFAULT 0,
  total_bytes         INTEGER NOT NULL DEFAULT 0,
  clone_used          INTEGER NOT NULL DEFAULT 0,
  warnings_json       TEXT,
  error_code          TEXT,
  error_message       TEXT,
  parent_snapshot_id  TEXT REFERENCES storage_snapshots(id) ON DELETE RESTRICT,
  CHECK (state IN ('creating','ready','failed','deleting','deleted'))
);
CREATE INDEX idx_storage_snapshots_instance_created ON storage_snapshots(instance_id, created_at_ms DESC);
CREATE INDEX idx_storage_snapshots_world ON storage_snapshots(world_id, created_at_ms DESC);

CREATE TABLE storage_restore_jobs (
  id                      TEXT PRIMARY KEY,
  instance_id             TEXT NOT NULL REFERENCES instance(id) ON DELETE RESTRICT,
  snapshot_id             TEXT NOT NULL REFERENCES storage_snapshots(id) ON DELETE RESTRICT,
  target_world_id         TEXT NOT NULL REFERENCES storage_worlds(id) ON DELETE RESTRICT,
  mode                    TEXT NOT NULL,
  state                   TEXT NOT NULL,
  pre_restore_snapshot_id TEXT REFERENCES storage_snapshots(id) ON DELETE RESTRICT,
  started_at_ms           INTEGER,
  finished_at_ms          INTEGER,
  checks_json             TEXT,
  error_code              TEXT,
  error_message           TEXT
);
CREATE INDEX idx_storage_restore_jobs_instance ON storage_restore_jobs(instance_id, started_at_ms DESC);
