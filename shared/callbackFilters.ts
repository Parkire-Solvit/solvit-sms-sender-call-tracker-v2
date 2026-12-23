import { callbackReferenceMs, parseCallbackDateMs } from '../src/lib/callbackOrder';
import { describeDateRange, jobInDateRange, type DatedJob, type PendingDateRange } from './pendingPerformance';
import type { CallbackJob } from '../src/types/callbacks';

// Scheduling's uploaded date is the initiation date. Missing dates stay outside a range.
export function callbackInRange(job: DatedJob & { initiated_date?: unknown }, range: PendingDateRange | null) {
  if (range?.basis !== 'SCHEDULE') return jobInDateRange(job, range);
  const ms = parseCallbackDateMs(job.initiated_date);
  return Number.isFinite(ms) && jobInDateRange({ schedule_date: ms }, range);
}

export function callbackRangeLabel(range: PendingDateRange | null) {
  return describeDateRange(range).replace('Schedule date (upload)', 'Initiated date');
}

export function matchesCallbackStatus(job: CallbackJob, status: string, now: number) {
  switch (status) {
    case 'ALL': return true;
    case 'OVERDUE': return job.status === 'AMBER' && now - callbackReferenceMs(job) > 3 * 86400000;
    case 'SCHEDULED': return job.status === 'GREEN' && job.latest_outcome !== 'ABSENT_FROM_LATEST_EXPORT';
    case 'UPLOAD': return job.status === 'GREEN' && job.latest_outcome === 'ABSENT_FROM_LATEST_EXPORT';
    case 'MAX_ATTEMPTS': return job.status === 'RED' && job.latest_outcome === 'MAX_ATTEMPTS_REACHED';
    default: return job.status === status;
  }
}
