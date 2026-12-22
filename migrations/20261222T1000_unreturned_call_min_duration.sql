-- Minimum length, in seconds, of an outgoing call for it to count as a successful return of a missed inbound call.
-- Used only by the "Calls Not Returned" panel on the Call Activity homepage. It is deliberately separate from
-- min_connection_duration, which drives the existing compliance obligations and agent scores.
ALTER TABLE system_settings ADD COLUMN IF NOT EXISTS unreturned_call_min_duration INTEGER NOT NULL DEFAULT 30;
