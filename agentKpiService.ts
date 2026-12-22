// V15 agentKpiService.ts
// Loads the data for the per-agent completeness KPI and pace advisor, one report per section.
import { DbAdapter } from "./db";
import { getSystemSettings } from "./settingsManager";
import {
  AgentKpi,
  AgentPace,
  ConversionStat,
  KPI_WINDOW_DAYS,
  KpiRecord,
  PACE_LOOKBACK_WORKING_DAYS,
  computeAgentKpis,
  computeAgentPace,
  computeConversion,
  lookbackStartMs,
} from "./agentKpi";
import {
  COUNTED_CALL_STATUSES,
  closeMaturedCallbackJobs,
  computeCallbackJobsActivity,
  getCallbackSettings,
  getValidCallbackAgents,
} from "./insuranceCallbacks";
import {
  closeMaturedPendingSubmissions,
  computePendingSubmissionActivity,
  getPendingSubmissionSettings,
  getValidSubmissionAgents,
  parseDbTimestamp,
  primaryPhoneOf,
} from "./pendingSubmissions";
import { ABSENT_CLOSE_OUTCOMES, PendingJobType, normalizeJobType } from "./pendingSubmissionOutcomes";
import { DATE_BASIS_COLUMNS, PendingDateRange, dateRangeBoundsMs, describeDateRange } from "./shared/pendingPerformance";

const DAY_MS = 86_400_000;

/** A Callbacks record closed GREEN with this outcome was closed by an upload, not by an agent. */
export const CALLBACK_UPLOAD_CLOSE_OUTCOMES: ReadonlyArray<string> = ["ABSENT_FROM_LATEST_EXPORT"];

export type KpiSection = "callbacks" | "pending_submissions";

export interface AgentKpiReport {
  section: KpiSection;
  generated_at: string;
  /** Null means all historical completed records are included. */
  window_days: number | null;
  pace_lookback_working_days: number;
  requirements: { calls: number; sms: number };
  /** Label for records closed because an upload no longer contained them. */
  upload_closed_label: string;
  unassigned_open: number;
  /**
   * Conversion of all records, whoever holds them. Pending Submissions: per job type, and records closed by an upload
   * are not counted as conversions (Agent conversion rate).
   */
  conversion?: ConversionStat;
  /** Pending Submissions: the date range applied, as text, or null when every record is included. */
  date_range?: string | null;
  agents: Array<AgentKpi & { pace: AgentPace; conversion?: ConversionStat }>;
}

const num = (v: unknown): number => Number(v);
const dateOnly = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Counted outgoing call times (ms) per agent, from `sinceMs` onwards. */
async function loadCallTimes(db: DbAdapter, agentIds: number[], sinceMs: number): Promise<Map<number, number[]>> {
  const out = new Map<number, number[]>();
  for (const id of agentIds) out.set(id, []);
  if (agentIds.length === 0) return out;
  const rows = await db.queryAll<{ agent_id: unknown; status: string | null; timestamp: unknown }>(
    `SELECT agent_id, status, timestamp FROM events
     WHERE agent_id IN (${agentIds.map(() => "?").join(", ")}) AND type = 'CALL' AND timestamp >= ?`,
    [...agentIds, dateOnly(sinceMs - DAY_MS)]
  );
  for (const r of rows) {
    if (!COUNTED_CALL_STATUSES.has(String(r.status ?? "").toUpperCase())) continue;
    const ms = parseDbTimestamp(r.timestamp);
    if (isNaN(ms) || ms < sinceMs) continue;
    out.get(num(r.agent_id))?.push(ms);
  }
  return out;
}

async function buildReport(
  db: DbAdapter,
  section: KpiSection,
  nowMs: number,
  agents: Array<{ id: number; name: string }>,
  records: KpiRecord[],
  req: { calls: number; sms: number },
  uploadClosedLabel: string,
  windowDays: number | null
): Promise<AgentKpiReport> {
  const sys = await getSystemSettings(db);
  const kpi = computeAgentKpis(records, agents, req, nowMs, windowDays);
  const lookStart = lookbackStartMs(nowMs, sys.working_hours_schedule, sys.clock_mode) ?? nowMs - 30 * DAY_MS;
  const callTimes = await loadCallTimes(db, agents.map((a) => a.id), lookStart);

  return {
    section,
    generated_at: new Date(nowMs).toISOString(),
    window_days: windowDays,
    pace_lookback_working_days: PACE_LOOKBACK_WORKING_DAYS,
    requirements: req,
    upload_closed_label: uploadClosedLabel,
    unassigned_open: kpi.unassigned_open,
    agents: kpi.agents.map((k) => ({
      ...k,
      pace: computeAgentPace({
        callTimesMs: callTimes.get(k.agent_id) ?? [],
        nowMs,
        schedule: sys.working_hours_schedule,
        clockMode: sys.clock_mode,
        calls_remaining: k.calls_remaining,
        sms_remaining: k.sms_remaining,
      }),
    })),
  };
}

// ---------------------------------------------------------------------------
// Pending Submissions
// ---------------------------------------------------------------------------

/** With a job type, only that type's jobs are counted (the two tabs of Pending Submissions have their own KPI). */
/** SQL condition (and its parameters) that keeps only the records inside the date range. Empty when there is no range. */
function dateRangeCondition(range: PendingDateRange | null | undefined): { sql: string; params: string[] } {
  if (!range || (!range.from && !range.to)) return { sql: "", params: [] };
  const column = DATE_BASIS_COLUMNS[range.basis];
  const { startMs, endMs } = dateRangeBoundsMs(range);
  const parts: string[] = [`${column} IS NOT NULL`];
  const params: string[] = [];
  if (startMs !== null) {
    parts.push(`${column} >= ?`);
    params.push(new Date(startMs).toISOString());
  }
  if (endMs !== null) {
    parts.push(`${column} < ?`);
    params.push(new Date(endMs).toISOString());
  }
  return { sql: parts.join(" AND "), params };
}

/**
 * With a job type, only that type's jobs are counted (the two tabs of Pending Submissions have their own KPI).
 * With a date range, only records whose date for the range's basis falls inside it are counted, with no 30-day
 * window; without one, the report is exactly as before.
 */
export async function getPendingSubmissionAgentKpis(
  db: DbAdapter,
  nowMs: number = Date.now(),
  jobType?: PendingJobType,
  range: PendingDateRange | null = null
): Promise<AgentKpiReport> {
  await closeMaturedPendingSubmissions(db);
  const settings = await getPendingSubmissionSettings(db);
  const agents = await getValidSubmissionAgents(db, settings.callback_team_tag);
  const lowerBound = dateOnly(nowMs - (KPI_WINDOW_DAYS + 1) * DAY_MS);
  const ranged = dateRangeCondition(range);

  const rows = await db.queryAll<any>(
    `SELECT id, assigned_agent_id, client_phone, solver_contact, vehicle_reg, status, latest_outcome, closed_at, schedule_date, first_imported_at, job_type, type_changed_at
     FROM pending_submission_jobs
     WHERE ${ranged.sql ? ranged.sql : "status = 'AMBER' OR (closed_at IS NOT NULL AND closed_at >= ?)"}`,
    ranged.sql ? ranged.params : [lowerBound]
  );
  const jobs = rows
    .map((r) => ({ ...r, id: num(r.id), assigned_agent_id: r.assigned_agent_id === null || r.assigned_agent_id === undefined ? null : num(r.assigned_agent_id) }))
    .filter((j) => jobType === undefined || normalizeJobType(j.job_type) === jobType);
  const open = jobs.filter((j) => j.status === "AMBER");
  const activity = await computePendingSubmissionActivity(db, open);

  const records: KpiRecord[] = jobs.map((j) => {
    const act = activity.get(j.id);
    return {
      agent_id: j.assigned_agent_id,
      customer_key: primaryPhoneOf(j) || String(j.client_phone),
      status: j.status,
      closed_by_upload: j.status === "GREEN" && ABSENT_CLOSE_OUTCOMES.includes(j.latest_outcome ?? ""),
      closed_at: j.closed_at,
      reference_at: j.schedule_date,
      calls: act?.client_attempt_count ?? 0,
      sms: act?.client_sms_count ?? 0,
    };
  });

  const report = await buildReport(
    db,
    "pending_submissions",
    nowMs,
    agents,
    records,
    { calls: settings.max_attempts, sms: settings.max_sms_attempts },
    "Closed by upload",
    ranged.sql ? null : KPI_WINDOW_DAYS
  );

  // Agent conversion rate: records an agent closed GREEN over all records of the type (no date window unless a
  // range is chosen). Records closed because an upload no longer contained them are not conversions.
  const conversionRows = await db.queryAll<{ assigned_agent_id: unknown; status: string; latest_outcome: string | null; job_type: unknown; n: unknown }>(
    `SELECT assigned_agent_id, status, latest_outcome, job_type, COUNT(*) AS n FROM pending_submission_jobs
     ${ranged.sql ? `WHERE ${ranged.sql}` : ""}
     GROUP BY assigned_agent_id, status, latest_outcome, job_type`,
    ranged.params
  );
  const { overall, byAgent } = computeConversion(
    conversionRows
      .filter((r) => jobType === undefined || normalizeJobType(r.job_type) === jobType)
      .map((r) => ({
        assigned_agent_id: r.assigned_agent_id === null || r.assigned_agent_id === undefined ? null : num(r.assigned_agent_id),
        status: String(r.status),
        latest_outcome: r.latest_outcome ?? null,
        n: num(r.n),
      })),
    agents.map((a) => a.id),
    ABSENT_CLOSE_OUTCOMES
  );
  report.conversion = overall;
  report.date_range = ranged.sql ? describeDateRange(range) : null;
  report.agents = report.agents.map((a) => ({ ...a, conversion: byAgent.get(a.agent_id) }));
  return report;
}

// ---------------------------------------------------------------------------
// Insurance Job Callbacks
// ---------------------------------------------------------------------------

/** initiated_date may be "2026-10-01", "01/10/2026" or similar. Falls back to created_at. */
function callbackReferenceDate(initiated: unknown, created: unknown): string | null {
  const text = typeof initiated === "string" ? initiated.trim() : "";
  if (text) {
    // Day first (01/10/2026 is 1 October). This is checked before Date.parse, which would read it month first.
    const m = text.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})/);
    if (m) {
      const ms = Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
      if (!isNaN(ms)) return new Date(ms).toISOString();
    }
    const direct = parseDbTimestamp(text);
    if (!isNaN(direct)) return new Date(direct).toISOString();
  }
  const c = parseDbTimestamp(created);
  return isNaN(c) ? null : new Date(c).toISOString();
}

export async function getCallbackAgentKpis(db: DbAdapter, nowMs: number = Date.now()): Promise<AgentKpiReport> {
  await closeMaturedCallbackJobs(db);
  const settings = await getCallbackSettings(db);
  const agents = (await getValidCallbackAgents(db, settings.callback_team_tag)).map((a) => ({ id: num(a.id), name: a.name }));
  const rows = await db.queryAll<any>(
    `SELECT id, assigned_agent_id, client_phone, vehicle_reg, status, latest_outcome, closed_at, initiated_date, created_at
     FROM callback_jobs
     WHERE held_at IS NULL AND (archived_at IS NULL OR status <> 'AMBER') AND status IN ('AMBER', 'GREEN', 'RED')`
  );
  const jobs = rows.map((r) => ({ ...r, id: num(r.id), assigned_agent_id: r.assigned_agent_id === null || r.assigned_agent_id === undefined ? null : num(r.assigned_agent_id) }));
  const open = jobs.filter((j) => j.status === "AMBER");
  const activity = await computeCallbackJobsActivity(db, open);

  const records: KpiRecord[] = jobs.map((j) => {
    const act = activity.get(j.id);
    return {
      agent_id: j.assigned_agent_id,
      customer_key: String(j.client_phone),
      status: j.status,
      closed_by_upload: j.status === "GREEN" && j.latest_outcome === "ABSENT_FROM_LATEST_EXPORT",
      closed_at: j.closed_at,
      reference_at: callbackReferenceDate(j.initiated_date, j.created_at),
      calls: act?.attempt_count ?? 0,
      sms: act?.sms_count ?? 0,
    };
  });

  const report = await buildReport(db, "callbacks", nowMs, agents, records, { calls: settings.max_attempts, sms: settings.max_sms_attempts }, "Closed by upload", null);

  // Agent conversion rate: callbacks an agent closed GREEN (scheduled) over all callbacks, with no date window,
  // overall and per agent. Callbacks closed because an upload no longer contained them are not conversions.
  const conversionRows = await db.queryAll<{ assigned_agent_id: unknown; status: string; latest_outcome: string | null; n: unknown }>(
    `SELECT assigned_agent_id, status, latest_outcome, COUNT(*) AS n FROM callback_jobs WHERE held_at IS NULL AND (archived_at IS NULL OR status <> 'AMBER') AND status IN ('AMBER', 'GREEN', 'RED') GROUP BY assigned_agent_id, status, latest_outcome`
  );
  const { overall, byAgent } = computeConversion(
    conversionRows.map((r) => ({
      assigned_agent_id: r.assigned_agent_id === null || r.assigned_agent_id === undefined ? null : num(r.assigned_agent_id),
      status: String(r.status),
      latest_outcome: r.latest_outcome ?? null,
      n: num(r.n),
    })),
    agents.map((a) => a.id),
    CALLBACK_UPLOAD_CLOSE_OUTCOMES
  );
  report.conversion = overall;
  report.agents = report.agents.map((a) => ({ ...a, conversion: byAgent.get(a.agent_id) }));
  return report;
}
// V15 END agentKpiService.ts
