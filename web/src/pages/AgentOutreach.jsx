import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api.js';
import { ErrorNote, Loading, PageTitle } from '../components/ui.jsx';

const STATUS = { sent: 'Sent', opened: 'Opened', came_back: 'Came back', no_response: 'No response yet' };
const PAGE_SIZE = 20;
const DAY_MS = 86_400_000;
const RANGES = [['today', 'Today', 1], ['1w', '1W', 7], ['2w', '2W', 14], ['1m', '1M', 30], ['custom', 'Custom', null]];
const SERIES = [['sent', 'Sent', '#5624d0'], ['opened', 'Opened', '#1e6055'], ['cameBack', 'Came back', '#b4690e']];
const pct = (n, d) => (d ? Math.round((100 * n) / d) : 0);
const when = (iso) => (iso ? `${new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' })} UTC` : '');
const isoDay = (t) => new Date(t).toISOString().slice(0, 10);

function Ring({ label, part, whole }) {
  const r = 40;
  const c = 2 * Math.PI * r;
  const p = pct(part, whole);
  return (
    <figure className="card">
      <svg width="100" height="100" viewBox="0 0 100 100" role="img" aria-label={`${label}: ${part} of ${whole}, ${p}%`}>
        <circle cx="50" cy="50" r={r} fill="none" stroke="#e5e7eb" strokeWidth="10" />
        <circle cx="50" cy="50" r={r} fill="none" stroke="#5624d0" strokeWidth="10" strokeDasharray={`${(c * p) / 100} ${c}`} transform="rotate(-90 50 50)" />
        <text x="50" y="56" textAnchor="middle" fontSize="16">{p}%</text>
      </svg>
      <figcaption>{label}: {part} of {whole} ({p}%)</figcaption>
    </figure>
  );
}

function DailyChart({ daily, from, to }) {
  const byDate = new Map(daily.map((d) => [d.date, d]));
  const rows = [];
  for (let t = Date.parse(from); t <= Date.parse(to) && rows.length < 366; t += DAY_MS) {
    const date = isoDay(t);
    rows.push(byDate.get(date) ?? { date, sent: 0, opened: 0, cameBack: 0 });
  }
  const max = Math.max(1, ...rows.flatMap((r) => [r.sent, r.opened, r.cameBack]));
  const h = 120;
  return (
    <div>
      <svg width={Math.max(rows.length * 24, 120)} height={h + 4} role="img" aria-label="Sent, opened and came back per day">
        {rows.map((r, i) => SERIES.map(([key, , color], j) => {
          const bh = (r[key] / max) * h;
          return <rect key={`${r.date}-${key}`} x={i * 24 + j * 7} y={h - bh} width="6" height={bh} fill={color}><title>{`${r.date} ${key}: ${r[key]}`}</title></rect>;
        }))}
      </svg>
      <p className="muted small">{SERIES.map(([, label, color]) => <span key={label} style={{ color, marginRight: 12 }}>■ {label}</span>)} {from} – {to}</p>
    </div>
  );
}

export function AgentOutreachPage() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(false);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('all');
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState(null);
  const today = isoDay(Date.now());
  const [range, setRange] = useState('1w');
  const [custom, setCustom] = useState({ from: today, to: today });

  useEffect(() => {
    api('/api/admin/agent-outreach').then(setData).catch(() => setError(true));
  }, []);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (data?.people ?? []).filter((p) => (status === 'all' || p.status === status)
      && (!q || p.name.toLowerCase().includes(q) || (p.email ?? '').toLowerCase().includes(q)));
  }, [data, query, status]);

  if (error) return <ErrorNote>The AI outreach could not be loaded.</ErrorNote>;
  if (!data) return <Loading />;
  const pages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
  const pageItems = shown.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  const person = data.people.find((p) => p.userId === selected);
  const span = RANGES.find((r) => r[0] === range)[2];
  const from = span ? isoDay(Date.now() - (span - 1) * DAY_MS) : custom.from;
  const to = span ? today : custom.to;

  return (
    <div data-ga-oversight="">
      <PageTitle title="AI agent outreach" subtitle="Re-engagement notes the AI agent sent, read only." />
      <p><Link to="/admin">Back to Admin</Link></p>
      <section aria-label="Stats" className="row">
        <Ring label="Opened out of sent" part={data.totals.opened} whole={data.totals.sent} />
        <Ring label="Came back out of opened" part={data.totals.cameBack} whole={data.totals.opened} />
      </section>
      <section aria-label="Daily activity">
        <div className="tabs" role="tablist" aria-label="Range">
          {RANGES.map(([key, label]) => (
            <button key={key} type="button" role="tab" aria-selected={range === key} className={range === key ? 'active' : ''} onClick={() => setRange(key)}>{label}</button>
          ))}
        </div>
        {range === 'custom' && (
          <div className="row">
            <label>From <input type="date" value={custom.from} onChange={(e) => setCustom((c) => ({ ...c, from: e.target.value }))} /></label>
            <label>To <input type="date" value={custom.to} onChange={(e) => setCustom((c) => ({ ...c, to: e.target.value }))} /></label>
          </div>
        )}
        <DailyChart daily={data.daily} from={from} to={to} />
      </section>
      <div className="row space">
        <label className="search">
          <span className="sr-only">Search contacted learners</span>
          <input type="search" placeholder="Search by name or email" value={query} onChange={(e) => { setQuery(e.target.value); setPage(0); }} />
        </label>
        <label>Status{' '}
          <select value={status} onChange={(e) => { setStatus(e.target.value); setPage(0); }}>
            <option value="all">All</option>
            {Object.entries(STATUS).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </select>
        </label>
        <span className="muted small">{shown.length} of {data.people.length} learners</span>
      </div>
      <div className="row" style={{ alignItems: 'flex-start' }}>
        <div className="table-wrap" style={{ flex: 1 }}>
          <table>
            <thead><tr><th scope="col">Learner</th><th scope="col">Status</th><th scope="col">Last sent</th></tr></thead>
            <tbody>
              {pageItems.map((p) => (
                <tr key={p.userId} className={p.userId === selected ? 'selected' : ''}>
                  <td><button type="button" className="button ghost small" onClick={() => setSelected(p.userId)}>{p.name}</button><div className="muted small">{p.email}</div></td>
                  <td><span className={`status-pill ${p.status === 'came_back' ? 'answered' : p.status === 'no_response' ? 'open' : ''}`}>{STATUS[p.status]}</span></td>
                  <td>{when(p.lastSentAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="row">
            <button type="button" className="button ghost small" disabled={page === 0} onClick={() => setPage((n) => n - 1)}>Previous</button>
            <span className="muted small">Page {page + 1} of {pages}</span>
            <button type="button" className="button ghost small" disabled={page + 1 >= pages} onClick={() => setPage((n) => n + 1)}>Next</button>
          </div>
        </div>
        {person && (
          <aside className="card" style={{ flex: 1 }} aria-label={`Messages to ${person.name}`}>
            <h2 className="h3">{person.name}</h2>
            <ul className="notification-list">
              {person.messages.map((m) => (
                <li key={m.id} className="card">
                  <span className="status-pill">Applied by agent</span>
                  <h3 className="h3">{m.title}</h3>
                  <p className="muted small">Sent {when(m.createdAt)} · {m.opened ? `Opened ${when(m.readAt)}` : 'Not opened'}{m.cameBack ? ' · Came back' : ''}</p>
                  <p>{m.body}</p>
                </li>
              ))}
            </ul>
          </aside>
        )}
      </div>
    </div>
  );
}