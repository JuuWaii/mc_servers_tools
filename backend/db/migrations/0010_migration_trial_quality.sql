-- Distinguish generic process readiness from an actual Minecraft "Done (...)" line;
-- fixture trials must not license production confirm.
ALTER TABLE instance_migration ADD COLUMN trial_quality TEXT;
