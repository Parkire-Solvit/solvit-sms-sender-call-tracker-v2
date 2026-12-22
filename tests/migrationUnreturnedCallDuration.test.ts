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
