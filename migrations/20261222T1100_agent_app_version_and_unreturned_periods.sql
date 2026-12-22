-- 1. Which version of the Android app each agent's phone last reported. Phones on older builds report nothing,
--    so these stay NULL until the agent installs a build that sends its version.
ALTER TABLE agents ADD COLUMN IF NOT EXISTS app_version_code INTEGER;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS app_version_name VARCHAR(50);
ALTER TABLE agents ADD COLUMN IF NOT EXISTS app_version_seen_at TIMESTAMPTZ;

-- 2. The newest app build agents should be running (an administrator raises this when a new build is released), and
--    how many days old an unreturned call must be before the Calls Not Returned panel treats it as stale.
ALTER TABLE system_settings ADD COLUMN IF NOT EXISTS latest_app_version_code INTEGER NOT NULL DEFAULT 3;
ALTER TABLE system_settings ADD COLUMN IF NOT EXISTS unreturned_stale_after_days INTEGER NOT NULL DEFAULT 14;
