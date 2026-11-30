-- R10: immutable Java launch snapshot for the running process. The process-bound
-- absolute path is authoritative for display; metadata is captured at spawn so a
-- later active binding change cannot relabel the running JVM.
ALTER TABLE instance_process ADD COLUMN bound_runtime_id TEXT;
ALTER TABLE instance_process ADD COLUMN bound_vendor TEXT;
ALTER TABLE instance_process ADD COLUMN bound_version TEXT;
ALTER TABLE instance_process ADD COLUMN bound_arch TEXT;
ALTER TABLE instance_process ADD COLUMN bound_at_ms INTEGER;
