import { DbAdapter } from './db';
import {
  SystemSettings,
  SettingsChangeLog,
  DEFAULT_SETTINGS,
  DEFAULT_WORKING_HOURS,
  WorkingHoursSchedule,
} from './src/types/compliance';

/** Longest duration the setting accepts, in seconds (matches the 10 minute limit of the existing duration setting). */
export const MAX_UNRETURNED_CALL_DURATION_SECONDS = 600;

/** A whole number from `min` to `max`. Anything that is not a finite number keeps the fallback. */
export function sanitizeWholeNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/** A whole number of seconds from 0 to 600. Anything that is not a finite number keeps the fallback. */
export function sanitizeUnreturnedCallDuration(value: unknown, fallback: number): number {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_UNRETURNED_CALL_DURATION_SECONDS, Math.max(0, Math.floor(n)));
}

export async function getSystemSettings(db: DbAdapter): Promise<SystemSettings> {
  try {
    const row = await db.queryOne<any>('SELECT * FROM system_settings WHERE id = 1');
    if (!row) {
      // Insert default settings
      const defaultSched = JSON.stringify(DEFAULT_SETTINGS.working_hours_schedule);
      await db.execute(
          `INSERT INTO system_settings 
           (id, callback_window_minutes, reconnection_window_minutes, sms_followup_enabled, sms_deadline_minutes, sms_template, working_hours_schedule, clock_mode, min_connection_duration)
           VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO NOTHING`,
          [
            DEFAULT_SETTINGS.callback_window_minutes,
            DEFAULT_SETTINGS.reconnection_window_minutes,
            DEFAULT_SETTINGS.sms_followup_enabled ? 1 : 0,
            DEFAULT_SETTINGS.sms_deadline_minutes,
            DEFAULT_SETTINGS.sms_template,
            defaultSched,
            DEFAULT_SETTINGS.clock_mode,
            DEFAULT_SETTINGS.min_connection_duration,
          ]
        );
      return DEFAULT_SETTINGS;
    }

    let parsedSchedule: WorkingHoursSchedule = DEFAULT_WORKING_HOURS;
    try {
      if (typeof row.working_hours_schedule === 'string') {
        parsedSchedule = JSON.parse(row.working_hours_schedule);
      } else if (typeof row.working_hours_schedule === 'object' && row.working_hours_schedule !== null) {
        parsedSchedule = row.working_hours_schedule;
      }
    } catch (e) {
      console.warn('Failed to parse working hours schedule, using default:', e);
    }

    return {
      callback_window_minutes: Number(row.callback_window_minutes ?? DEFAULT_SETTINGS.callback_window_minutes),
      reconnection_window_minutes: Number(row.reconnection_window_minutes ?? DEFAULT_SETTINGS.reconnection_window_minutes),
      sms_followup_enabled: row.sms_followup_enabled === 1 || row.sms_followup_enabled === true || row.sms_followup_enabled === '1',
      sms_deadline_minutes: Number(row.sms_deadline_minutes ?? DEFAULT_SETTINGS.sms_deadline_minutes),
      sms_template: String(row.sms_template ?? ''),
      working_hours_schedule: parsedSchedule,
      clock_mode: row.clock_mode === 'continuous_24_7' ? 'continuous_24_7' : 'working_hours',
      min_connection_duration: Number(row.min_connection_duration ?? DEFAULT_SETTINGS.min_connection_duration),
      unreturned_call_min_duration: sanitizeUnreturnedCallDuration(
        row.unreturned_call_min_duration,
        DEFAULT_SETTINGS.unreturned_call_min_duration
      ),
      unreturned_stale_after_days: sanitizeWholeNumber(
        row.unreturned_stale_after_days, DEFAULT_SETTINGS.unreturned_stale_after_days, 1, 365
      ),
      latest_app_version_code: sanitizeWholeNumber(
        row.latest_app_version_code, DEFAULT_SETTINGS.latest_app_version_code, 0, 1_000_000
      ),
      daily_summary_enabled: row.daily_summary_enabled === true || row.daily_summary_enabled === 1 || row.daily_summary_enabled === '1',
      daily_summary_recipients: String(row.daily_summary_recipients || '').split(',').map((value) => value.trim()).filter(Boolean),
      daily_summary_last_sent_date: row.daily_summary_last_sent_date || null,
    };
  } catch (err) {
    console.error('Error fetching system settings:', err);
    return DEFAULT_SETTINGS;
  }
}

export async function updateSystemSettings(
  db: DbAdapter,
  incoming: Partial<SystemSettings>,
  changedBy: string = 'Admin'
): Promise<{ success: boolean; settings: SystemSettings }> {
  const current = await getSystemSettings(db);
  const updated: SystemSettings = {
    callback_window_minutes:
      incoming.callback_window_minutes !== undefined
        ? Number(incoming.callback_window_minutes)
        : current.callback_window_minutes,
    reconnection_window_minutes:
      incoming.reconnection_window_minutes !== undefined
        ? Number(incoming.reconnection_window_minutes)
        : current.reconnection_window_minutes,
    sms_followup_enabled:
      incoming.sms_followup_enabled !== undefined
        ? Boolean(incoming.sms_followup_enabled)
        : current.sms_followup_enabled,
    sms_deadline_minutes:
      incoming.sms_deadline_minutes !== undefined
        ? Number(incoming.sms_deadline_minutes)
        : current.sms_deadline_minutes,
    sms_template:
      incoming.sms_template !== undefined
        ? String(incoming.sms_template).trim()
        : current.sms_template,
    working_hours_schedule:
      incoming.working_hours_schedule !== undefined
        ? incoming.working_hours_schedule
        : current.working_hours_schedule,
    clock_mode:
      incoming.clock_mode === 'continuous_24_7' ? 'continuous_24_7' : 'working_hours',
    min_connection_duration:
      incoming.min_connection_duration !== undefined
        ? Number(incoming.min_connection_duration)
        : current.min_connection_duration,
    unreturned_call_min_duration:
      incoming.unreturned_call_min_duration !== undefined
        ? sanitizeUnreturnedCallDuration(incoming.unreturned_call_min_duration, current.unreturned_call_min_duration)
        : current.unreturned_call_min_duration,
    unreturned_stale_after_days:
      incoming.unreturned_stale_after_days !== undefined
        ? sanitizeWholeNumber(incoming.unreturned_stale_after_days, current.unreturned_stale_after_days, 1, 365)
        : current.unreturned_stale_after_days,
    latest_app_version_code:
      incoming.latest_app_version_code !== undefined
        ? sanitizeWholeNumber(incoming.latest_app_version_code, current.latest_app_version_code, 0, 1_000_000)
        : current.latest_app_version_code,
    daily_summary_enabled:
      incoming.daily_summary_enabled !== undefined ? Boolean(incoming.daily_summary_enabled) : current.daily_summary_enabled,
    daily_summary_recipients:
      incoming.daily_summary_recipients !== undefined
        ? incoming.daily_summary_recipients.map((value) => String(value).trim()).filter(Boolean)
        : current.daily_summary_recipients,
    daily_summary_last_sent_date: current.daily_summary_last_sent_date || null,
  };

  // Compare and record differences in settings_change_log
  const changesToLog: { key: string; oldVal: string; newVal: string }[] = [];

  if (current.callback_window_minutes !== updated.callback_window_minutes) {
    changesToLog.push({
      key: 'callback_window_minutes',
      oldVal: `${current.callback_window_minutes} mins`,
      newVal: `${updated.callback_window_minutes} mins`,
    });
  }
  if (current.reconnection_window_minutes !== updated.reconnection_window_minutes) {
    changesToLog.push({
      key: 'reconnection_window_minutes',
      oldVal: `${current.reconnection_window_minutes} mins`,
      newVal: `${updated.reconnection_window_minutes} mins`,
    });
  }
  if (current.sms_followup_enabled !== updated.sms_followup_enabled) {
    changesToLog.push({
      key: 'sms_followup_enabled',
      oldVal: current.sms_followup_enabled ? 'Enabled' : 'Disabled',
      newVal: updated.sms_followup_enabled ? 'Enabled' : 'Disabled',
    });
  }
  if (current.sms_deadline_minutes !== updated.sms_deadline_minutes) {
    changesToLog.push({
      key: 'sms_deadline_minutes',
      oldVal: `${current.sms_deadline_minutes} mins`,
      newVal: `${updated.sms_deadline_minutes} mins`,
    });
  }
  if (current.sms_template !== updated.sms_template) {
    changesToLog.push({
      key: 'sms_template',
      oldVal: current.sms_template,
      newVal: updated.sms_template,
    });
  }
  if (current.clock_mode !== updated.clock_mode) {
    changesToLog.push({
      key: 'clock_mode',
      oldVal: current.clock_mode === 'working_hours' ? 'Working hours only' : 'Continuous 24/7',
      newVal: updated.clock_mode === 'working_hours' ? 'Working hours only' : 'Continuous 24/7',
    });
  }
  if (current.min_connection_duration !== updated.min_connection_duration) {
    changesToLog.push({
      key: 'min_connection_duration',
      oldVal: `${current.min_connection_duration}s`,
      newVal: `${updated.min_connection_duration}s`,
    });
  }

  if (current.unreturned_call_min_duration !== updated.unreturned_call_min_duration) {
    changesToLog.push({
      key: 'unreturned_call_min_duration',
      oldVal: `${current.unreturned_call_min_duration}s`,
      newVal: `${updated.unreturned_call_min_duration}s`,
    });
  }

  if (current.unreturned_stale_after_days !== updated.unreturned_stale_after_days) {
    changesToLog.push({
      key: 'unreturned_stale_after_days',
      oldVal: `${current.unreturned_stale_after_days} days`,
      newVal: `${updated.unreturned_stale_after_days} days`,
    });
  }
  if (current.latest_app_version_code !== updated.latest_app_version_code) {
    changesToLog.push({
      key: 'latest_app_version_code',
      oldVal: String(current.latest_app_version_code),
      newVal: String(updated.latest_app_version_code),
    });
  }

  const oldSchedStr = JSON.stringify(current.working_hours_schedule);
  const newSchedStr = JSON.stringify(updated.working_hours_schedule);
  if (oldSchedStr !== newSchedStr) {
    changesToLog.push({
      key: 'working_hours_schedule',
      oldVal: oldSchedStr,
      newVal: newSchedStr,
    });
  }

  // Persist settings update
  const schedJson = JSON.stringify(updated.working_hours_schedule);
  await db.execute(
      `INSERT INTO system_settings 
       (id, callback_window_minutes, reconnection_window_minutes, sms_followup_enabled, sms_deadline_minutes, sms_template, working_hours_schedule, clock_mode, min_connection_duration, unreturned_call_min_duration, unreturned_stale_after_days, latest_app_version_code, daily_summary_enabled, daily_summary_recipients, daily_summary_last_sent_date)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         callback_window_minutes = EXCLUDED.callback_window_minutes,
         reconnection_window_minutes = EXCLUDED.reconnection_window_minutes,
         sms_followup_enabled = EXCLUDED.sms_followup_enabled,
         sms_deadline_minutes = EXCLUDED.sms_deadline_minutes,
         sms_template = EXCLUDED.sms_template,
         working_hours_schedule = EXCLUDED.working_hours_schedule,
         clock_mode = EXCLUDED.clock_mode,
         min_connection_duration = EXCLUDED.min_connection_duration,
         unreturned_call_min_duration = EXCLUDED.unreturned_call_min_duration,
         unreturned_stale_after_days = EXCLUDED.unreturned_stale_after_days,
         latest_app_version_code = EXCLUDED.latest_app_version_code,
         daily_summary_enabled = EXCLUDED.daily_summary_enabled,
         daily_summary_recipients = EXCLUDED.daily_summary_recipients,
         daily_summary_last_sent_date = EXCLUDED.daily_summary_last_sent_date,
         updated_at = CURRENT_TIMESTAMP`,
      [
        updated.callback_window_minutes,
        updated.reconnection_window_minutes,
        updated.sms_followup_enabled ? 1 : 0,
        updated.sms_deadline_minutes,
        updated.sms_template,
        schedJson,
        updated.clock_mode,
        updated.min_connection_duration,
        updated.unreturned_call_min_duration,
        updated.unreturned_stale_after_days,
        updated.latest_app_version_code,
        updated.daily_summary_enabled,
        updated.daily_summary_recipients.join(', '),
        updated.daily_summary_last_sent_date,
      ]
    );

  // Insert change logs
  for (const item of changesToLog) {
    await db.execute(
      `INSERT INTO settings_change_log (setting_key, old_value, new_value, changed_by, created_at)
       VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)`,
      [item.key, item.oldVal, item.newVal, changedBy]
    );
  }

  return { success: true, settings: updated };
}

export async function updateDailySummaryLastSentDate(db: DbAdapter, date: string): Promise<void> {
  await db.execute(
    `UPDATE system_settings SET daily_summary_last_sent_date = ?, updated_at = CURRENT_TIMESTAMP WHERE id = 1`,
    [date]
  );
}

export async function getSettingsChangeLogs(db: DbAdapter): Promise<SettingsChangeLog[]> {
  try {
    const logs = await db.queryAll<any>(
      `SELECT id, setting_key, old_value, new_value, changed_by,
              datetime(created_at, '+3 hours') as created_at
       FROM settings_change_log
       ORDER BY id DESC LIMIT 200`
    );
    return logs.map((l) => ({
      id: l.id,
      setting_key: l.setting_key,
      old_value: l.old_value,
      new_value: l.new_value,
      changed_by: l.changed_by || 'Admin',
      created_at: l.created_at,
    }));
  } catch (err) {
    console.error('Error fetching settings change log:', err);
    return [];
  }
}
