ALTER TABLE callback_jobs ADD COLUMN held_at timestamptz, ADD COLUMN archived_at timestamptz;
ALTER TABLE callback_settings ADD COLUMN handover_days integer NOT NULL DEFAULT 60 CHECK (handover_days BETWEEN 1 AND 3650);
CREATE TABLE callback_handovers (
 id bigserial PRIMARY KEY, job_id bigint NOT NULL, action text NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT now(), actor text NOT NULL, details jsonb NOT NULL
);
CREATE VIEW queued_callback_jobs AS SELECT * FROM callback_jobs WHERE held_at IS NULL AND archived_at IS NULL;

-- One-time incident snapshot and reversible hold. Fresh databases and later imports are untouched.
CREATE TABLE callback_recovery_20261218 (
 saved_at timestamptz DEFAULT now(), records jsonb NOT NULL, held_ids bigint[] NOT NULL DEFAULT '{}'
);
DO $recovery$
BEGIN
 IF (SELECT count(*) FROM callback_jobs)=966 AND
    (SELECT count(*) FROM callback_jobs WHERE id BETWEEN 721 AND 966 AND created_by_import_id IS NULL
      AND first_imported_at >= '2026-12-18 09:12:11+00' AND first_imported_at < '2026-12-18 09:12:19+00')=246 AND
    (SELECT max(id) FROM callback_imports)=5 AND EXISTS (SELECT FROM callback_imports WHERE id=5
      AND imported_at='2026-11-11 07:46:27.379546+00' AND reverted_at IS NULL)
 THEN
   INSERT INTO callback_recovery_20261218(records)
   SELECT jsonb_build_object('jobs',(SELECT jsonb_agg(j) FROM callback_jobs j),
    'phones',(SELECT jsonb_agg(p) FROM callback_job_phones p),
    'history',(SELECT jsonb_agg(l) FROM callback_job_logs l),
    'imports',(SELECT jsonb_agg(i) FROM callback_imports i));
   WITH contacts AS MATERIALIZED (
     SELECT right(regexp_replace(target_phone,'[^0-9]','','g'),9) ph,
            regexp_replace(upper(reg_no),'[^A-Z0-9]','','g') reg
     FROM events WHERE timestamp >= '2026-12-18 09:12:11+00'
   ), held AS (
     UPDATE callback_jobs j SET held_at=now()
     WHERE j.id BETWEEN 721 AND 966 AND status='AMBER' AND latest_outcome IS NULL
       AND j.last_seen_in_import_at < '2026-12-18 10:18:00+00'
       AND NOT EXISTS (SELECT FROM callback_job_logs l WHERE l.callback_job_id=j.id)
       AND NOT EXISTS (SELECT FROM callback_job_phones p WHERE p.callback_job_id=j.id AND source NOT IN ('IMPORT','PRIMARY'))
       AND NOT EXISTS (SELECT FROM contacts WHERE reg=regexp_replace(upper(j.vehicle_reg),'[^A-Z0-9]','','g')
         OR ph=right(j.client_phone,9) OR ph IN (SELECT phone_normalised FROM callback_job_phones WHERE callback_job_id=j.id))
     RETURNING id
   ) UPDATE callback_recovery_20261218 SET held_ids=ARRAY(SELECT id FROM held);
   IF EXISTS(SELECT FROM callback_recovery_20261218 WHERE cardinality(held_ids)>185) THEN
     UPDATE callback_jobs SET held_at=NULL WHERE held_at IS NOT NULL;
     UPDATE callback_recovery_20261218 SET held_ids='{}';
   END IF;
 END IF;
END $recovery$;
