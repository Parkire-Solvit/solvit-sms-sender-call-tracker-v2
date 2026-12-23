import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callbackInRange, callbackRangeLabel, matchesCallbackStatus } from '../shared/callbackFilters';
import type { CallbackJob } from '../src/types/callbacks';

const now = Date.parse('2026-12-23T12:00:00Z');
const base = { status: 'AMBER', first_imported_at: '2026-11-30T21:00:00Z',
  initiated_date: '01/10/2026', closed_at: null } as CallbackJob;
test('Scheduling ranges include Nairobi boundaries and distinguish the three dates', () => {
  const range = { basis: 'SCHEDULE', from: '2026-10-01', to: '2026-10-01' } as const;
  assert.match(callbackRangeLabel(range), /^Initiated date/);
  assert.ok(callbackInRange(base, range));
  assert.ok(!callbackInRange({ ...base, initiated_date: null }, { ...range, to: null }));
  assert.ok(!callbackInRange(base, { ...range, basis: 'CLOSED' }));
  assert.ok(callbackInRange(base, { basis: 'IMPORTED', from: '2026-12-01', to: null }));
  assert.ok(!callbackInRange(base, { basis: 'IMPORTED', from: null, to: '2026-11-30' }));
  assert.ok(callbackInRange(base, null));
});

test('status subsets separate uploads from conversions, and overdue and max attempts overlap their parent statuses', () => {
  const jobs: CallbackJob[] = [base, { ...base, initiated_date: '2026-12-20T12:00:00Z' },
    { ...base, status: 'GREEN', latest_outcome: 'SCHEDULED' },
    { ...base, status: 'GREEN', latest_outcome: 'ABSENT_FROM_LATEST_EXPORT' },
    { ...base, status: 'RED', latest_outcome: 'DECLINED' },
    { ...base, status: 'RED', latest_outcome: 'MAX_ATTEMPTS_REACHED' }];
  for (const [status, indexes] of Object.entries({
    ALL: [0,1,2,3,4,5], AMBER: [0,1], OVERDUE: [0], SCHEDULED: [2], UPLOAD: [3], RED: [4,5], MAX_ATTEMPTS: [5]
  })) {
    assert.deepEqual(jobs.filter(job => matchesCallbackStatus(job, status, now)), indexes.map(i => jobs[i]));
  }
});
