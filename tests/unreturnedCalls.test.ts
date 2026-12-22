// tests/unreturnedCalls.test.ts
// Calls Not Returned: which missed inbound calls are still waiting for a successful return.
import { computeUnreturnedCalls, historyPhone, phoneKey } from "../unreturnedCalls";
import { sanitizeUnreturnedCallDuration } from "../settingsManager";
import { DEFAULT_SETTINGS } from "../src/types/compliance";

function assert(condition: boolean, message: string) {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

const at = (hhmm: string, day = "2026-12-21") => `${day}T${hhmm}:00.000Z`;
const NOW = new Date("2026-12-22T09:00:00.000Z");
const missed = (id: number, phone: string, time: string, agent = "Amina") => ({ id, target_phone: phone, timestamp: time, agent_name: agent });
const connected = (phone: string, time: string, duration: number) => ({ target_phone: phone, timestamp: time, duration });
const dial = (phone: string, time: string) => ({ target_phone: phone, timestamp: time });

console.log("Running tests for Calls Not Returned...");

// Phone formats are one person.
assert(phoneKey("0722123456") === "722123456", "local format");
assert(phoneKey("+254722123456") === "722123456", "international format");
assert(phoneKey("254 722 123 456") === "722123456", "spaced format");
assert(phoneKey("") === "" && phoneKey(null) === "", "empty numbers have no key");

// The history lookup gets the international spelling for Kenyan numbers, and anything else unchanged.
assert(historyPhone("0722123456") === "+254722123456", "local Kenyan number");
assert(historyPhone("722123456") === "+254722123456", "bare nine digit Kenyan number");
assert(historyPhone("254722123456") === "+254722123456", "254 Kenyan number");
assert(historyPhone("+254722123456") === "+254722123456", "international Kenyan number");
assert(historyPhone("+442071838750") === "+442071838750", "a foreign number is not rewritten");
assert(historyPhone("") === "", "empty stays empty");

// The customer who rang three times and never got through stays on the list as one row with three attempts.
{
  const r = computeUnreturnedCalls(
    [missed(1, "0722123456", at("08:00")), missed(2, "+254722123456", at("10:00")), missed(3, "722123456", at("12:00"))],
    [], [], 30, NOW
  );
  assert(r.items.length === 1, "three calls from one person are one row");
  assert(r.items[0].missed_attempts === 3, "all three missed calls are counted");
  assert(r.repeat_callers === 1 && r.total_missed_calls === 3, "repeat caller and total counters");
  assert(r.items[0].waiting_minutes === (24 + 1) * 60, "waiting is measured from the first missed call");
  assert(r.items[0].history_phone === "+254722123456", "history opens on the international spelling");
  assert(r.items[0].first_missed_at === at("08:00") && r.items[0].last_missed_at === at("12:00"), "first and latest missed times");
}

// A connected return that lasts long enough clears everything before it.
{
  const r = computeUnreturnedCalls(
    [missed(1, "0722123456", at("08:00")), missed(2, "0722123456", at("09:00"))],
    [connected("0722123456", at("09:30"), 45)], [], 30, NOW
  );
  assert(r.items.length === 0, "a 45 second connected return clears the missed calls");
}

// Exactly the required length counts; one second short does not.
{
  const exact = computeUnreturnedCalls([missed(1, "0722123456", at("08:00"))], [connected("0722123456", at("08:10"), 30)], [], 30, NOW);
  assert(exact.items.length === 0, "30 seconds exactly is a successful return");
  const short = computeUnreturnedCalls([missed(1, "0722123456", at("08:00"))], [connected("0722123456", at("08:10"), 29)], [], 30, NOW);
  assert(short.items.length === 1, "29 seconds is not a successful return");
  assert(short.items[0].too_short_returns === 1 && short.items[0].longest_short_return_seconds === 29, "the too-short connection is reported");
}

// The threshold is the setting: the same call is returned at 20 seconds and not returned at 60.
{
  const call = [connected("0722123456", at("08:10"), 45)];
  assert(computeUnreturnedCalls([missed(1, "0722123456", at("08:00"))], call, [], 20, NOW).items.length === 0, "45s clears at 20s threshold");
  assert(computeUnreturnedCalls([missed(1, "0722123456", at("08:00"))], call, [], 60, NOW).items.length === 1, "45s does not clear at 60s threshold");
}

// A return only clears calls that came before it; a later missed call is new.
{
  const r = computeUnreturnedCalls(
    [missed(1, "0722123456", at("08:00")), missed(2, "0722123456", at("11:00"))],
    [connected("0722123456", at("09:00"), 120)], [], 30, NOW
  );
  assert(r.items.length === 1 && r.items[0].missed_attempts === 1, "only the call after the return is still waiting");
  assert(r.items[0].first_missed_at === at("11:00"), "waiting restarts from the later missed call");
}

// A qualifying call to a different number never clears someone else's missed call.
{
  const r = computeUnreturnedCalls([missed(1, "0722123456", at("08:00"))], [connected("0733999888", at("09:00"), 300)], [], 30, NOW);
  assert(r.items.length === 1, "another number's call does not clear this one");
}

// Failed dials do not clear it but are shown as effort; dials before the first missed call are ignored.
{
  const r = computeUnreturnedCalls(
    [missed(1, "0722123456", at("08:00"))], [],
    [dial("0722123456", at("07:00")), dial("0722123456", at("08:30")), dial("+254722123456", at("09:30"))], 30, NOW
  );
  assert(r.items.length === 1, "unconnected dials leave it on the list");
  assert(r.items[0].callback_attempts_since === 2, "only dials after the first missed call are counted");
}

// Oldest first, and nothing expires however old the call is.
{
  const r = computeUnreturnedCalls(
    [missed(1, "0711000002", at("10:00")), missed(2, "0711000001", "2026-01-05T08:00:00.000Z"), missed(3, "0711000003", at("09:00", "2026-12-22"))],
    [], [], 30, NOW
  );
  assert(r.items.map((i) => phoneKey(i.phone)).join() === "711000001,711000002,711000003", "oldest unreturned call is first");
}

// Unusable rows are ignored instead of breaking the list.
{
  const r = computeUnreturnedCalls([missed(1, "", at("08:00")), missed(2, "0722123456", "not a date")], [], [], 30, NOW);
  assert(r.items.length === 0, "rows without a number or a valid time are skipped");
}

// The setting accepts whole seconds from 0 to 600 and defaults to 30.
assert(DEFAULT_SETTINGS.unreturned_call_min_duration === 30, "default is 30 seconds");
assert(sanitizeUnreturnedCallDuration(45, 30) === 45, "valid value kept");
assert(sanitizeUnreturnedCallDuration("45", 30) === 45, "numeric string accepted");
assert(sanitizeUnreturnedCallDuration(-5, 30) === 0, "negative becomes 0");
assert(sanitizeUnreturnedCallDuration(99999, 30) === 600, "capped at 600");
assert(sanitizeUnreturnedCallDuration(12.9, 30) === 12, "fractions are floored");
assert(sanitizeUnreturnedCallDuration("abc", 30) === 30, "garbage keeps the fallback");
assert(sanitizeUnreturnedCallDuration(null, 30) === 30 && sanitizeUnreturnedCallDuration(undefined, 30) === 30, "missing keeps the fallback");

console.log("All Calls Not Returned tests passed!");
// END tests/unreturnedCalls.test.ts
