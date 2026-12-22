// V18 dataReset.ts
// Danger zone for Callbacks and Pending Submissions: delete all records, or undo the last upload.
// Protected by a server-side reset key (DATA_RESET_KEY), typed confirmations and a mandatory backup.
// Never touches the Android call and SMS events, agents, settings, upload history rows or the other section.
import crypto from "node:crypto";
import * as XLSX from "xlsx";
import { DbAdapter, DbTransactionClient } from "./db";
import { HttpError } from "./httpError";

type Q = DbTransactionClient;

export type ResetSectionId = "callbacks" | "pending-submissions";

interface SectionConfig {
  id: ResetSectionId;
  label: string;
  deleteAllPhrase: string;
  jobs: string;
  logs: string;
  logJobCol: string;
  phones: { table: string; jobCol: string } | null;
  imports: string;
  settingKey: string;
  absentOutcome: string;
  /**
   * Whether "Remove last upload" (and the read-only backup that precedes it) needs the server reset key.
   * Callbacks do not: an administrator session, the typed phrase and the mandatory backup are enough.
   * "Delete all records" always needs the key, in every section.
   */
  undoNeedsKey: boolean;
}

export const UNDO_PHRASE = "REMOVE LAST UPLOAD";

const CONFIGS: Record<ResetSectionId, SectionConfig> = {
  callbacks: {
    id: "callbacks",
    label: "Callbacks",
    deleteAllPhrase: "DELETE ALL CALLBACKS",
    jobs: "callback_jobs",
    logs: "callback_job_logs",
    logJobCol: "callback_job_id",
    phones: { table: "callback_job_phones", jobCol: "callback_job_id" },
    imports: "callback_imports",
    settingKey: "data_reset.callbacks",
    absentOutcome: "ABSENT_FROM_LATEST_EXPORT",
    undoNeedsKey: false,
  },
  "pending-submissions": {
    id: "pending-submissions",
    label: "Pending Submissions",
    deleteAllPhrase: "DELETE ALL PENDING SUBMISSIONS",
    jobs: "pending_submission_jobs",
    logs: "pending_submission_logs",
    logJobCol: "pending_submission_job_id",
    phones: null,
    imports: "pending_submission_imports",
    settingKey: "data_reset.pending_submissions",
    absentOutcome: "ABSENT_FROM_LATEST_EXPORT",
    undoNeedsKey: true,
  },
};

export function parseResetSection(raw: unknown): SectionConfig {
  const cfg = typeof raw === "string" ? (CONFIGS as Record<string, SectionConfig | undefined>)[raw] : undefined;
  if (!cfg) throw new HttpError(404, "Unknown section.");
  return cfg;
}

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const n = (v: unknown): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};

// ---------------------------------------------------------------------------
// Reset key (server side). The key is never returned by any endpoint.
// ---------------------------------------------------------------------------

const MIN_KEY_LENGTH = 12;
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const LOCK_MS = 15 * 60 * 1000;

let failureTimes: number[] = [];
let lockedUntilMs = 0;

export function resetThrottleForTests(): void {
  failureTimes = [];
  lockedUntilMs = 0;
}

function configuredKey(): string {
  return (process.env.DATA_RESET_KEY || "").trim();
}

export function isResetKeyConfigured(): boolean {
  return configuredKey().length >= MIN_KEY_LENGTH;
}

function sameSecret(a: string, b: string): boolean {
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** Throws unless the reset key is configured on the server and the provided key matches. */
export function verifyResetKey(provided: unknown, nowMs: number = Date.now()): void {
  if (!isResetKeyConfigured()) {
    throw new HttpError(
      403,
      `Data reset is switched off. Set DATA_RESET_KEY (at least ${MIN_KEY_LENGTH} characters) on the server to enable it.`
    );
  }
  if (nowMs < lockedUntilMs) {
    const minutes = Math.max(1, Math.ceil((lockedUntilMs - nowMs) / 60000));
    throw new HttpError(429, `Too many incorrect reset keys. Try again in about ${minutes} minute(s).`);
  }
  const given = typeof provided === "string" ? provided : "";
  if (given.length > 0 && sameSecret(given, configuredKey())) {
    failureTimes = [];
    return;
  }
  failureTimes = failureTimes.filter((t) => nowMs - t < FAILURE_WINDOW_MS);
  failureTimes.push(nowMs);
  if (failureTimes.length >= MAX_FAILURES) {
    lockedUntilMs = nowMs + LOCK_MS;
    failureTimes = [];
  }
  throw new HttpError(403, "The reset key is incorrect.");
}

/**
 * Gate for the backup download. Sections whose undo needs no key (callbacks) also allow the backup without one,
 * because the backup is a read-only export and the destructive step that follows is still protected.
 * Every other case still requires the reset key.
 */
export function verifyBackupAccess(sectionRaw: unknown, provided: unknown, nowMs: number = Date.now()): void {
  const cfg = parseResetSection(sectionRaw);
  if (!cfg.undoNeedsKey && (typeof provided !== "string" || provided.length === 0)) return;
  verifyResetKey(provided, nowMs);
}

// ---------------------------------------------------------------------------
// Backup tokens: proof that a backup of the CURRENT data was generated by the server
// ---------------------------------------------------------------------------

const TOKEN_TTL_MS = 20 * 60 * 1000;
const MAX_TOKENS = 50;
const tokens = new Map<string, { section: ResetSectionId; fingerprint: string; expiresAt: number }>();

export function issueBackupToken(section: ResetSectionId, fingerprint: string, nowMs: number = Date.now()): string {
  for (const [k, v] of tokens) if (v.expiresAt <= nowMs) tokens.delete(k);
  while (tokens.size >= MAX_TOKENS) {
    const oldest = tokens.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    tokens.delete(oldest);
  }
  const token = crypto.randomBytes(24).toString("hex");
  tokens.set(token, { section, fingerprint, expiresAt: nowMs + TOKEN_TTL_MS });
  return token;
}

/** Single use. Throws 409 when the backup is missing, expired, for another section, or the data changed since. */
export function consumeBackupToken(token: string, section: ResetSectionId, fingerprint: string, nowMs: number = Date.now()): void {
  const entry = token ? tokens.get(token) : undefined;
  if (token) tokens.delete(token);
  if (!entry || entry.expiresAt <= nowMs || entry.section !== section || entry.fingerprint !== fingerprint) {
    throw new HttpError(409, "A backup of the current data is required. Download a new backup and try again.");
  }
}

// ---------------------------------------------------------------------------
// Serialisation: one destructive operation at a time inside this process
// ---------------------------------------------------------------------------

let opChain: Promise<unknown> = Promise.resolve();
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = opChain.then(fn, fn);
  opChain = run.catch(() => undefined);
  return run;
}

// ---------------------------------------------------------------------------
// Counts and preview
// ---------------------------------------------------------------------------

async function getTotals(db: Q, cfg: SectionConfig) {
  const jobs = await db.queryOne<{ total: unknown; open: unknown; held: unknown; archived: unknown; max_id: unknown }>(
    `SELECT COUNT(*) AS total,
            ${cfg.jobs === 'callback_jobs' ? 'COUNT(held_at) AS held, COUNT(archived_at) AS archived,' : '0 AS held, 0 AS archived,'}
            SUM(CASE WHEN status = 'AMBER' ${cfg.jobs === 'callback_jobs' ? 'AND archived_at IS NULL AND held_at IS NULL' : ''} THEN 1 ELSE 0 END) AS open,
            COALESCE(MAX(id), 0) AS max_id
     FROM ${cfg.jobs}`
  );
  const logs = await db.queryOne<{ c: unknown }>(`SELECT COUNT(*) AS c FROM ${cfg.logs}`);
  const phones = cfg.phones ? await db.queryOne<{ c: unknown }>(`SELECT COUNT(*) AS c FROM ${cfg.phones.table}`) : null;
  const total = n(jobs?.total);
  const open = n(jobs?.open);
  return {
    jobs: total,
    open,
    held: n(jobs?.held), archived: n(jobs?.archived),
    closed: total - open - n(jobs?.held) - n(jobs?.archived),
    logs: n(logs?.c),
    phones: phones ? n(phones.c) : 0,
    max_job_id: n(jobs?.max_id),
  };
}

async function getFingerprint(db: Q, cfg: SectionConfig): Promise<string> {
  const t = await getTotals(db, cfg);
  const lastImport = await db.queryOne<{ m: unknown }>(`SELECT COALESCE(MAX(id), 0) AS m FROM ${cfg.imports}`);
  return `${t.jobs}:${t.max_job_id}:${t.logs}:${n(lastImport?.m)}`;
}

interface LastUploadInfo {
  id: number;
  file_name: string | null;
  imported_at: string | null;
  created_count: number;
  closed_absent_count: number;
  worked_created_count: number;
  can_undo: boolean;
  reason: string | null;
}

const WORKED_SQL = (cfg: SectionConfig) =>
  `SELECT COUNT(*) AS c FROM ${cfg.jobs} j
   WHERE j.created_by_import_id = ?
     AND (j.status <> 'AMBER'
          OR EXISTS (SELECT 1 FROM ${cfg.logs} l WHERE l.${cfg.logJobCol} = j.id AND COALESCE(l.logged_by, '') <> 'System'))`;

async function getLastUpload(db: Q, cfg: SectionConfig): Promise<LastUploadInfo | null> {
  const row = await db.queryOne<{
    id: unknown;
    file_name: string | null;
    imported_at: unknown;
    new_records_count: unknown;
    auto_closed_absent_count: unknown;
  }>(
    `SELECT id, file_name, imported_at, new_records_count, auto_closed_absent_count
     FROM ${cfg.imports} WHERE reverted_at IS NULL ORDER BY id DESC LIMIT 1`
  );
  if (!row) return null;
  const id = n(row.id);
  const created = await db.queryOne<{ c: unknown }>(`SELECT COUNT(*) AS c FROM ${cfg.jobs} WHERE created_by_import_id = ?`, [id]);
  const closed = await db.queryOne<{ c: unknown }>(
    `SELECT COUNT(*) AS c FROM ${cfg.jobs} WHERE closed_by_import_id = ? AND status = 'GREEN' AND latest_outcome = ?`,
    [id, cfg.absentOutcome]
  );
  const worked = await db.queryOne<{ c: unknown }>(WORKED_SQL(cfg), [id]);
  const createdCount = n(created?.c);
  const closedCount = n(closed?.c);
  const hasArchived = cfg.jobs === "callback_jobs" && !!await db.queryOne(
    "SELECT id FROM callback_jobs WHERE created_by_import_id = ? AND archived_at IS NOT NULL LIMIT 1", [id]);
  const canUndo = !hasArchived && createdCount + closedCount > 0;
  let reason: string | null = null;
  if (hasArchived) reason = "This upload contains archived vehicles. Restore them before undoing it.";
  else if (!canUndo) {
    reason =
      n(row.new_records_count) + n(row.auto_closed_absent_count) > 0
        ? "This upload was made before undo tracking was added, so it cannot be undone."
        : "The last upload did not create or close any records, so there is nothing to undo.";
  }
  return {
    id,
    file_name: row.file_name ?? null,
    imported_at: row.imported_at === null || row.imported_at === undefined ? null : String(row.imported_at),
    created_count: createdCount,
    closed_absent_count: closedCount,
    worked_created_count: n(worked?.c),
    can_undo: canUndo,
    reason,
  };
}

export async function getDataResetPreview(db: DbAdapter, sectionRaw: unknown) {
  const cfg = parseResetSection(sectionRaw);
  const totals = await getTotals(db, cfg);
  const lastUpload = await getLastUpload(db, cfg);
  return {
    section: cfg.id,
    label: cfg.label,
    reset_key_configured: isResetKeyConfigured(),
    undo_requires_key: cfg.undoNeedsKey,
    delete_all_phrase: cfg.deleteAllPhrase,
    undo_phrase: UNDO_PHRASE,
    totals: { held: totals.held, archived: totals.archived, jobs: totals.jobs, open: totals.open, closed: totals.closed, logs: totals.logs, phones: totals.phones },
    last_upload: lastUpload,
  };
}

// ---------------------------------------------------------------------------
// Backup (Excel)
// ---------------------------------------------------------------------------

function cleanCell(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "bigint") return Number(v);
  if (typeof v === "string" && v.length > 32000) return v.slice(0, 32000);
  return v;
}

function toRows(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  if (rows.length === 0) return [{ note: "No rows" }];
  return rows.map((r) => {
    const o: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) o[k] = cleanCell(v);
    return o;
  });
}

export async function buildDataBackup(db: DbAdapter, sectionRaw: unknown, nowMs: number = Date.now()) {
  const cfg = parseResetSection(sectionRaw);
  const fingerprint = await getFingerprint(db, cfg);
  const totals = await getTotals(db, cfg);

  const wb = XLSX.utils.book_new();
  const jobs = await db.queryAll<Record<string, unknown>>(`SELECT * FROM ${cfg.jobs} ORDER BY id ASC`);
  const logs = await db.queryAll<Record<string, unknown>>(`SELECT * FROM ${cfg.logs} ORDER BY id ASC`);
  const imports = await db.queryAll<Record<string, unknown>>(`SELECT * FROM ${cfg.imports} ORDER BY id ASC`);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(toRows(jobs)), "Records");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(toRows(logs)), "Outcome history");
  if (cfg.phones) {
    const phones = await db.queryAll<Record<string, unknown>>(`SELECT * FROM ${cfg.phones.table} ORDER BY id ASC`);
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(toRows(phones)), "Phone numbers");
  }
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(toRows(imports)), "Uploads");
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.json_to_sheet([
      { item: "Section", value: cfg.label },
      { item: "Created at (UTC)", value: new Date(nowMs).toISOString() },
      { item: "Records", value: totals.jobs },
      { item: "Open records", value: totals.open },
      { item: "Closed records", value: totals.closed },
      { item: "Outcome history rows", value: totals.logs },
    ]),
    "About"
  );

  const buffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
  const stamp = new Date(nowMs).toISOString().slice(0, 19).replace(/[:T]/g, "-");
  return {
    buffer,
    filename: `${cfg.id}-backup-${stamp}.xlsx`,
    token: issueBackupToken(cfg.id, fingerprint, nowMs),
    counts: { jobs: totals.jobs, logs: totals.logs },
  };
}

// ---------------------------------------------------------------------------
// Delete all records
// ---------------------------------------------------------------------------

export interface DeleteAllBody {
  reset_key?: unknown;
  confirm_phrase?: unknown;
  confirm_count?: unknown;
  backup_token?: unknown;
}

export function deleteAllRecords(db: DbAdapter, sectionRaw: unknown, body: DeleteAllBody, nowMs: number = Date.now()) {
  const cfg = parseResetSection(sectionRaw);
  return exclusive(async () => {
    verifyResetKey(body?.reset_key, nowMs);
    if (str(body?.confirm_phrase) !== cfg.deleteAllPhrase) {
      throw new HttpError(400, `Type exactly: ${cfg.deleteAllPhrase}`);
    }
    const totals = await getTotals(db, cfg);
    if (totals.jobs === 0) throw new HttpError(409, "There are no records to delete.");
    if (str(body?.confirm_count) !== String(totals.jobs)) {
      throw new HttpError(400, `Type the exact number of records (${totals.jobs}) to confirm.`);
    }
    consumeBackupToken(str(body?.backup_token), cfg.id, await getFingerprint(db, cfg), nowMs);

    const result = { deleted_records: 0, deleted_history_rows: 0, deleted_phone_rows: 0 };
    await db.transaction(async (tx) => {
      const before = await getTotals(tx, cfg);
      result.deleted_records = before.jobs;
      result.deleted_history_rows = before.logs;
      result.deleted_phone_rows = before.phones;
      await tx.execute(`DELETE FROM ${cfg.logs}`);
      if (cfg.phones) await tx.execute(`DELETE FROM ${cfg.phones.table}`);
      await tx.execute(`DELETE FROM ${cfg.jobs}`);
      await tx.execute(`UPDATE ${cfg.imports} SET reverted_at = CURRENT_TIMESTAMP WHERE reverted_at IS NULL`);
      await tx.execute(
        `INSERT INTO settings_change_log (setting_key, old_value, new_value, changed_by) VALUES (?, ?, ?, ?)`,
        [`${cfg.settingKey}.delete_all`, `${before.jobs} records`, "0 records", "Admin (reset key)"]
      );
    });
    return { success: true, ...result };
  });
}

// ---------------------------------------------------------------------------
// Undo last upload
// ---------------------------------------------------------------------------

export interface UndoBody {
  reset_key?: unknown;
  confirm_phrase?: unknown;
  backup_token?: unknown;
  allow_worked?: unknown;
}

export function undoLastUpload(db: DbAdapter, sectionRaw: unknown, body: UndoBody, nowMs: number = Date.now()) {
  const cfg = parseResetSection(sectionRaw);
  return exclusive(async () => {
    if (cfg.undoNeedsKey) verifyResetKey(body?.reset_key, nowMs);
    if (str(body?.confirm_phrase) !== UNDO_PHRASE) throw new HttpError(400, `Type exactly: ${UNDO_PHRASE}`);

    const last = await getLastUpload(db, cfg);
    if (!last) throw new HttpError(409, "There is no upload to undo.");
    if (!last.can_undo) throw new HttpError(409, last.reason || "This upload cannot be undone.");
    if (last.worked_created_count > 0 && body?.allow_worked !== true) {
      throw new HttpError(
        409,
        `${last.worked_created_count} record(s) created by this upload have already been worked. Confirm that they may be deleted too.`,
        { worked_count: last.worked_created_count }
      );
    }
    consumeBackupToken(str(body?.backup_token), cfg.id, await getFingerprint(db, cfg), nowMs);

    const result = { removed_records: 0, restored_records: 0, upload_id: last.id, file_name: last.file_name };
    await db.transaction(async (tx) => {
      // 1. Reopen the records this upload closed because they were absent from the sheet.
      const absentLogs = await tx.queryAll<{ job_id: unknown; log_id: unknown }>(
        `SELECT l.${cfg.logJobCol} AS job_id, MAX(l.id) AS log_id
         FROM ${cfg.logs} l
         WHERE l.outcome = ?
           AND l.${cfg.logJobCol} IN (
             SELECT id FROM ${cfg.jobs}
             WHERE closed_by_import_id = ? AND status = 'GREEN' AND latest_outcome = ?)
         GROUP BY l.${cfg.logJobCol}`,
        [cfg.absentOutcome, last.id, cfg.absentOutcome]
      );
      const logByJob = new Map<number, number>(absentLogs.map((r) => [n(r.job_id), n(r.log_id)]));
      const toRestore = await tx.queryAll<{ id: unknown }>(
        `SELECT id FROM ${cfg.jobs} WHERE closed_by_import_id = ? AND status = 'GREEN' AND latest_outcome = ?`,
        [last.id, cfg.absentOutcome]
      );
      for (const r of toRestore) {
        const jobId = n(r.id);
        const logId = logByJob.get(jobId);
        if (logId !== undefined) await tx.execute(`DELETE FROM ${cfg.logs} WHERE id = ?`, [logId]);
        const previous = await tx.queryOne<{ outcome: string | null }>(
          `SELECT outcome FROM ${cfg.logs} WHERE ${cfg.logJobCol} = ? ORDER BY id DESC LIMIT 1`,
          [jobId]
        );
        const upd = await tx.execute(
          `UPDATE ${cfg.jobs}
           SET status = 'AMBER', closed_at = NULL, latest_outcome = ?, closed_by_import_id = NULL, updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND status = 'GREEN'`,
          [previous?.outcome ?? null, jobId]
        );
        if (upd.affectedRows === 1) result.restored_records += 1;
      }

      // 2. Delete the records this upload created, with their history and phone numbers.
      const createdCount = await tx.queryOne<{ c: unknown }>(`SELECT COUNT(*) AS c FROM ${cfg.jobs} WHERE created_by_import_id = ?`, [last.id]);
      result.removed_records = n(createdCount?.c);
      await tx.execute(
        `DELETE FROM ${cfg.logs} WHERE ${cfg.logJobCol} IN (SELECT id FROM ${cfg.jobs} WHERE created_by_import_id = ?)`,
        [last.id]
      );
      if (cfg.phones) {
        await tx.execute(
          `DELETE FROM ${cfg.phones.table} WHERE ${cfg.phones.jobCol} IN (SELECT id FROM ${cfg.jobs} WHERE created_by_import_id = ?)`,
          [last.id]
        );
      }
      await tx.execute(`DELETE FROM ${cfg.jobs} WHERE created_by_import_id = ?`, [last.id]);

      // 3. Keep the upload row for history, flagged as reverted.
      await tx.execute(`UPDATE ${cfg.imports} SET reverted_at = CURRENT_TIMESTAMP WHERE id = ?`, [last.id]);
      await tx.execute(
        `INSERT INTO settings_change_log (setting_key, old_value, new_value, changed_by) VALUES (?, ?, ?, ?)`,
        [
          `${cfg.settingKey}.undo_last_upload`,
          `upload ${last.id} (${last.file_name ?? "unknown file"})`,
          `removed ${result.removed_records}, restored ${result.restored_records}`,
          cfg.undoNeedsKey ? "Admin (reset key)" : "Admin (typed confirmation and backup)",
        ]
      );
    });
    return { success: true, ...result };
  });
}
// ---------------------------------------------------------------------------
// Upload markers (called by both importers so that "Remove last upload" can work)
// ---------------------------------------------------------------------------

/** Records which upload created and which upload closed (as absent) each listed record. */
export async function markImportRecords(
  q: Q,
  sectionId: ResetSectionId,
  importId: number,
  createdIds: number[],
  closedIds: number[]
): Promise<void> {
  if (!Number.isFinite(importId) || importId <= 0) return;
  const cfg = CONFIGS[sectionId];
  const chunk = <T,>(arr: T[], size: number): T[][] => {
    const out: T[][] = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
  };
  for (const ids of chunk(createdIds, 400)) {
    await q.execute(
      `UPDATE ${cfg.jobs} SET created_by_import_id = ? WHERE id IN (${ids.map(() => "?").join(",")})`,
      [importId, ...ids]
    );
  }
  for (const ids of chunk(closedIds, 400)) {
    await q.execute(
      `UPDATE ${cfg.jobs} SET closed_by_import_id = ? WHERE id IN (${ids.map(() => "?").join(",")})`,
      [importId, ...ids]
    );
  }
}
// V18 END dataReset.ts

