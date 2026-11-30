-- Durable marker for the one-time panel TLS-mode safety migration.
-- The runtime inserts the singleton row in the same SQLite transaction that
-- invalidates legacy credentials; a file marker is never trusted.
CREATE TABLE panel_tls_mode (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mode TEXT NOT NULL CHECK (mode = 'tls-v1'),
  migrated_at_ms INTEGER NOT NULL,
  revoked_count INTEGER NOT NULL CHECK (revoked_count >= 0)
);
