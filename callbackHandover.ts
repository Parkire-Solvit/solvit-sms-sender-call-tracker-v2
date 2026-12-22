import type { DbAdapter } from "./db";
import { computeCallbackJobsActivity } from "./insuranceCallbacks";

const lifecycle = `
 SELECT j.id, j.vehicle_reg, j.vehicle_reg_raw, j.client_name, j.client_phone, j.client_phone_raw,
        j.channel_partner, j.assigned_agent_id, j.status, j.latest_outcome, j.archived_at, j.held_at,
        j.initiated_date, j.updated_at, j.brian_reason,
        to_char(j.initiated_date AT TIME ZONE 'Africa/Nairobi','YYYY-MM-DD') AS started,
        (now() AT TIME ZONE 'Africa/Nairobi')::date -
         (j.initiated_date AT TIME ZONE 'Africa/Nairobi')::date AS age,
        s.handover_days AS days,
        (SELECT comment FROM callback_job_logs WHERE callback_job_id=j.id ORDER BY created_at DESC,id DESC LIMIT 1) AS remarks
 FROM callback_jobs j CROSS JOIN callback_settings s WHERE s.id=1`;

export function eligible(row: any) {
  return !row.held_at && !row.archived_at && (row.latest_outcome === "MAX_ATTEMPTS_REACHED" ||
    (row.status === "AMBER" && row.age != null && row.age > row.days));
}

export async function handoverReport(db: DbAdapter) {
  const rows = await db.queryAll(lifecycle + " ORDER BY j.initiated_date, j.id");
  const activity = await computeCallbackJobsActivity(db, rows.filter(eligible));
  const imports = await db.queryAll("SELECT file_name, imported_at, imported_by, row_count_total, new_records_count, auto_closed_absent_count, reverted_at FROM callback_imports ORDER BY id DESC LIMIT 10");
  const recovery = await db.queryOne("SELECT saved_at, cardinality(held_ids) AS held, jsonb_array_length(records->'jobs') AS backed FROM callback_recovery_20261218");
  return { imports, recovery, rows: rows.map(row => ({
    ...row, ...activity.get(row.id), eligible: eligible(row)
  })) };
}

export async function changeHandover(db: DbAdapter, body: any, actor: string) {
  const {action, items, partner, month} = body;
  if (!["archive","restore"].includes(action) || !Array.isArray(items) || !items.length ||
      items.length > 5000 || new Set(items.map(i=>String(i.id))).size !== items.length ||
      items.some(i=>!/^\d+$/.test(String(i.id)))) throw new Error("Invalid selection");
  if (action === "archive" && (body.shared !== true || !partner || partner === "Unassigned Partner"))
    throw new Error("Confirm client sharing first.");
  return db.transaction(async tx => {
    await tx.queryOne("SELECT pg_advisory_xact_lock(73461021)");
    const ids = items.map(i=>String(i.id));
    const rows = await tx.queryAll(lifecycle + " AND j.id=ANY(?::bigint[]) ORDER BY j.id FOR UPDATE OF j", [ids]);
    const versions = new Map(items.map(i=>[String(i.id), i.updated_at]));
    if (rows.length !== ids.length || rows.some(r =>
      new Date(r.updated_at).toISOString() !== versions.get(String(r.id)) ||
      (action === "archive" ? !eligible(r) || r.channel_partner !== partner ||
        (r.started?.slice(0,7) || "Unknown") !== month || r.days !== body.days :
        !r.archived_at && !r.held_at))) throw new Error("Selection changed. Refresh before continuing.");
    await tx.execute(`INSERT INTO callback_handovers(job_id,action,actor,details)
      SELECT j.id,?,?,jsonb_build_object('partner',channel_partner,'status',status,'outcome',latest_outcome,
      'initiated',initiated_date,'held',held_at,'archived',archived_at,'days',?::int)
      FROM callback_jobs j WHERE id=ANY(?::bigint[])`,[action,actor,rows[0].days,ids]);
    await tx.execute(`UPDATE callback_jobs SET archived_at=${action==="archive"?"now()":"NULL"},
      held_at=NULL, updated_at=now() WHERE id=ANY(?::bigint[])`,[ids]);
    return {changed: rows.length};
  });
}
