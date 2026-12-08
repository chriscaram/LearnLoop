import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api.js';
import { ErrorNote, Loading, PageTitle } from '../components/ui.jsx';

// Staff oversight of the re-engagement agent (flag ga-find_eb8070d8be07). Read-only:
// every status comes from GET /api/admin/agent-outreach, derived on read from the
// notifications the agent created (applied_by_agent: true) and later lesson activity.
const STATUS_LABELS = { sent: 'Sent', opened: 'Opened', came_back: 'Came back', no_response: 'No response yet' };
const STATUS_CLASS = { came_back: 'answered', no_response: 'open' };
const PAGE_SIZE = 20;
const DAY_MS = 86_400_000;
const RANGES = [['today', 'Today', 1], ['1w', '1W', 7], ['2w', '2W', 14], ['1m', '1M', 30], ['custom', 'Custom', 0]];
const COLORS = { createdAt: '#5624d0', readAt: '#1e88e5', cameBackAt: '#2e7d32' };
const SERIES = [['createdAt', 'Sent'], ['readAt', 'Opened'], ['cameBackAt', 'Came back']];

const dateTime = (iso) => `${new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' })} UTC`;
const dayKey = (t) => new Date(t).toISOString().slice(0, 10);
const pct = (part, total) => (total ? Math.round((100 * part) / total) : 0);

function Ring({ label, part, total, color }) {
  const r = 34;
  const c = 2 * Math.PI * r;
  const p = pct(part, total);
  return (
    <figure className="card" style={{ textAlign: 'center', margin: 0 }}>
      <svg width="90" height="90" viewBox="0 0 90 90" role="img" aria-label={`${label}: ${part} of ${total} (${p}%)`}>
        <circle cx="45" cy="45" r={r} fill="none" stroke="#e5e7eb" strokeWidth="10" />
        <circle cx="45" cy="45" r={r} fill="none" stroke={color} strokeWidth="10" strokeDasharray={`${(c * p) / 100} ${c}`} transform="rotate(-90 45 45)" />
        <text x="45" y="50" textAnchor="middle" fontSize="15">{p}%</text>
      </svg>
      <figcaption><strong>{label}</strong><div className="muted small">{part} of {total}</div></figcaption>
    </figure>
  );
}

function DailyChart({ messages, from, to }) {
  const days = [];
  for (let t = Date.parse(from); t <= Date.parse(to) && days.length < 366; t += DAY_MS) days.push(dayKey(t));
  const counts = SERIES.map(([field]) => {
    const m = new Map();
    for (const x of messages) if (x[field]) m.set(dayKey(x[field]), (m.get(dayKey(x[field])) ?? 0) + 1);
    return m;
  });
  const max = Math.max(1, ...counts.flatMap((m) => days.map((d) => m.get(d) ?? 0)));
  const h = 120;
  const w = Math.max(days.length * 24, 120);
  if (days.length === 0) return <p className="muted small">Choose a start date on or before the end date.</p>;
  return (
    <svg width="100%" viewBox={`0 0 ${w} ${h + 20}`} role="img" aria-label="Daily sent, opened and came back">
      {days.map((d, i) => (
        <g key={d}>
          {SERIES.map(([field, label], j) => {
            const v = counts[j].get(d) ?? 0;
            const bh = (h * v) / max;
            return <rect key={field} x={i * 24 + 3 + j * 6} y={h - bh} width="5" height={bh} fill={COLORS[field]}><title>{`${d} ${label}: ${v}`}</title></rect>;
          })}
          {(days.length <= 14 || i % 7 === 0) && <text x={i * 24 + 12} y={h + 14} fontSize="8" textAnchor="middle">{d.slice(5)}</text>}
        </g>
      ))}
    </svg>
  );
}

function Stats({ totals, messages }) {
  const today = dayKey(Date.now());
  const [range, setRange] = useState('1w');
  const [custom, setCustom] = useState({ from: dayKey(Date.now() - 29 * DAY_MS), to: today });
  const days = RANGES.find(([key]) => key === range)[2];
  const from = range === 'custom' ? custom.from : dayKey(Date.now() - (days - 1) * DAY_MS);
  const to = range === 'custom' ? custom.to : today;
  return (
    <section aria-label="Agent outreach statistics">
      <div className="row">
        <Ring label="Opened out of sent" part={totals.opened} total={totals.sent} color={COLORS.readAt} />
        <Ring label="Came back out of opened" part={totals.cameBackOfOpened} total={totals.opened} color={COLORS.cameBackAt} />
      </div>
      <div className="row" role="group" aria-label="Date range">
        {RANGES.map(([key, label]) => (
          <button key={key} type="button" className={`button small ${range === key ? '' : 'ghost'}`} aria-pressed={range === key} onClick={() => setRange(key)}>{label}</button>
        ))}
        {range === 'custom' && (
          <>
            <label className="small">From <input type="date" value={custom.from} max={today} onChange={(e) => setCustom((c) => ({ ...c, from: e.target.value }))} /></label>
            <label className="small">To <input type="date" value={custom.to} max={today} onChange={(e) => setCustom((c) => ({ ...c, to: e.target.value }))} /></label>
          </>
        )}
      </div>
      <DailyChart messages={messages} from={from} to={to} />
      <p className="muted small">
        {SERIES.map(([field, label]) => <span key={field} style={{ marginRight: 12 }}><span style={{ color: COLORS[field] }}>■</span> {label}</span>)}
      </p>
    </section>
  );
}

function PersonMessages({ person }) {
  return (
    <section className="card" aria-label={`Messages to ${person.name}`}>
      <h2 className="h3">{person.name}</h2>
      <p className="muted small">{person.email}{person.organization ? ` · ${person.organization.name}` : ''}</p>
      <ol className="notification-list">
        {person.messages.map((m) => (
          <li key={m.id} className="card">
            <div className="notification-head">
              <strong>{m.title}</strong>
              <span className="status-pill">Applied by agent</span>
            </div>
            <p className="muted small">Sent {dateTime(m.createdAt)} · {m.opened ? `Opened ${dateTime(m.readAt)}` : 'Not opened'}{m.cameBackAt ? ` · Came back ${dateTime(m.cameBackAt)}` : ''}</p>
            <p>{m.body}</p>
            {m.link && <p className="muted small">Link: <code>{m.link}</code></p>}
          </li>
        ))}
      </ol>
    </section>
  );
}

export function AgentOversightPage() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(false);
  const [view, setView] = useState('people');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('all');
  const [page, setPage] = useState(0);
  const [selectedId, setSelectedId] = useState(null);

  useEffect(() => {
    api('/api/admin/agent-outreach').then(setData).catch(() => setError(true));
  }, []);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (data?.people ?? []).filter((p) => (status === 'all' || p.status === status)
      && (!q || p.name.toLowerCase().includes(q) || p.email.toLowerCase().includes(q)));
  }, [data, query, status]);
  const messages = useMemo(() => (data?.people ?? []).flatMap((p) => p.messages), [data]);

  const pages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
  const current = Math.min(page, pages - 1);
  const selected = data?.people.find((p) => p.userId === selectedId) ?? null;

  return (
    <div data-ga-oversight="true">
      <PageTitle title="AI agent outreach" subtitle="Re-engagement messages the AI agent sent to learners, and what happened next. Read-only." />
      <p className="small"><Link to="/admin">← Back to Admin</Link></p>
      {error && <ErrorNote>Agent outreach could not be loaded.</ErrorNote>}
      {!data && !error && <Loading />}
      {data && (
        <>
          <div className="tabs" role="tablist" aria-label="Agent outreach views">
            {[['people', 'People contacted'], ['stats', 'Stats']].map(([key, label]) => (
              <button key={key} type="button" role="tab" aria-selected={view === key} className={view === key ? 'active' : ''} onClick={() => setView(key)}>{label}</button>
            ))}
          </div>
          {view === 'stats' ? <Stats totals={data.totals} messages={messages} /> : (
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 24 }}>
              <section aria-label="People contacted">
                <div className="row space">
                  <label className="search">
                    <span className="sr-only">Search people</span>
                    <input type="search" placeholder="Search by name or email" value={query} onChange={(e) => { setQuery(e.target.value); setPage(0); }} />
                  </label>
                  <label className="small">
                    <span className="sr-only">Filter by status</span>
                    <select value={status} onChange={(e) => { setStatus(e.target.value); setPage(0); }}>
                      <option value="all">All statuses</option>
                      {Object.entries(STATUS_LABELS).map(([key, label]) => <option key={key} value={key}>{label} ({data.totals.byStatus[key] ?? 0})</option>)}
                    </select>
                  </label>
                </div>
                {shown.length === 0 && <p className="muted">No one matches.</p>}
                <ul className="notification-list">
                  {shown.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE).map((p) => (
                    <li key={p.userId} className={`card${p.userId === selectedId ? ' unread' : ''}`}>
                      <button type="button" className="button ghost small" aria-pressed={p.userId === selectedId} onClick={() => setSelectedId(p.userId)}>{p.name}</button>
                      <span className={`status-pill ${STATUS_CLASS[p.status] ?? ''}`}>{STATUS_LABELS[p.status]}</span>
                      <div className="muted small">{p.messages.length} {p.messages.length === 1 ? 'message' : 'messages'} · last {dateTime(p.lastMessageAt)}</div>
                    </li>
                  ))}
                </ul>
                <div className="row space">
                  <button type="button" className="button ghost small" disabled={current === 0} onClick={() => setPage(current - 1)}>Previous</button>
                  <span className="muted small">Page {current + 1} of {pages} · {shown.length} of {data.people.length} people</span>
                  <button type="button" className="button ghost small" disabled={current >= pages - 1} onClick={() => setPage(current + 1)}>Next</button>
                </div>
              </section>
              {selected ? <PersonMessages person={selected} /> : <p className="muted">Select a person to see every message the AI agent sent them.</p>}
            </div>
          )}
        </>
      )}
    </div>
  );
}