// Calls Not Returned: inbound calls Solvit missed and has not yet returned successfully.
//
// Definition (agreed with the business):
//  - An inbound call counts when its status is MISSED.
//  - It is returned successfully only by a later outgoing call to the same number that CONNECTED and lasted at least
//    `minReturnSeconds`. A connection shorter than that, or an attempt that never connected, does not clear it.
//  - Any number of missed calls from the same person stay on the list until one qualifying return happens after them.
//  - Nothing expires: the oldest unreturned call stays visible however old it is.
//
// Pure functions only (no database, no clock): the server supplies the events and the current time.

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

/** An outgoing call that connected, with its length in seconds. */
export interface ConnectedCallEvent {
  target_phone: string;
  timestamp: string | Date;
  duration?: number | null;
}

/** An outgoing dial of any outcome (OUTGOING, NOT_PICKED, FAILED, BUSY, NO_ANSWER), used to show how hard Solvit has tried. */
export interface OutgoingAttemptEvent {
  target_phone: string;
  timestamp: string | Date;
}

export interface UnreturnedCall {
  /** Number as last seen on the missed call, for display and for opening the contact history. */
  phone: string;
  /** The same number spelled so the contact history lookup finds every call to and from it. */
  history_phone: string;
  /** How many missed inbound calls are still waiting for a successful return. */
  missed_attempts: number;
  first_missed_at: string;
  last_missed_at: string;
  /** Whole minutes from the first unreturned missed call to `now`. */
  waiting_minutes: number;
  /** Agent that the latest missed call was recorded against. */
  last_agent_name: string | null;
  /** Outgoing dials to this number since the first unreturned missed call, whatever their outcome. */
  callback_attempts_since: number;
  /** Outgoing calls since then that connected but were shorter than the required length, so did not count. */
  too_short_returns: number;
  /** The longest of those too-short connections, in seconds (0 when there were none). */
  longest_short_return_seconds: number;
}

export interface UnreturnedCallsResult {
  items: UnreturnedCall[];
  /** Missed calls still waiting, across all numbers. */
  total_missed_calls: number;
  /** Numbers that have called more than once without a successful return. */
  repeat_callers: number;
  min_return_seconds: number;
  generated_at: string;
}

function ms(value: string | Date): number {
  return new Date(value).getTime();
}

export function computeUnreturnedCalls(
  missed: ReadonlyArray<MissedCallEvent>,
  connected: ReadonlyArray<ConnectedCallEvent>,
  attempts: ReadonlyArray<OutgoingAttemptEvent>,
  minReturnSeconds: number,
  now: Date = new Date()
): UnreturnedCallsResult {
  const required = Math.max(0, Number.isFinite(minReturnSeconds) ? minReturnSeconds : 0);

  // The latest qualifying return per number. A connected call only clears missed calls that came before it.
  const lastQualifyingReturn = new Map<string, number>();
  const shortReturns = new Map<string, { at: number; seconds: number }[]>();
  for (const call of connected) {
    const key = phoneKey(call.target_phone);
    const at = ms(call.timestamp);
    if (!key || Number.isNaN(at)) continue;
    const seconds = typeof call.duration === 'number' && call.duration > 0 ? call.duration : 0;
    if (seconds >= required) {
      if (at > (lastQualifyingReturn.get(key) ?? -Infinity)) lastQualifyingReturn.set(key, at);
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

  // Missed calls that no qualifying return has followed, grouped by person.
  const waiting = new Map<string, MissedCallEvent[]>();
  for (const call of missed) {
    const key = phoneKey(call.target_phone);
    const at = ms(call.timestamp);
    if (!key || Number.isNaN(at)) continue;
    if (at <= (lastQualifyingReturn.get(key) ?? -Infinity)) continue; // already returned
    const list = waiting.get(key) ?? [];
    list.push(call);
    waiting.set(key, list);
  }

  const items: UnreturnedCall[] = [];
  for (const [key, calls] of waiting) {
    calls.sort((a, b) => ms(a.timestamp) - ms(b.timestamp));
    const first = calls[0];
    const last = calls[calls.length - 1];
    const firstAt = ms(first.timestamp);
    const shorts = (shortReturns.get(key) ?? []).filter((s) => s.at >= firstAt);
    items.push({
      phone: last.target_phone,
      history_phone: historyPhone(last.target_phone),
      missed_attempts: calls.length,
      first_missed_at: new Date(first.timestamp).toISOString(),
      last_missed_at: new Date(last.timestamp).toISOString(),
      waiting_minutes: Math.max(0, Math.floor((now.getTime() - firstAt) / 60000)),
      last_agent_name: last.agent_name ?? null,
      callback_attempts_since: (attemptTimes.get(key) ?? []).filter((t) => t >= firstAt).length,
      too_short_returns: shorts.length,
      longest_short_return_seconds: shorts.reduce((longest, s) => Math.max(longest, s.seconds), 0),
    });
  }

  // Oldest first: whoever has waited longest is at the top.
  items.sort((a, b) => ms(a.first_missed_at) - ms(b.first_missed_at));

  return {
    items,
    total_missed_calls: items.reduce((sum, item) => sum + item.missed_attempts, 0),
    repeat_callers: items.filter((item) => item.missed_attempts >= 2).length,
    min_return_seconds: required,
    generated_at: now.toISOString(),
  };
}
