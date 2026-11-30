-- Migration trial must run on an independent port and record its owned PID.
ALTER TABLE instance_migration ADD COLUMN trial_pid INTEGER;
ALTER TABLE instance_migration ADD COLUMN trial_port INTEGER;
ALTER TABLE instance_migration ADD COLUMN trial_start_text TEXT;
ALTER TABLE instance_migration ADD COLUMN trial_started_at_ms INTEGER;
