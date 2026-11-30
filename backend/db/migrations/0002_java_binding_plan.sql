-- R10: persist the effective launch plan with the immutable binding.
ALTER TABLE instance_java_binding ADD COLUMN launch_plan_json TEXT;
CREATE UNIQUE INDEX idx_java_binding_active ON instance_java_binding (instance_id) WHERE retired_at_ms IS NULL;
