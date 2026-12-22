import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, PhoneMissed, RefreshCw } from 'lucide-react';

// Calls Not Returned: missed inbound calls that no outgoing call has yet returned successfully. It sits at the top of
// the Call Activity homepage and ignores the page's date, agent and tag filters on purpose, so an unreturned customer
// never drops out of view because of a filter.

export interface UnreturnedCallRow {
  phone: string;
  history_phone: string;
  missed_attempts: number;
  first_missed_at: string;
  last_missed_at: string;
  waiting_minutes: number;
  last_agent_name: string | null;
  callback_attempts_since: number;
  too_short_returns: number;
  longest_short_return_seconds: number;
}

interface UnreturnedCallsResponse {
  items: UnreturnedCallRow[];
  total_missed_calls: number;
  repeat_callers: number;
  min_return_seconds: number;
  generated_at: string;
}

const REFRESH_MS = 60_000;

export function formatWaiting(minutes: number): string {
  if (minutes < 1) return 'under 1 min';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rest = minutes % 60;
    return rest ? `${hours} h ${rest} min` : `${hours} h`;
  }
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours ? `${days} d ${restHours} h` : `${days} d`;
}

export function formatNairobi(iso: string): string {
  return new Date(iso).toLocaleString('en-GB', {
    timeZone: 'Africa/Nairobi',
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function UnreturnedCallsPanel({
  minReturnSeconds,
  onInspectContact,
}: {
  /** The saved setting. A change refreshes the list, because the setting decides what counts as returned. */
  minReturnSeconds?: number;
  onInspectContact: (phone: string) => void;
}) {
  const [data, setData] = useState<UnreturnedCallsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/unreturned-calls');
      if (!res.ok) throw new Error(`Request failed (${res.status})`);
      setData(await res.json());
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load unreturned calls.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const timer = setInterval(load, REFRESH_MS);
    return () => clearInterval(timer);
  }, [load, minReturnSeconds]);

  const items = data?.items ?? [];
  const hasItems = items.length > 0;
  const threshold = data?.min_return_seconds ?? minReturnSeconds;

  return (
    <section
      id="unreturned-calls-panel"
      className={`rounded-2xl border shadow-xs overflow-hidden ${
        hasItems ? 'border-rose-300 bg-rose-50/40' : 'border-emerald-200 bg-emerald-50/40'
      }`}
      aria-label="Calls not returned"
    >
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 p-5">
        <div className="flex items-start gap-3">
          <div
            className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
              hasItems ? 'bg-rose-100 text-rose-700' : 'bg-emerald-100 text-emerald-700'
            }`}
          >
            {hasItems ? <PhoneMissed className="w-5 h-5" /> : <CheckCircle2 className="w-5 h-5" />}
          </div>
          <div>
            <h2 className="text-lg font-bold text-slate-900">Calls Not Returned</h2>
            <p className="text-xs text-slate-600 mt-0.5 max-w-2xl">
              Inbound calls we missed that have not yet been returned. A call is returned only when an outgoing call to
              that number connects and lasts at least {threshold ?? 30} seconds. This list ignores the date and agent
              filters and keeps every customer until they are reached.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3">
          {data && (
            <div className="flex items-center gap-4 text-right">
              <div>
                <div id="unreturned-count-numbers" className="text-2xl font-extrabold text-slate-900 leading-none">
                  {items.length}
                </div>
                <div className="text-[10px] font-bold uppercase text-slate-500 mt-1">Numbers waiting</div>
              </div>
              <div>
                <div id="unreturned-count-repeat" className={`text-2xl font-extrabold leading-none ${data.repeat_callers ? 'text-rose-700' : 'text-slate-900'}`}>
                  {data.repeat_callers}
                </div>
                <div className="text-[10px] font-bold uppercase text-slate-500 mt-1">Called 2+ times</div>
              </div>
            </div>
          )}
          <button
            id="btn-refresh-unreturned"
            type="button"
            onClick={load}
            className="p-2 bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 rounded-xl transition-all h-[36px] flex items-center justify-center"
            title="Refresh unreturned calls"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {error && (
        <div className="mx-5 mb-5 px-3 py-2 rounded-lg bg-amber-50 border border-amber-200 text-xs font-semibold text-amber-800 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          Could not refresh this list ({error}). The figures shown may be out of date.
        </div>
      )}

      {data && !hasItems && (
        <div className="mx-5 mb-5 px-3 py-2.5 rounded-lg bg-white border border-emerald-200 text-sm font-semibold text-emerald-800">
          Every missed inbound call has been returned successfully.
        </div>
      )}

      {hasItems && (
        <div className="overflow-x-auto border-t border-rose-200 bg-white">
          <table className="w-full text-sm" id="unreturned-calls-table">
            <thead>
              <tr className="text-left text-[10px] font-bold uppercase text-slate-500 bg-slate-50">
                <th className="px-4 py-2">Customer number</th>
                <th className="px-4 py-2">Missed calls</th>
                <th className="px-4 py-2">First missed</th>
                <th className="px-4 py-2">Latest missed</th>
                <th className="px-4 py-2">Waiting</th>
                <th className="px-4 py-2">Our callback attempts</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {items.map((row) => {
                const repeat = row.missed_attempts >= 2;
                return (
                  <tr
                    key={row.phone}
                    onClick={() => onInspectContact(row.history_phone || row.phone)}
                    className={`cursor-pointer hover:bg-slate-50 ${repeat ? 'bg-rose-50/60' : ''}`}
                    title="Open contact history"
                  >
                    <td className="px-4 py-2.5 font-mono font-bold text-slate-900">{row.phone}</td>
                    <td className="px-4 py-2.5">
                      <span
                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-bold ${
                          repeat ? 'bg-rose-600 text-white' : 'bg-slate-100 text-slate-700'
                        }`}
                      >
                        {row.missed_attempts}
                        {repeat ? ' repeat caller' : ''}
                      </span>
                    </td>
                    <td className="px-4 py-2.5 text-slate-700">{formatNairobi(row.first_missed_at)}</td>
                    <td className="px-4 py-2.5 text-slate-700">{formatNairobi(row.last_missed_at)}</td>
                    <td className="px-4 py-2.5 font-bold text-slate-900">{formatWaiting(row.waiting_minutes)}</td>
                    <td className="px-4 py-2.5 text-slate-700">
                      {row.callback_attempts_since === 0 ? (
                        <span className="font-bold text-rose-700">None yet</span>
                      ) : (
                        row.callback_attempts_since
                      )}
                      {row.too_short_returns > 0 && (
                        <span className="block text-[11px] text-amber-700">
                          Connected {row.too_short_returns}x but under {threshold}s (longest {row.longest_short_return_seconds}s)
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="px-4 py-2 text-[11px] text-slate-500 border-t border-slate-100">
            Times are Nairobi time. Select a row to open the full call and SMS history for that number.
          </p>
        </div>
      )}
    </section>
  );
}
