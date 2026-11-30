CREATE TABLE instance_memory_settings (
  instance_id      TEXT PRIMARY KEY REFERENCES instance (id) ON DELETE CASCADE,
  initial_heap_mib INTEGER NOT NULL CHECK (initial_heap_mib BETWEEN 128 AND 65536),
  max_heap_mib     INTEGER NOT NULL CHECK (max_heap_mib BETWEEN initial_heap_mib AND 65536)
);
-- An absent settings row selects automatic mode. A pre-upgrade process has no
-- recorded launch limits; it still contributes to the available memory budget.
ALTER TABLE instance_process ADD COLUMN heap_mode TEXT CHECK (heap_mode IN ('auto', 'manual'));
ALTER TABLE instance_process ADD COLUMN initial_heap_mib INTEGER;
ALTER TABLE instance_process ADD COLUMN max_heap_mib INTEGER;
ALTER TABLE instance_process ADD COLUMN native_reserve_mib INTEGER;
