// Whether an agent's phone is running the newest Android app build. Pure: the server supplies what the phone last reported.
//
//  - latest         the phone reported a build at or above the newest build
//  - update_needed  the phone reported an older build
//  - not_reporting  the phone has never reported a build. Every build before the one that sends its version is in this
//                   state, so it means "old build, or the phone has not sent anything since the update".

export type AppStatus = 'latest' | 'update_needed' | 'not_reporting';

export function appStatus(reportedVersionCode: number | null | undefined, latestVersionCode: number): AppStatus {
  const reported = Number(reportedVersionCode);
  if (!Number.isFinite(reported) || reported <= 0) return 'not_reporting';
  return reported >= latestVersionCode ? 'latest' : 'update_needed';
}

/** A build number sent by a phone, or null when it is missing or not a sensible whole number. */
export function parseReportedVersionCode(raw: unknown): number | null {
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  const whole = Math.floor(n);
  return whole >= 1 && whole <= 1_000_000 ? whole : null;
}

/** A build name such as "1.2" sent by a phone, trimmed to what the database column holds, or null when empty. */
export function parseReportedVersionName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().replace(/[^\w.\-+ ]/g, '').slice(0, 50);
  return clean || null;
}

/** When a phone sends its own time for an event (a retry after being offline), accept it only if it is plausible. */
export function parseOccurredAt(raw: unknown, now: Date = new Date()): Date | null {
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  const sevenDays = 7 * 24 * 60 * 60 * 1000;
  const fiveMinutes = 5 * 60 * 1000;
  if (n < now.getTime() - sevenDays || n > now.getTime() + fiveMinutes) return null;
  return new Date(n);
}
