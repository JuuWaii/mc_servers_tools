-- Soft delete/tombstone: deleted instances are hidden from list/get but their
-- audit and retained data (trash) stay until explicitly purged.
ALTER TABLE instance ADD COLUMN deleted_at_ms INTEGER;
CREATE INDEX idx_instance_deleted ON instance (deleted_at_ms);
