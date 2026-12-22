import { Fragment, useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, Download, PhoneMissed, RefreshCw, Smartphone } from 'lucide-react';

// Calls Not Returned: who each agent must call back, split by period. "Yesterday" is the list to work through today;
// older customers sit in lower buckets, and customers older than the stale limit are only counted (they are in the
// download). The panel ignores the page's date, agent and tag filters on purpose, so nobody drops out of view.

type Period = 'today' | 'yesterday' | 'recent' | 'older' | 'stale';
type AppStatus = 'latest' | 'update_needed' | 'not_reporting';

export interface UnreturnedCallRow {
  phone: string;
  history_phone: string;
  period: Period;
  missed_attempts: number;
  first_missed_at: string;
  last_missed_at: string;
  waiting_minutes: number;
  callback_attempts_since: number;
  too_short_returns: number;
  longest_short_return_seconds: number;
}

type Counts = Record<Period, number> & { total: number };

interface AgentBlock {
  agent_id: number | null;
  agent_name: string;
  counts: Counts;
  items: UnreturnedCallRow[];
  archived: boolean;
  last_active_at: string | null;
  app: { status: AppStatus; version_code: number | null; version_name: string | null; seen_at: string | null };
}

interface Response {
  scope: 'all' | 'own';
  agents: AgentBlock[];
  totals: Counts;
  periods: { yesterday_label: string; stale_after_days: number };
  min_return_seconds: number;
  latest_app_version_code: number;
  truncated: number;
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

export function formatNairobi(iso: string | null): string {
  if (!iso) return 'never';
  return new Date(iso).toLocaleString('en-GB', {
    timeZone: 'Africa/Nairobi',
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function AppBadge({ app, latest }: { app: AgentBlock['app']; latest: number }) {
  const version = app.version_name ? `v${app.version_name}` : app.version_code ? `build ${app.version_code}` : '';
  if (app.status === 'latest') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-100 text-emerald-800" title={`Reported ${formatNairobi(app.seen_at)}`}>
        <Smartphone className="w-3 h-3" /> Latest app {version}
      </span>
    );
  }
  if (app.status === 'update_needed') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-100 text-amber-800" title={`Reported ${formatNairobi(app.seen_at)}. Newest build is ${latest}.`}>
        <Smartphone className="w-3 h-3" /> Update needed {version}
      </span>
    );
  }
  return (
    <span
      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-rose-100 text-rose-800"
      title="This phone has not reported an app version. It is either on an older build or has not sent anything since being updated."
    >
      <Smartphone className="w-3 h-3" /> Old app, no version reported
    </span>
  );
}

function CustomerRows({
  rows,
  threshold,
  onInspectContact,
}: {
  rows: UnreturnedCallRow[];
  threshold: number;
  onInspectContact: (phone: string) => void;
}) {
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="text-left text-[10px] font-bold uppercase text-slate-500 bg-slate-50">
          <th className="px-4 py-2">Customer number</th>
          <th className="px-4 py-2">Missed calls</th>
          <th className="px-4 py-2">Latest missed</th>
          <th className="px-4 py-2">Waiting</th>
          <th className="px-4 py-2">Our callback attempts</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-slate-100">
        {rows.map((row) => {
          const repeat = row.missed_attempts >= 2;
          return (
            <tr
              key={`${row.phone}-${row.last_missed_at}`}
              onClick={() => onInspectContact(row.history_phone || row.phone)}
              className={`cursor-pointer hover:bg-slate-50 ${repeat ? 'bg-rose-50/60' : ''}`}
              title="Open contact history"
            >
              <td className="px-4 py-2 font-mono font-bold text-slate-900">{row.phone}</td>
              <td className="px-4 py-2">
                <span className={`inline-flex px-2 py-0.5 rounded-full text-xs font-bold ${repeat ? 'bg-rose-600 text-white' : 'bg-slate-100 text-slate-700'}`}>
                  {row.missed_attempts}
                  {repeat ? ' repeat caller' : ''}
                </span>
              </td>
              <td className="px-4 py-2 text-slate-700">{formatNairobi(row.last_missed_at)}</td>
              <td className="px-4 py-2 font-bold text-slate-900">{formatWaiting(row.waiting_minutes)}</td>
              <td className="px-4 py-2 text-slate-700">
                {row.callback_attempts_since === 0 ? <span className="font-bold text-rose-700">None yet</span> : row.callback_attempts_since}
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
  );
}

function AgentLists({
  agent,
  yesterdayLabel,
  threshold,
  staleDays,
  onInspectContact,
}: {
  agent: AgentBlock;
  yesterdayLabel: string;
  threshold: number;
  staleDays: number;
  onInspectContact: (phone: string) => void;
}) {
  const [showEarlier, setShowEarlier] = useState(false);
  const yesterday = agent.items.filter((i) => i.period === 'yesterday');
  const today = agent.items.filter((i) => i.period === 'today');
  const earlier = agent.items.filter((i) => i.period === 'recent' || i.period === 'older');

  return (
    <div className="space-y-4">
      <section>
        <h3 className="px-4 pt-3 text-xs font-extrabold uppercase text-rose-700">
          To call back today: missed {yesterdayLabel.toLowerCase()} ({yesterday.length})
        </h3>
        {yesterday.length === 0 ? (
          <p className="px-4 py-2 text-sm font-semibold text-emerald-700">Nothing outstanding from {yesterdayLabel.toLowerCase()}.</p>
        ) : (
          <CustomerRows rows={yesterday} threshold={threshold} onInspectContact={onInspectContact} />
        )}
      </section>

      {today.length > 0 && (
        <section>
          <h3 className="px-4 text-xs font-extrabold uppercase text-slate-600">Missed today ({today.length})</h3>
          <CustomerRows rows={today} threshold={threshold} onInspectContact={onInspectContact} />
        </section>
      )}

      {(earlier.length > 0 || agent.counts.stale > 0) && (
        <section className="border-t border-slate-100">
          <button
            type="button"
            onClick={() => setShowEarlier((v) => !v)}
            className="w-full flex items-center gap-1.5 px-4 py-2 text-xs font-bold text-slate-600 hover:bg-slate-50 text-left"
          >
            {showEarlier ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
            Earlier: {earlier.length} within {staleDays} days
            {agent.counts.stale > 0 && <span className="text-slate-400 font-semibold"> and {agent.counts.stale} stale (older, in the download only)</span>}
          </button>
          {showEarlier && earlier.length > 0 && <CustomerRows rows={earlier} threshold={threshold} onInspectContact={onInspectContact} />}
        </section>
      )}
    </div>
  );
}

export function UnreturnedCallsPanel({
  settingsKey,
  onInspectContact,
}: {
  /** Changes whenever a setting that decides what appears here is saved, so the list refreshes straight away. */
  settingsKey?: string;
  onInspectContact: (phone: string) => void;
}) {
  const [data, setData] = useState<Response | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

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
  }, [load, settingsKey]);

  const agents = data?.agents ?? [];
  const own = data?.scope === 'own';
  const threshold = data?.min_return_seconds ?? 30;
  const label = data?.periods.yesterday_label ?? 'Yesterday';
  const staleDays = data?.periods.stale_after_days ?? 14;
  const latest = data?.latest_app_version_code ?? 0;
  const totals = data?.totals;
  const toCallBack = totals?.yesterday ?? 0;
  const keyOf = (a: AgentBlock) => String(a.agent_id ?? a.agent_name);
  const onLatest = agents.filter((a) => a.app.status === 'latest').length;
  const activeAgents = agents.filter((a) => !a.archived);

  const toggle = (key: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  return (
    <section
      id="unreturned-calls-panel"
      className={`rounded-2xl border shadow-xs overflow-hidden ${toCallBack > 0 ? 'border-rose-300 bg-rose-50/40' : 'border-emerald-200 bg-emerald-50/40'}`}
      aria-label="Calls not returned"
    >
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 p-5">
        <div className="flex items-start gap-3">
          <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${toCallBack > 0 ? 'bg-rose-100 text-rose-700' : 'bg-emerald-100 text-emerald-700'}`}>
            {toCallBack > 0 ? <PhoneMissed className="w-5 h-5" /> : <CheckCircle2 className="w-5 h-5" />}
          </div>
          <div>
            <h2 className="text-lg font-bold text-slate-900">{own ? 'My Calls To Return' : 'Calls Not Returned'}</h2>
            <p className="text-xs text-slate-600 mt-0.5 max-w-2xl">
              Customers who called and were missed, grouped by the agent who missed them. A customer is cleared when a later call reaches them: an outgoing call that connects, or
              their own call being answered, lasting at least {threshold} seconds. Phones that do not report call length count any connected call.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-4 flex-wrap">
          {totals && (
            <div className="flex items-center gap-5 text-right">
              <div>
                <div id="unreturned-count-yesterday" className={`text-2xl font-extrabold leading-none ${toCallBack > 0 ? 'text-rose-700' : 'text-slate-900'}`}>{toCallBack}</div>
                <div className="text-[10px] font-bold uppercase text-slate-500 mt-1">Call back today ({label.toLowerCase()})</div>
              </div>
              <div>
                <div id="unreturned-count-today" className="text-2xl font-extrabold leading-none text-slate-900">{totals.today}</div>
                <div className="text-[10px] font-bold uppercase text-slate-500 mt-1">Missed today</div>
              </div>
              <div>
                <div id="unreturned-count-earlier" className="text-2xl font-extrabold leading-none text-slate-900">{totals.recent + totals.older}</div>
                <div className="text-[10px] font-bold uppercase text-slate-500 mt-1">Earlier (under {staleDays} d)</div>
              </div>
              <div>
                <div id="unreturned-count-stale" className="text-2xl font-extrabold leading-none text-slate-400">{totals.stale}</div>
                <div className="text-[10px] font-bold uppercase text-slate-500 mt-1">Stale</div>
              </div>
            </div>
          )}
          <a
            id="btn-download-unreturned"
            href="/api/unreturned-calls/export"
            className="px-3 h-[36px] bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 rounded-xl text-xs font-bold flex items-center gap-1.5"
            title="Download every unreturned call, stale ones included, as Excel"
          >
            <Download className="w-3.5 h-3.5" /> Excel
          </a>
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

      {data && data.truncated > 0 && (
        <div className="mx-5 mb-4 px-3 py-2 rounded-lg bg-amber-50 border border-amber-200 text-xs font-semibold text-amber-800">
          {data.truncated} older customers are not listed here to keep the page fast. They are all in the Excel download.
        </div>
      )}

      {/* Agent login: their own lists straight away. */}
      {data && own && (
        <div className="border-t border-slate-200 bg-white">
          {agents.length === 0 ? (
            <p className="px-5 py-4 text-sm text-slate-600">Your login is not linked to an agent, so there is no personal list to show. Ask an administrator to link it.</p>
          ) : (
            agents.map((agent) => (
              <Fragment key={keyOf(agent)}>
                <div className="px-4 py-2 flex items-center gap-2 border-b border-slate-100">
                  <span className="text-sm font-bold text-slate-900">{agent.agent_name}</span>
                  <AppBadge app={agent.app} latest={latest} />
                </div>
                <AgentLists agent={agent} yesterdayLabel={label} threshold={threshold} staleDays={staleDays} onInspectContact={onInspectContact} />
              </Fragment>
            ))
          )}
        </div>
      )}

      {/* Administrator: every agent, with app status; open an agent to see their customers. */}
      {data && !own && (
        <div className="border-t border-rose-200 bg-white overflow-x-auto">
          <div className="px-4 py-2 flex items-center justify-between bg-slate-50 text-xs text-slate-600">
            <span id="unreturned-app-summary" className="font-semibold">
              <Smartphone className="inline w-3.5 h-3.5 mr-1" />
              {onLatest} of {activeAgents.length} agents are on the latest app (build {latest}).
            </span>
            <button
              type="button"
              className="font-bold text-slate-700 hover:text-[#ff353e]"
              onClick={() => setExpanded(expanded.size ? new Set() : new Set(agents.map(keyOf)))}
            >
              {expanded.size ? 'Collapse all' : 'Expand all'}
            </button>
          </div>
          <table className="w-full text-sm" id="unreturned-agents-table">
            <thead>
              <tr className="text-left text-[10px] font-bold uppercase text-slate-500 bg-slate-50 border-t border-slate-100">
                <th className="px-4 py-2">Agent</th>
                <th className="px-4 py-2">App</th>
                <th className="px-4 py-2">Last activity</th>
                <th className="px-4 py-2 text-right">{label}</th>
                <th className="px-4 py-2 text-right">Today</th>
                <th className="px-4 py-2 text-right">Earlier</th>
                <th className="px-4 py-2 text-right">Stale</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {agents.map((agent) => {
                const key = keyOf(agent);
                const open = expanded.has(key);
                return (
                  <Fragment key={key}>
                    <tr className="cursor-pointer hover:bg-slate-50" onClick={() => toggle(key)}>
                      <td className="px-4 py-2.5 font-bold text-slate-900">
                        <span className="inline-flex items-center gap-1.5">
                          {open ? <ChevronDown className="w-4 h-4 text-slate-400" /> : <ChevronRight className="w-4 h-4 text-slate-400" />}
                          {agent.agent_name}
                          {agent.archived && <span className="text-[10px] font-bold uppercase text-slate-400">archived</span>}
                        </span>
                      </td>
                      <td className="px-4 py-2.5"><AppBadge app={agent.app} latest={latest} /></td>
                      <td className="px-4 py-2.5 text-slate-600">{formatNairobi(agent.last_active_at)}</td>
                      <td className={`px-4 py-2.5 text-right font-extrabold ${agent.counts.yesterday > 0 ? 'text-rose-700' : 'text-slate-400'}`}>{agent.counts.yesterday}</td>
                      <td className="px-4 py-2.5 text-right font-bold text-slate-700">{agent.counts.today}</td>
                      <td className="px-4 py-2.5 text-right font-bold text-slate-700">{agent.counts.recent + agent.counts.older}</td>
                      <td className="px-4 py-2.5 text-right text-slate-400">{agent.counts.stale}</td>
                    </tr>
                    {open && (
                      <tr>
                        <td colSpan={7} className="p-0 bg-slate-50/50">
                          <AgentLists agent={agent} yesterdayLabel={label} threshold={threshold} staleDays={staleDays} onInspectContact={onInspectContact} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
          <p className="px-4 py-2 text-[11px] text-slate-500 border-t border-slate-100">
            Times are Nairobi time. Select an agent to see who they need to call back, and a customer to open their full call and SMS history.
          </p>
        </div>
      )}
    </section>
  );
}
