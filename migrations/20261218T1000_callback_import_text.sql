-- Preserve the full registration key used for deduplication and the original Excel values.
ALTER TABLE callback_jobs
  ALTER COLUMN vehicle_reg TYPE TEXT,
  ALTER COLUMN vehicle_reg_raw TYPE TEXT,
  ALTER COLUMN client_phone_raw TYPE TEXT,
  ALTER COLUMN brian_reason TYPE TEXT;
