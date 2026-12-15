-- No setting row means off. The opt-in and its bounded index live in the
-- daemon's single-writer database, independently of the download cache.
CREATE TABLE transfer_history_setting (
  enabled INTEGER PRIMARY KEY CHECK (enabled = 1)
) STRICT;

CREATE TABLE transfer_history (
  seq INTEGER PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1 REFERENCES transfer_history_setting(enabled) ON DELETE CASCADE,
  operation_id TEXT NOT NULL UNIQUE REFERENCES operation(id) ON DELETE CASCADE,
  ended_at_ms INTEGER NOT NULL CHECK (ended_at_ms BETWEEN 0 AND 8640000000000000),
  elapsed_ms INTEGER NOT NULL CHECK (elapsed_ms BETWEEN 0 AND 9007199254740991),
  received_bytes INTEGER CHECK (received_bytes BETWEEN 0 AND 9007199254740991),
  resumed_bytes INTEGER CHECK (resumed_bytes BETWEEN 1 AND 9007199254740991),
  library_json TEXT CHECK (length(library_json) <= 256),
  checksum TEXT NOT NULL CHECK (length(checksum) = 64)
) STRICT;

-- Even if a damaged/restored database contains orphaned rows, a fresh
-- opt-in must start empty. An idempotent PUT on an enabled store is ignored.
CREATE TRIGGER transfer_history_opt_in AFTER INSERT ON transfer_history_setting
BEGIN
  DELETE FROM transfer_history;
END;

-- Insertion and eviction commit together. Row order, not wall-clock time
-- or operation creation order, determines the most recent completions.
CREATE TRIGGER transfer_history_trim AFTER INSERT ON transfer_history
BEGIN
  DELETE FROM transfer_history WHERE seq < (
    SELECT seq FROM transfer_history ORDER BY seq DESC LIMIT 1 OFFSET 49
  );
END;
