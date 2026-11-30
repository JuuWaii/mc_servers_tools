-- MC-001 M1 initial schema. Includes R10 (Java runtime isolation) and R11
-- (instance isolation) boundary tables from the first version, per ADR-0004.
-- The daemon is the single writer; migrations run once inside a transaction.

CREATE TABLE runtime_java (
  id             TEXT PRIMARY KEY,
  kind           TEXT NOT NULL CHECK (kind IN ('managed', 'user', 'system_detected')),
  vendor         TEXT NOT NULL,
  version_text   TEXT NOT NULL,
  major          INTEGER NOT NULL,
  arch           TEXT NOT NULL CHECK (arch IN ('arm64', 'x86_64', 'unknown')),
  abs_path       TEXT NOT NULL,
  real_path      TEXT NOT NULL,
  source_url     TEXT,
  source_kind    TEXT,
  sha256         TEXT,
  verified_at_ms INTEGER,
  state          TEXT NOT NULL CHECK (state IN ('staged', 'active', 'deprecated', 'missing')),
  pinned_by_user INTEGER NOT NULL DEFAULT 0 CHECK (pinned_by_user IN (0, 1)),
  created_at_ms  INTEGER NOT NULL,
  updated_at_ms  INTEGER NOT NULL
);
CREATE INDEX idx_runtime_java_state ON runtime_java (state);

CREATE TABLE instance (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  mc_version       TEXT NOT NULL,
  core             TEXT NOT NULL CHECK (core IN ('vanilla', 'paper', 'purpur', 'folia', 'fabric', 'forge', 'neoforge')),
  core_version     TEXT,
  loader           TEXT,
  loader_version   TEXT,
  root_dir         TEXT NOT NULL,
  java_binding_id  TEXT,
  server_port      INTEGER CHECK (server_port IS NULL OR (server_port BETWEEN 1 AND 65535)),
  state            TEXT NOT NULL CHECK (state IN ('stopped', 'starting', 'running', 'stopping', 'crashed', 'installing', 'restoring', 'unknown')),
  state_reason     TEXT,
  created_at_ms    INTEGER NOT NULL,
  updated_at_ms    INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_instance_port ON instance (server_port) WHERE server_port IS NOT NULL;
CREATE INDEX idx_instance_created ON instance (created_at_ms, id);

CREATE TABLE instance_java_binding (
  id                   TEXT PRIMARY KEY,
  instance_id          TEXT NOT NULL REFERENCES instance (id) ON DELETE RESTRICT,
  runtime_id           TEXT NOT NULL REFERENCES runtime_java (id) ON DELETE RESTRICT,
  resolved_abs_path    TEXT NOT NULL,
  resolved_vendor      TEXT NOT NULL,
  resolved_version     TEXT NOT NULL,
  resolved_arch        TEXT NOT NULL,
  resolved_at_ms       INTEGER NOT NULL,
  activated_at_ms      INTEGER,
  retired_at_ms        INTEGER,
  checksum             TEXT
);
CREATE INDEX idx_java_binding_instance ON instance_java_binding (instance_id, retired_at_ms);
CREATE INDEX idx_java_binding_runtime ON instance_java_binding (runtime_id, retired_at_ms);

CREATE TABLE instance_lock (
  instance_id    TEXT PRIMARY KEY REFERENCES instance (id) ON DELETE RESTRICT,
  owner_pid      INTEGER,
  owner_boot_id  TEXT,
  acquired_at_ms INTEGER
);

CREATE TABLE instance_process (
  instance_id      TEXT PRIMARY KEY REFERENCES instance (id) ON DELETE RESTRICT,
  pid              INTEGER NOT NULL,
  pgid             INTEGER,
  start_token      TEXT NOT NULL,
  bound_java_path  TEXT NOT NULL,
  started_at_ms    INTEGER NOT NULL
);

CREATE TABLE operation (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,
  instance_id   TEXT REFERENCES instance (id) ON DELETE RESTRICT,
  state         TEXT NOT NULL CHECK (state IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  progress_json TEXT,
  steps_json    TEXT,
  error_json    TEXT,
  cancellable   INTEGER NOT NULL DEFAULT 1 CHECK (cancellable IN (0, 1)),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX idx_operation_instance ON operation (instance_id, created_at_ms);

CREATE TABLE audit_log (
  id            TEXT PRIMARY KEY,
  instance_id   TEXT,
  actor         TEXT NOT NULL,
  action        TEXT NOT NULL,
  detail_json   TEXT,
  request_id    TEXT,
  result        TEXT NOT NULL CHECK (result IN ('ok', 'denied', 'error')),
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX idx_audit_instance ON audit_log (instance_id, created_at_ms);
CREATE INDEX idx_audit_created ON audit_log (created_at_ms);
