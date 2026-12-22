// tests/unreturnedCalls.test.ts
// Calls Not Returned: which missed inbound calls are still waiting, whose they are, and which period they fall in.
import { computeUnreturnedCalls, forDisplay, historyPhone, nairobiDayStart, phoneKey, yesterdayWindow } from "../unreturnedCalls";
import { appStatus, parseOccurredAt, parseReportedVersionCode, parseReportedVersionName } from "../agentAppStatus";
import { sanitizeUnreturnedCallDuration, sanitizeWholeNumber } from "../settingsManager";
import { DEFAULT_SETTINGS, DEFAULT_WORKING_HOURS } from "../src/types/compliance";

function assert(condition: boolean, message: string) {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

// Tuesday 22 December 2026, 12:00 Nairobi. Nairobi is UTC+3 and has no daylight saving.
const TUESDAY = new Date("2026-12-22T09:00:00.000Z");
const MONDAY = new Date("2026-12-21T09:00:00.000Z");
const iso = (day: string, hhmm: string) => `${day}T${hhmm}:00.000Z`;
const missed = (id: number, phone: string, time: string, agentId = 1, agent = "Amina") => ({ id, target_phone: phone, timestamp: time, agent_id: agentId, agent_name: agent });
const reached = (phone: string, time: string, duration: number) => ({ target_phone: phone, timestamp: time, duration });
const dial = (phone: string, time: string) => ({ target_phone: phone, timestamp: time });
const run = (m: any[], r: any[] = [], a: any[] = [], extra: Record<string, unknown> = {}) =>
  computeUnreturnedCalls(m, r, a, { minReturnSeconds: 30, staleAfterDays: 14, schedule: DEFAULT_WORKING_HOURS, now: TUESDAY, ...extra } as any);
const items = (result: ReturnType<typeof run>) => result.agents.flatMap((agent) => agent.items);

console.log("Running tests for Calls Not Returned...");

// Phone spellings are one person; history opens on the international spelling.
assert(phoneKey("0722123456") === "722123456" && phoneKey("+254722123456") === "722123456", "number key");
assert(historyPhone("0722123456") === "+254722123456" && historyPhone("722123456") === "+254722123456", "history phone, Kenyan");
assert(historyPhone("+442071838750") === "+442071838750", "a foreign number is not rewritten");

// The customer who rang three times and never got through is one row with three attempts, owned by the latest agent.
{
  const r = run([
    missed(1, "0722123456", iso("2026-12-21", "05:00"), 1, "Amina"),
    missed(2, "+254722123456", iso("2026-12-21", "08:00"), 1, "Amina"),
    missed(3, "722123456", iso("2026-12-21", "10:00"), 2, "Brian"),
  ]);
  assert(items(r).length === 1, "one row for one person");
  const row = items(r)[0];
  assert(row.missed_attempts === 3, "three missed calls");
  assert(row.agent_name === "Brian" && row.agent_id === 2, "owned by the agent of the most recent missed call");
  assert(row.period === "yesterday", "latest miss was yesterday");
  assert(row.history_phone === "+254722123456", "history spelling");
  assert(r.totals.yesterday === 1 && r.totals.total === 1, "totals");
}

// What counts as a return.
{
  const base = [missed(1, "0722123456", iso("2026-12-21", "08:00"))];
  assert(items(run(base, [reached("0722123456", iso("2026-12-21", "08:30"), 45)])).length === 0, "45s connected call clears");
  assert(items(run(base, [reached("0722123456", iso("2026-12-21", "08:30"), 30)])).length === 0, "exactly 30s clears");
  const short = run(base, [reached("0722123456", iso("2026-12-21", "08:30"), 29)]);
  assert(items(short).length === 1, "29s does not clear");
  assert(items(short)[0].too_short_returns === 1 && items(short)[0].longest_short_return_seconds === 29, "the short connection is reported");
  assert(items(run(base, [reached("0722123456", iso("2026-12-21", "08:30"), 0)])).length === 0, "unknown length (older app builds) counts as returned");
  assert(items(run(base, [reached("0722123456", iso("2026-12-21", "08:30"), 45)], [], { minReturnSeconds: 60 })).length === 1, "setting raised to 60s: 45s no longer clears");
  assert(items(run(base, [reached("0733999888", iso("2026-12-21", "08:30"), 300)])).length === 1, "another number's call does not clear it");
  assert(items(run(base, [reached("+254722123456", iso("2026-12-21", "07:00"), 300)])).length === 1, "a call before the miss does not clear it");
  assert(items(run(base, [], [dial("0722123456", iso("2026-12-21", "09:00"))])).length === 1, "an unconnected dial does not clear it");
  assert(items(run(base, [], [dial("0722123456", iso("2026-12-21", "07:00")), dial("+254722123456", iso("2026-12-21", "09:00")), dial("0722123456", iso("2026-12-22", "05:00"))]))[0].callback_attempts_since === 2, "only dials after the first miss are counted");
}

// A return clears only the calls before it; a later miss is new and starts the wait again.
{
  const r = run(
    [missed(1, "0722123456", iso("2026-12-20", "08:00")), missed(2, "0722123456", iso("2026-12-21", "11:00"))],
    [reached("0722123456", iso("2026-12-21", "09:00"), 120)]
  );
  assert(items(r).length === 1 && items(r)[0].missed_attempts === 1 && items(r)[0].first_missed_at === iso("2026-12-21", "11:00"), "only the miss after the return remains");
}

// Periods, on a Tuesday.
{
  const at = (day: string, hhmm = "08:00") => iso(day, hhmm);
  const r = run([
    missed(1, "0711000001", at("2026-12-22", "06:00")), // today
    missed(2, "0711000002", at("2026-12-21", "08:00")), // yesterday
    missed(3, "0711000003", at("2026-12-19", "08:00")), // 3 days ago
    missed(4, "0711000004", at("2026-12-14", "08:00")), // 8 days ago
    missed(5, "0711000005", at("2026-12-08", "08:00")), // 14 days ago: still within the limit
    missed(6, "0711000006", at("2026-12-07", "08:00")), // 15 days ago: stale
    missed(7, "0711000007", at("2026-03-21", "08:00")), // months ago: stale
  ]);
  const period = (phone: string) => items(r).find((i) => phoneKey(i.phone) === phoneKey(phone))!.period;
  assert(period("0711000001") === "today", "today");
  assert(period("0711000002") === "yesterday", "yesterday");
  assert(period("0711000003") === "recent", "within 7 days");
  assert(period("0711000004") === "older", "8 days");
  assert(period("0711000005") === "older", "14 days is not yet stale");
  assert(period("0711000006") === "stale", "15 days is stale");
  assert(period("0711000007") === "stale", "months old is stale");
  assert(r.totals.stale === 2 && r.totals.total === 7, "stale ones are counted");
  assert(r.periods.yesterday_label === "Yesterday", "label on a Tuesday");
  const shown = forDisplay(r);
  assert(items(shown.result).length === 5 && shown.result.totals.stale === 2, "stale rows are not listed but still counted");
  assert(forDisplay(r, 2).truncated === 3, "the per-agent cap reports what it left out");
}

// Nairobi midnight is the boundary between yesterday and today, not UTC midnight.
{
  const r = run([missed(1, "0711000001", iso("2026-12-21", "20:59")), missed(2, "0711000002", iso("2026-12-21", "21:01"))]);
  const period = (phone: string) => items(r).find((i) => phoneKey(i.phone) === phoneKey(phone))!.period;
  assert(period("0711000001") === "yesterday" && period("0711000002") === "today", "23:59 Monday vs 00:01 Tuesday in Nairobi");
  assert(nairobiDayStart(Date.parse(iso("2026-12-22", "09:00"))) === Date.parse(iso("2026-12-21", "21:00")), "day starts at 21:00 UTC");
}

// A person who rang long ago and again yesterday belongs to yesterday.
{
  const r = run([missed(1, "0722123456", iso("2026-03-21", "08:00")), missed(2, "0722123456", iso("2026-12-21", "08:00"))]);
  assert(items(r)[0].period === "yesterday" && items(r)[0].missed_attempts === 2, "period follows the latest miss");
}

// On a Monday, "yesterday" covers the weekend back to the last working day (Saturday is a working day by default).
{
  const w = yesterdayWindow(MONDAY, DEFAULT_WORKING_HOURS);
  assert(w.label === "Saturday and Sunday", `Monday label (got ${w.label})`);
  const r = run(
    [missed(1, "0711000001", iso("2026-12-19", "08:00")), missed(2, "0711000002", iso("2026-12-18", "08:00"))],
    [], [], { now: MONDAY }
  );
  const period = (phone: string) => items(r).find((i) => phoneKey(i.phone) === phoneKey(phone))!.period;
  assert(period("0711000001") === "yesterday" && period("0711000002") === "recent", "Saturday is in the period, Friday is not");
  const noSaturday = { ...DEFAULT_WORKING_HOURS, saturday: { ...DEFAULT_WORKING_HOURS.saturday, enabled: false } };
  assert(yesterdayWindow(MONDAY, noSaturday).label === "Friday, Saturday and Sunday", "with Saturday closed it reaches back to Friday");
  assert(yesterdayWindow(TUESDAY, DEFAULT_WORKING_HOURS).label === "Yesterday", "an ordinary day is just yesterday");
}

// Agents: most to call back first, and unknown ownership is named.
{
  const r = run([
    missed(1, "0711000001", iso("2026-12-21", "08:00"), 1, "Amina"),
    missed(2, "0711000002", iso("2026-12-21", "08:00"), 2, "Brian"),
    missed(3, "0711000003", iso("2026-12-21", "08:00"), 2, "Brian"),
    missed(4, "0711000004", iso("2026-12-21", "08:00"), null as any, null as any),
  ]);
  assert(r.agents[0].agent_name === "Brian" && r.agents[0].counts.yesterday === 2, "busiest agent first");
  assert(r.agents.some((a) => a.agent_name === "Unknown Agent"), "unowned calls go to Unknown Agent");
}

// The database hands back agent ids as text; they must still group together and compare equal to numeric ids.
{
  const r = run([missed(1, "0711000001", iso("2026-12-21", "08:00"), "7" as any, "Amina"), missed(2, "0711000002", iso("2026-12-21", "09:00"), 7, "Amina")]);
  assert(r.agents.length === 1 && r.agents[0].agent_id === 7 && typeof r.agents[0].agent_id === "number", "text and numeric ids are one agent, as a number");
}

// Oldest first within a period; unusable rows are skipped.
{
  const r = run([missed(1, "0711000001", iso("2026-12-21", "10:00")), missed(2, "0711000002", iso("2026-12-21", "07:00"))]);
  assert(items(r).map((i) => phoneKey(i.phone)).join() === "711000002,711000001", "longest waiting first");
  assert(items(run([missed(1, "", iso("2026-12-21", "08:00")), missed(2, "0722123456", "not a date")])).length === 0, "bad rows skipped");
}

// Settings.
assert(DEFAULT_SETTINGS.unreturned_call_min_duration === 30 && DEFAULT_SETTINGS.unreturned_stale_after_days === 14 && DEFAULT_SETTINGS.latest_app_version_code === 3, "defaults");
assert(sanitizeUnreturnedCallDuration(99999, 30) === 600 && sanitizeUnreturnedCallDuration(-5, 30) === 0 && sanitizeUnreturnedCallDuration("abc", 30) === 30, "length setting is clamped");
assert(sanitizeWholeNumber("20", 14, 1, 365) === 20 && sanitizeWholeNumber(0, 14, 1, 365) === 1 && sanitizeWholeNumber(9999, 14, 1, 365) === 365 && sanitizeWholeNumber(null, 14, 1, 365) === 14, "whole number setting is clamped");

// App status and what phones report.
assert(appStatus(null, 3) === "not_reporting" && appStatus(0, 3) === "not_reporting" && appStatus(undefined, 3) === "not_reporting", "nothing reported");
assert(appStatus(2, 3) === "update_needed" && appStatus(3, 3) === "latest" && appStatus(4, 3) === "latest", "version comparison");
assert(parseReportedVersionCode(3) === 3 && parseReportedVersionCode("3") === 3 && parseReportedVersionCode(0) === null && parseReportedVersionCode("x") === null && parseReportedVersionCode(2e9) === null, "version code parsing");
assert(parseReportedVersionName(" 1.2 ") === "1.2" && parseReportedVersionName("<b>1.2</b>") === "b1.2b" && parseReportedVersionName("") === null && parseReportedVersionName(5) === null, "version name is cleaned");
const now = new Date("2026-12-22T09:00:00.000Z");
assert(parseOccurredAt(now.getTime() - 3600_000, now)?.getTime() === now.getTime() - 3600_000, "a retried event keeps its time");
assert(parseOccurredAt(now.getTime() - 8 * 86400_000, now) === null && parseOccurredAt(now.getTime() + 3600_000, now) === null && parseOccurredAt("x", now) === null, "implausible times are ignored");

console.log("All Calls Not Returned tests passed!");
// END tests/unreturnedCalls.test.ts
