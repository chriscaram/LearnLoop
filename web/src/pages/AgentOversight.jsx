import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, errorMessage } from '../lib/api.js';
import { ErrorNote, Loading, PageTitle } from '../components/ui.jsx';

const STATUSES = ['Sent', 'Opened', 'Came back', 'No response yet'];
const RANGES = [['today', 'Today', 0], ['1w', '1W', 6], ['2w', '2W', 13], ['1m', '1M', 29], ['custom', 'Custom', null]];
const PAGE_SIZE = 10;
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const daysAgo = (n) => isoDay(Date.now() - n * 86_400_000);
const when = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const AgentMark = () => <span className="status-pill">Applied by agent</span>;

function Ring({ label, part, whole, pct }) {
  const r = 36;
  const c = 2 * Math.PI * r;
  return (
    <figure className="card" style={{ textAlign: 'center', margin: 0 }}>
      <svg width="96" height="96" viewBox="0 0 96 96" role="img" aria-label={`${label}: ${part} of ${whole}, ${pct}%`}>
        <circle cx="48" cy="48" r={r} fill="none" stroke="#e5e7eb" strokeWidth="10" />
        <circle cx="48" cy="48" r={r} fill="none" stroke="#5624d0" strokeWidth="10" strokeDasharray={`${(c * pct) / 100} ${c}`} transform="rotate(-90 48 48)" />
        <text x="48" y="53" textAnchor="middle" fontSize="16">{pct}%</text>
      </svg>
      <figcaption>{label}<br /><span className="muted small">{part} of {whole}</span></figcaption>
    </figure>
  );
}

const SERIES = [['sent', '#5624d0', 'Sent'], ['opened', '#0e7490', 'Opened'], ['cameBack', '#15803d', 'Came back']];

function DailyChart({ daily }) {
  const max = Math.max(1, ...daily.flatMap((d) => [d.sent, d.opened, d.cameBack]));
  const h = 120;
  const w = Math.max(daily.length * 24, 240);
  return (
    <figure style={{ margin: 0 }}>
      <svg width="100%" viewBox={`0 0 ${w} ${h + 16}`} role="img" aria-label="Daily sent, opened and came back">
        {daily.map((d, i) => SERIES.map(([key, color], j) => {
          const bh = (d[key] / max) * h;
          return <rect key={`${d.date}-${key}`} x={i * 24 + j * 7 + 2} y={h - bh} width="6" height={bh} fill={color}><title>{`${d.date} ${key}: ${d[key]}`}</title></rect>;
        }))}
        {daily.length > 0 && <text x="2" y={h + 13} fontSize="10">{daily[0].date}</text>}
        {daily.length > 1 && <text x={w - 2} y={h + 13} fontSize="10" textAnchor="end">{daily.at(-1).date}</text>}
      </svg>
      <figcaption className="muted small">
        {SERIES.map(([, color, label]) => <span key={label} style={{ marginRight: 12 }}><span style={{ color }}>■</span> {label}</span>)}
      </figcaption>
    </figure>
  );
}

export function AgentOversightPage() {
  const [range, setRange] = useState('1w');
  const [custom, setCustom] = useState({ from: daysAgo(6), to: daysAgo(0) });
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState(null);
  const [busy, setBusy] = useState(null);

  const days = RANGES.find(([key]) => key === range)[2];
  const from = days === null ? custom.from : daysAgo(days);
  const to = days === null ? custom.to : daysAgo(0);

  const load = useCallback(() => {
    api(`/api/admin/agent-nudges?from=${from}&to=${to}`).then((d) => { setData(d); setError(null); }).catch((e) => setError(errorMessage(e)));
  }, [from, to]);
  useEffect(load, [load]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (data?.people ?? []).filter((p) => (!status || p.status === status) && (!q || p.name.toLowerCase().includes(q) || p.email.toLowerCase().includes(q)));
  }, [data, query, status]);
  const pages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
  const person = data?.people.find((p) => p.userId === selected) ?? null;

  async function approve(id) {
    setBusy(id);
    try {
      await api(`/api/admin/agent-nudges/${id}/approve`, { method: 'POST' });
      load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div data-ga-oversight="">
      <PageTitle title="Re-engagement agent" subtitle="Reminders the AI agent sent to idle learners, and whether they came back to their lessons." />
      <p><Link to="/admin">‹ Back to admin</Link></p>
      {error && <ErrorNote>{error}</ErrorNote>}
      {!data && !error && <Loading />}
      {data && (
        <>
          <div className="tabs" role="tablist" aria-label="Date range">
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
          <div className="row" style={{ gap: 16, alignItems: 'stretch' }}>
            <Ring label="Opened out of sent" part={data.stats.opened} whole={data.stats.sent} pct={data.stats.openedPct} />
            <Ring label="Came back out of opened" part={data.stats.cameBack} whole={data.stats.opened} pct={data.stats.cameBackPct} />
            <div className="card" style={{ flex: 1 }}><DailyChart daily={data.daily} /></div>
          </div>

          {data.pending.length > 0 && (
            <section>
              <h2>Waiting for review ({data.pending.length})</h2>
              <ul className="support-queue">
                {data.pending.map((d) => (
                  <li key={d.id} className="card">
                    <div className="notification-head"><h3 className="h3">{d.name}: {d.title}</h3><AgentMark /></div>
                    <p className="muted small">Drafted {when(d.draftedAt)} · links to {d.link}</p>
                    <p className="support-body">{d.body}</p>
                    <div className="row end"><button type="button" className="button" disabled={busy === d.id} onClick={() => approve(d.id)}>{busy === d.id ? 'Sending…' : 'Approve and send'}</button></div>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <div className="row space">
            <label className="search"><span className="sr-only">Search people</span>
              <input type="search" placeholder="Search by name or email" value={query} onChange={(e) => { setQuery(e.target.value); setPage(0); }} />
            </label>
            <label><span className="sr-only">Status</span>
              <select value={status} onChange={(e) => { setStatus(e.target.value); setPage(0); }}>
                <option value="">All statuses</option>
                {STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </label>
          </div>
          <div className="row" style={{ alignItems: 'flex-start', gap: 16 }}>
            <div className="table-wrap" style={{ flex: 1 }}>
              <table>
                <thead><tr><th scope="col">Learner</th><th scope="col">Status</th><th scope="col">Last sent</th></tr></thead>
                <tbody>
                  {shown.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((p) => (
                    <tr key={p.userId} aria-selected={selected === p.userId} onClick={() => setSelected(p.userId)} style={{ cursor: 'pointer' }}>
                      <td><button type="button" className="button ghost small" onClick={() => setSelected(p.userId)}>{p.name}</button><div className="muted small">{p.email}</div></td>
                      <td><span className={`status-pill ${p.status === 'Came back' ? 'answered' : p.status === 'No response yet' ? 'open' : ''}`}>{p.status}</span></td>
                      <td>{when(p.lastSentAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {shown.length === 0 && <p className="muted">No one matches.</p>}
              <div className="row space">
                <button type="button" className="button ghost small" disabled={page === 0} onClick={() => setPage((n) => n - 1)}>Previous</button>
                <span className="muted small">Page {page + 1} of {pages}</span>
                <button type="button" className="button ghost small" disabled={page + 1 >= pages} onClick={() => setPage((n) => n + 1)}>Next</button>
              </div>
            </div>
            {person && (
              <aside className="card" style={{ flex: 1 }} aria-label={`Messages to ${person.name}`}>
                <h2 className="h3">{person.name}</h2>
                <ol>
                  {person.messages.map((m) => (
                    <li key={m.id}>
                      <div className="notification-head"><strong>{m.title}</strong><AgentMark /></div>
                      <p className="muted small">Sent {when(m.sentAt)} · {m.openedAt ? `Opened ${when(m.openedAt)}` : 'Not opened'}{m.cameBackAt ? ` · Came back ${when(m.cameBackAt)}` : ''}</p>
                      <p>{m.body}</p>
                    </li>
                  ))}
                </ol>
              </aside>
            )}
          </div>
        </>
      )}
    </div>
  );
}