-- R11: process identity for safe stop/kill (args + OS start time + boot epoch).
ALTER TABLE instance_process ADD COLUMN proc_start_text TEXT;
ALTER TABLE instance_process ADD COLUMN argv_hash TEXT;
ALTER TABLE instance_process ADD COLUMN boot_epoch TEXT;
CREATE INDEX idx_instance_process_java ON instance_process (bound_java_path);
