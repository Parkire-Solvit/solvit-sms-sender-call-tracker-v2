// Calls Not Returned: inbound calls Solvit missed and has not yet returned, worked out per agent and per period.
//
// Rules (agreed with the business):
//  - An inbound call counts when its status is MISSED.
//  - It is cleared by a LATER call to the same number in which the customer was reached: an outgoing call that
//    CONNECTED, or an inbound call that was answered. Several missed calls from one person stay on the list until one
//    such call happens after them.
//  - A reaching call must last at least `minReturnSeconds`. Phones on older app builds do not report call length (it
//    arrives as 0), so a reaching call of unknown length counts as a return. A reported length that is shorter than
//    the minimum does not.
//  - Each customer belongs to the agent whose phone recorded their most recent missed call, and to the period of that
//    call: today, yesterday (see `yesterdayStart`), the last 7 days, older, or stale (older than `staleAfterDays`).
//    Stale customers are counted but not listed.
//
// Pure functions only (no database, no clock): the server supplies the events and the current time.

import type { WorkingHoursSchedule } from './src/types/compliance';

/** Numbers are compared on their last 9 digits, so 0722123456, 722123456 and +254722123456 are one person. */
export function phoneKey(raw: string | null | undefined): string {
  if (!raw) return '';
  const digits = String(raw).replace(/\D/g, '');
  return digits.length >= 9 ? digits.slice(-9) : digits;
}

/**
 * The number to pass to the contact history lookup. That lookup matches a fixed set of spellings (+254..., 254..., 0...)
 * built from what it is given, so a Kenyan number is handed over in international form, which reaches all three.
 * Numbers that are not Kenyan are passed through unchanged.
 */
export function historyPhone(raw: string | null | undefined): string {
  const digits = String(raw ?? '').replace(/\D/g, '');
  const kenyan = digits.length === 9 || (digits.length === 10 && digits.startsWith('0')) || (digits.length === 12 && digits.startsWith('254'));
  return kenyan ? `+254${digits.slice(-9)}` : String(raw ?? '').trim();
}

export interface MissedCallEvent {
  id: number;
  target_phone: string;
  timestamp: string | Date;
  agent_id?: number | null;
  agent_name?: string | null;
}

/** A call in which the customer was reached: an outgoing call that connected, or an inbound call that was answered. */
export interface ReachedCallEvent {
  target_phone: string;
  timestamp: string | Date;
  /** Seconds, or 0 when the phone did not report a length. */
  duration?: number | null;
}

/** An outgoing dial of any outcome, used to show how hard Solvit has tried. */
export interface OutgoingAttemptEvent {
  target_phone: string;
  timestamp: string | Date;
}

export type UnreturnedPeriod = 'today' | 'yesterday' | 'recent' | 'older' | 'stale';
export const PERIOD_ORDER: ReadonlyArray<UnreturnedPeriod> = ['yesterday', 'today', 'recent', 'older', 'stale'];

export interface UnreturnedCall {
  /** Number as last seen on the missed call, for display. */
  phone: string;
  /** The same number spelled so the contact history lookup finds every call to and from it. */
  history_phone: string;
  period: UnreturnedPeriod;
  agent_id: number | null;
  agent_name: string;
  /** How many missed inbound calls are still waiting for a successful return. */
  missed_attempts: number;
  first_missed_at: string;
  last_missed_at: string;
  /** Whole minutes from the first unreturned missed call to `now`. */
  waiting_minutes: number;
  /** Outgoing dials to this number since the first unreturned missed call, whatever their outcome. */
  callback_attempts_since: number;
  /** Connections since then whose reported length was under the minimum, so they did not count. */
  too_short_returns: number;
  /** The longest of those, in seconds (0 when there were none). */
  longest_short_return_seconds: number;
}

export type PeriodCounts = Record<UnreturnedPeriod, number> & { total: number };

export interface AgentUnreturned {
  agent_id: number | null;
  agent_name: string;
  counts: PeriodCounts;
  /** Oldest period first (yesterday, today, recent, older, stale), longest waiting first within a period. */
  items: UnreturnedCall[];
}

export interface UnreturnedCallsResult {
  agents: AgentUnreturned[];
  totals: PeriodCounts;
  periods: {
    /** "Yesterday", or the run of days it covers on a Monday or after a holiday, for example "Saturday and Sunday". */
    yesterday_label: string;
    yesterday_from: string;
    today_from: string;
    stale_after_days: number;
  };
  min_return_seconds: number;
  generated_at: string;
}

export interface UnreturnedOptions {
  minReturnSeconds: number;
  staleAfterDays: number;
  schedule: WorkingHoursSchedule;
  now?: Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const NAIROBI_OFFSET_MS = 3 * 60 * 60 * 1000;
const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const;
const DAY_LABELS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** The instant (ms) at which the Nairobi calendar day containing `ms` began. */
export function nairobiDayStart(ms: number): number {
  return Math.floor((ms + NAIROBI_OFFSET_MS) / DAY_MS) * DAY_MS - NAIROBI_OFFSET_MS;
}

/** 0 = Sunday ... 6 = Saturday for the Nairobi day that starts at `dayStartMs`. 1 January 1970 was a Thursday. */
function weekdayOf(dayStartMs: number): number {
  return (((Math.floor((dayStartMs + NAIROBI_OFFSET_MS) / DAY_MS) + 4) % 7) + 7) % 7;
}

function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * Where the "yesterday" period starts. It is yesterday, extended back over any days the business is closed so that on
 * a Monday it covers the weekend instead of only Sunday. The extension stops at the most recent working day before today.
 */
export function yesterdayWindow(now: Date, schedule: WorkingHoursSchedule): { fromMs: number; todayMs: number; label: string } {
  const todayMs = nairobiDayStart(now.getTime());
  let fromMs = todayMs - DAY_MS;
  for (let back = 1; back <= 14; back++) {
    const dayStart = todayMs - back * DAY_MS;
    const open = schedule?.[DAY_NAMES[weekdayOf(dayStart)]]?.enabled;
    if (open) {
      fromMs = dayStart;
      break;
    }
  }
  if (fromMs === todayMs - DAY_MS) return { fromMs, todayMs, label: 'Yesterday' };
  const names: string[] = [];
  for (let d = fromMs; d < todayMs; d += DAY_MS) names.push(DAY_LABELS[weekdayOf(d)]);
  return { fromMs, todayMs, label: joinNames(names) };
}

function ms(value: string | Date): number {
  return new Date(value).getTime();
}

function emptyCounts(): PeriodCounts {
  return { today: 0, yesterday: 0, recent: 0, older: 0, stale: 0, total: 0 };
}

export function computeUnreturnedCalls(
  missed: ReadonlyArray<MissedCallEvent>,
  reached: ReadonlyArray<ReachedCallEvent>,
  attempts: ReadonlyArray<OutgoingAttemptEvent>,
  options: UnreturnedOptions
): UnreturnedCallsResult {
  const now = options.now ?? new Date();
  const required = Math.max(0, Number.isFinite(options.minReturnSeconds) ? options.minReturnSeconds : 0);
  const staleAfterDays = Math.max(1, Number.isFinite(options.staleAfterDays) ? options.staleAfterDays : 14);
  const window = yesterdayWindow(now, options.schedule);

  // The latest call that reached the customer, per number. It only clears missed calls that came before it.
  const lastReturn = new Map<string, number>();
  const shortReturns = new Map<string, { at: number; seconds: number }[]>();
  for (const call of reached) {
    const key = phoneKey(call.target_phone);
    const at = ms(call.timestamp);
    if (!key || Number.isNaN(at)) continue;
    const seconds = typeof call.duration === 'number' && call.duration > 0 ? call.duration : 0;
    // Length 0 means the phone did not report it (older app builds), so the call is given the benefit of the doubt.
    if (seconds === 0 || seconds >= required) {
      if (at > (lastReturn.get(key) ?? -Infinity)) lastReturn.set(key, at);
    } else {
      const list = shortReturns.get(key) ?? [];
      list.push({ at, seconds });
      shortReturns.set(key, list);
    }
  }

  const attemptTimes = new Map<string, number[]>();
  for (const attempt of attempts) {
    const key = phoneKey(attempt.target_phone);
    const at = ms(attempt.timestamp);
    if (!key || Number.isNaN(at)) continue;
    const list = attemptTimes.get(key) ?? [];
    list.push(at);
    attemptTimes.set(key, list);
  }

  // Missed calls that no reaching call has followed, grouped by person.
  const waiting = new Map<string, MissedCallEvent[]>();
  for (const call of missed) {
    const key = phoneKey(call.target_phone);
    const at = ms(call.timestamp);
    if (!key || Number.isNaN(at)) continue;
    if (at <= (lastReturn.get(key) ?? -Infinity)) continue; // already returned
    const list = waiting.get(key) ?? [];
    list.push(call);
    waiting.set(key, list);
  }

  const byAgent = new Map<string, AgentUnreturned>();
  const totals = emptyCounts();

  for (const [key, calls] of waiting) {
    calls.sort((a, b) => ms(a.timestamp) - ms(b.timestamp));
    const first = calls[0];
    const last = calls[calls.length - 1];
    const firstAt = ms(first.timestamp);
    const lastAt = ms(last.timestamp);

    let period: UnreturnedPeriod;
    const daysAgo = Math.round((window.todayMs - nairobiDayStart(lastAt)) / DAY_MS);
    if (lastAt >= window.todayMs) period = 'today';
    else if (lastAt >= window.fromMs) period = 'yesterday';
    else if (daysAgo > staleAfterDays) period = 'stale';
    else if (daysAgo <= 7) period = 'recent';
    else period = 'older';

    // PostgreSQL returns BIGINT ids as text, so they are converted before being compared with numeric ids elsewhere.
    const agentId = last.agent_id === null || last.agent_id === undefined ? null : Number(last.agent_id);
    const agentName = (last.agent_name || '').trim() || 'Unknown Agent';
    const shorts = (shortReturns.get(key) ?? []).filter((s) => s.at >= firstAt);
    const item: UnreturnedCall = {
      phone: last.target_phone,
      history_phone: historyPhone(last.target_phone),
      period,
      agent_id: agentId,
      agent_name: agentName,
      missed_attempts: calls.length,
      first_missed_at: new Date(firstAt).toISOString(),
      last_missed_at: new Date(lastAt).toISOString(),
      waiting_minutes: Math.max(0, Math.floor((now.getTime() - firstAt) / 60000)),
      callback_attempts_since: (attemptTimes.get(key) ?? []).filter((t) => t >= firstAt).length,
      too_short_returns: shorts.length,
      longest_short_return_seconds: shorts.reduce((longest, s) => Math.max(longest, s.seconds), 0),
    };

    const groupKey = agentId === null ? `name:${agentName.toLowerCase()}` : `id:${agentId}`;
    let group = byAgent.get(groupKey);
    if (!group) {
      group = { agent_id: agentId, agent_name: agentName, counts: emptyCounts(), items: [] };
      byAgent.set(groupKey, group);
    }
    group.items.push(item);
    group.counts[period] += 1;
    group.counts.total += 1;
    totals[period] += 1;
    totals.total += 1;
  }

  const agents = [...byAgent.values()];
  for (const group of agents) {
    group.items.sort((a, b) => {
      const byPeriod = PERIOD_ORDER.indexOf(a.period) - PERIOD_ORDER.indexOf(b.period);
      return byPeriod !== 0 ? byPeriod : ms(a.first_missed_at) - ms(b.first_missed_at);
    });
  }
  // Agents with the most to call back for yesterday and today first.
  agents.sort(
    (a, b) =>
      b.counts.yesterday + b.counts.today - (a.counts.yesterday + a.counts.today) ||
      b.counts.total - a.counts.total ||
      a.agent_name.localeCompare(b.agent_name)
  );

  return {
    agents,
    totals,
    periods: {
      yesterday_label: window.label,
      yesterday_from: new Date(window.fromMs).toISOString(),
      today_from: new Date(window.todayMs).toISOString(),
      stale_after_days: staleAfterDays,
    },
    min_return_seconds: required,
    generated_at: now.toISOString(),
  };
}

/** The same result without the stale customers' rows (their counts stay), and no more than `perAgent` rows per agent. */
export function forDisplay(result: UnreturnedCallsResult, perAgent = 500): { result: UnreturnedCallsResult; truncated: number } {
  let truncated = 0;
  const agents = result.agents.map((agent) => {
    const live = agent.items.filter((item) => item.period !== 'stale');
    const items = live.slice(0, perAgent);
    truncated += live.length - items.length;
    return { ...agent, items };
  });
  return { result: { ...result, agents }, truncated };
}
