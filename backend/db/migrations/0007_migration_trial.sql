-- R11: migration must carry a target artifact hash and pass a real trial run
-- before confirm; metadata-only copy is not a migration.
ALTER TABLE instance_migration ADD COLUMN artifact_json TEXT;
ALTER TABLE instance_migration ADD COLUMN trial_state TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE instance_migration ADD COLUMN trial_evidence TEXT;
ALTER TABLE instance_migration ADD COLUMN trial_at_ms INTEGER;
