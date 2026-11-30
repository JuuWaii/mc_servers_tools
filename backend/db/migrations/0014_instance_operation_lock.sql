-- Single authoritative mutation gate per instance, separate from the process
-- lifetime lock (instance_lock). Used by start/core/config/storage writes.
CREATE TABLE instance_operation_lock (
  instance_id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL,
  owner_pid INTEGER NOT NULL,
  owner_boot_id TEXT,
  owner_start_text TEXT,
  owner_token TEXT NOT NULL UNIQUE,
  operation_id TEXT NOT NULL,
  acquired_at_ms INTEGER NOT NULL,
  heartbeat_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
);
