// tests/migrationUnreturnedCallDuration.test.ts
import fs from "node:fs";
import path from "node:path";

function assert(condition: boolean, message: string) {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

console.log("Running tests for the unreturned-call duration migration...");
const sql = fs.readFileSync(path.join(process.cwd(), "migrations", "20261222T1000_unreturned_call_min_duration.sql"), "utf8");
assert(/ALTER TABLE system_settings ADD COLUMN IF NOT EXISTS unreturned_call_min_duration INTEGER NOT NULL DEFAULT 30/.test(sql), "adds the setting with a 30 second default");
assert(!/\bDROP\b|\bDELETE\b|\bTRUNCATE\b/i.test(sql.replace(/--.*$/gm, "")), "the migration never removes data");
console.log("All unreturned-call duration migration tests passed!");

const sql2 = fs.readFileSync(path.join(process.cwd(), "migrations", "20261222T1100_agent_app_version_and_unreturned_periods.sql"), "utf8");
for (const column of ["app_version_code INTEGER", "app_version_name VARCHAR(50)", "app_version_seen_at TIMESTAMPTZ"]) {
  assert(sql2.includes(`ALTER TABLE agents ADD COLUMN IF NOT EXISTS ${column}`), `agents gets ${column}`);
}
assert(/latest_app_version_code INTEGER NOT NULL DEFAULT 3/.test(sql2), "latest app version defaults to 3");
assert(/unreturned_stale_after_days INTEGER NOT NULL DEFAULT 14/.test(sql2), "stale limit defaults to 14 days");
assert(!/\bDROP\b|\bDELETE\b|\bTRUNCATE\b/i.test(sql2.replace(/--.*$/gm, "")), "the second migration never removes data");
console.log("The agent app version migration tests passed!");
