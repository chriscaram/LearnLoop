import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api.js';
import { ErrorNote, Loading, PageTitle } from '../components/ui.jsx';

// Staff oversight of the cart follow-up AI agent (flag ga-find_d6822ba67d5c). Read-only.
const LABELS = { sent: 'Sent', opened: 'Opened', came_back: 'Came back', no_response: 'No response yet' };
const CHIP = { sent: '#5624d0', opened: '#1e88e5', came_back: '#2e7d32', no_response: '#6a6f73' };
const RANGES = [['today', 'Today', 0], ['1w', '1W', 6], ['2w', '2W', 13], ['1m', '1M', 29]];
const DAY_MS = 86_400_000;
const isoDay = (d) => d.toISOString().slice(0, 10);
const when = (iso) => (iso ? `${new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' })} UTC` : '');

function rangeDates(range, custom) {
  if (range === 'custom') return custom;
  const days = RANGES.find(([key]) => key === range)?.[2] ?? 6;
  const now = new Date();
  return { from: isoDay(new Date(now.getTime() - days * DAY_MS)), to: isoDay(now) };
}

const Chip = ({ status }) => (
  <span className="badge" style={{ background: CHIP[status], color: '#fff', padding: '2px 8px', borderRadius: 12 }}>{LABELS[status]}</span>
);

function Ring({ label, part, whole }) {
  const pct = whole ? Math.round((part / whole) * 100) : 0;
  const r = 36;
  const c = 2 * Math.PI * r;
  return (
    <figure className="card" style={{ textAlign: 'center', margin: 0 }}>
      <svg width="96" height="96" viewBox="0 0 96 96" role="img" aria-label={`${label}: ${part} of ${whole}, ${pct}%`}>
        <circle cx="48" cy="48" r={r} fill="none" stroke="#e5e7eb" strokeWidth="10" />
        <circle cx="48" cy="48" r={r} fill="none" stroke="#5624d0" strokeWidth="10" strokeDasharray={`${(pct / 100) * c} ${c}`} transform="rotate(-90 48 48)" />
        <text x="48" y="53" textAnchor="middle" fontSize="16">{pct}%</text>
      </svg>
      <figcaption>{label}<br /><span className="muted small">{part} of {whole}</span></figcaption>
    </figure>
  );
}

const SERIES = [['sent', 'Sent', '#5624d0'], ['opened', 'Opened', '#1e88e5'], ['cameBack', 'Came back', '#2e7d32']];

function DailyChart({ daily }) {
  const max = Math.max(1, ...daily.flatMap((d) => [d.sent, d.opened, d.cameBack]));
  const h = 120;
  const w = Math.max(daily.length * 24, 120);
  return (
    <div className="card">
      <svg width="100%" viewBox={`0 0 ${w} ${h + 16}`} role="img" aria-label="Daily sent, opened and came back">
        {daily.map((d, i) => SERIES.map(([key, name, color], j) => {
          const bh = (d[key] / max) * h;
          return <rect key={d.date + key} x={i * 24 + j * 7 + 2} y={h - bh} width="6" height={bh} fill={color}><title>{`${d.date} ${name}: ${d[key]}`}</title></rect>;
        }))}
        {daily.length > 0 && <text x="2" y={h + 14} fontSize="10">{daily[0].date}</text>}
        {daily.length > 1 && <text x={w - 2} y={h + 14} fontSize="10" textAnchor="end">{daily[daily.length - 1].date}</text>}
      </svg>
      <p className="muted small">{SERIES.map(([, name, color]) => <span key={name} style={{ marginRight: 12 }}><span style={{ color }}>■</span> {name}</span>)}</p>
    </div>
  );
}

export function CartRemindersOversightPage() {
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('all');
  const [page, setPage] = useState(1);
  const [range, setRange] = useState('1w');
  const [custom, setCustom] = useState({ from: '', to: '' });
  const [data, setData] = useState(null);
  const [error, setError] = useState(false);
  const [selected, setSelected] = useState(null);

  useEffect(() => {
    const params = new URLSearchParams({ status, page: String(page) });
    if (q.trim()) params.set('q', q.trim());
    const { from, to } = rangeDates(range, custom);
    if (from) params.set('from', from);
    if (to) params.set('to', to);
    setError(false);
    api(`/api/admin/cart-reminders?${params}`).then(setData).catch(() => setError(true));
  }, [q, status, page, range, custom]);

  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  return (
    <div data-ga-oversight="cart-reminders">
      <PageTitle title="Cart reminders sent by the AI agent" subtitle="What the agent sent, whether it was opened, and who came back to enrol. Read-only." />
      <p><Link to="/admin">← Back to Admin</Link></p>
      {error && <ErrorNote>The agent's reminders could not be loaded.</ErrorNote>}
      {!data && !error && <Loading />}
      {data && (
        <>
          <section aria-label="Stats" style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginBottom: 16 }}>
            <Ring label="Opened out of sent" part={data.stats.opened} whole={data.stats.sent} />
            <Ring label="Came back out of opened" part={data.stats.cameBack} whole={data.stats.opened} />
          </section>
          <section aria-label="Daily activity" style={{ marginBottom: 16 }}>
            <div className="row" role="group" aria-label="Range">
              {RANGES.map(([key, label]) => (
                <button key={key} type="button" className={`button small ${range === key ? 'dark' : 'ghost'}`} onClick={() => setRange(key)}>{label}</button>
              ))}
              <button type="button" className={`button small ${range === 'custom' ? 'dark' : 'ghost'}`} onClick={() => setRange('custom')}>Custom</button>
              {range === 'custom' && (
                <>
                  <input type="date" aria-label="From" value={custom.from} onChange={(e) => setCustom((c) => ({ ...c, from: e.target.value }))} />
                  <input type="date" aria-label="To" value={custom.to} onChange={(e) => setCustom((c) => ({ ...c, to: e.target.value }))} />
                </>
              )}
            </div>
            <DailyChart daily={data.daily} />
          </section>
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 16 }}>
            <section aria-label="People contacted">
              <div className="row">
                <input type="search" aria-label="Search by name" placeholder="Search by name" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} />
                <select aria-label="Filter by status" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
                  <option value="all">All statuses</option>
                  {Object.entries(LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                </select>
              </div>
              {data.people.length === 0 && <p className="muted">Nobody matches.</p>}
              <ul className="notification-list">
                {data.people.map((p) => (
                  <li key={p.userId} className="card">
                    <button type="button" className="button ghost" aria-pressed={selected?.userId === p.userId} onClick={() => setSelected(p)}>{p.name}</button>
                    {' '}<Chip status={p.status} />
                    <div className="muted small">Last reminder {when(p.lastSentAt)} · {p.messages.length} sent</div>
                  </li>
                ))}
              </ul>
              <div className="row">
                <button type="button" className="button small ghost" disabled={page <= 1} onClick={() => setPage((n) => n - 1)}>Previous</button>
                <span className="muted small">Page {data.page} of {pages} ({data.total} people)</span>
                <button type="button" className="button small ghost" disabled={page >= pages} onClick={() => setPage((n) => n + 1)}>Next</button>
              </div>
            </section>
            <section aria-label="Messages to the selected person">
              {!selected && <p className="muted">Select a person to see every reminder the agent sent them.</p>}
              {selected && (
                <>
                  <h2 className="h3">{selected.name} <Chip status={selected.status} /></h2>
                  {selected.cameBackAt && <p className="small">Enrolled {when(selected.cameBackAt)}</p>}
                  <ol className="notification-list">
                    {selected.messages.map((m) => (
                      <li key={m.id} className="card">
                        <div className="notification-head">
                          <strong>{m.title}</strong>
                          <span className="badge small">Applied by agent</span>
                        </div>
                        <p>{m.body}</p>
                        <p className="muted small">Sent {when(m.createdAt)} · {m.openedAt ? `Opened ${when(m.openedAt)}` : 'Not opened'}</p>
                      </li>
                    ))}
                  </ol>
                </>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  );
}