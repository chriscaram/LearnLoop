// Read-only staff oversight of the cart follow-up agent (finding find_d6822ba67d5c).
// Reads only records that already exist: the cart_reminder notifications the agent
// created (applied_by_agent: true) with created_at / read_at, the users they went to,
// and the enrolments that followed. Every status is derived on read; nothing is stored.
import { badRequest } from '@learnloop/shared/http';
import { getStore } from '@learnloop/shared/store';

export const GA_OVERSIGHT = 'ga-oversight';
export const REMINDER_TYPE = 'cart_reminder';
export const OVERSIGHT_STATUSES = Object.freeze(['sent', 'opened', 'came_back', 'no_response']);
const DAY_MS = 86_400_000;
/** An unopened reminder older than this is "No response yet" rather than "Sent". */
export const NO_RESPONSE_AFTER_MS = 3 * DAY_MS;
export const PAGE_SIZE = 20;
const MAX_RANGE_DAYS = 92;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Every reminder the agent created. */
export async function listAgentReminders() {
  return (await getStore().read('notifications')).filter((n) => n.type === REMINDER_TYPE && n.applied_by_agent === true);
}

/** One row per contacted person; messages oldest first. Pure. */
export function derivePeople(reminders, enrolments, users, now = new Date()) {
  const byUser = new Map();
  for (const r of reminders) {
    if (!byUser.has(r.user_id)) byUser.set(r.user_id, []);
    byUser.get(r.user_id).push(r);
  }
  const names = new Map(users.map((u) => [u.id, u.name]));
  return [...byUser].map(([userId, list]) => {
    const messages = [...list]
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
      .map((n) => ({ id: n.id, title: n.title, body: n.body, createdAt: n.created_at, openedAt: n.read_at ?? null, appliedByAgent: true }));
    const firstSentAt = messages[0].createdAt;
    const lastSentAt = messages[messages.length - 1].createdAt;
    const cameBackAt = enrolments
      .filter((e) => e.user_id === userId && e.enrolled_at > firstSentAt)
      .map((e) => e.enrolled_at)
      .sort()[0] ?? null;
    const opened = messages.some((m) => m.openedAt);
    let status = 'no_response';
    if (cameBackAt) status = 'came_back';
    else if (opened) status = 'opened';
    else if (now - new Date(lastSentAt) < NO_RESPONSE_AFTER_MS) status = 'sent';
    return { userId, name: names.get(userId) ?? userId, status, firstSentAt, lastSentAt, cameBackAt, opened, messages };
  }).sort((a, b) => b.lastSentAt.localeCompare(a.lastSentAt));
}

/** People-level funnel: opened out of sent, came back out of opened. */
export function deriveStats(people) {
  const opened = people.filter((p) => p.opened);
  return { sent: people.length, opened: opened.length, cameBack: opened.filter((p) => p.cameBackAt).length };
}

/** Daily counts of messages sent, messages opened and people who came back, from..to inclusive (YYYY-MM-DD). */
export function deriveDaily(people, from, to) {
  const days = [];
  for (let d = new Date(`${from}T00:00:00.000Z`); d <= new Date(`${to}T00:00:00.000Z`); d = new Date(d.getTime() + DAY_MS)) {
    days.push({ date: d.toISOString().slice(0, 10), sent: 0, opened: 0, cameBack: 0 });
  }
  const index = new Map(days.map((d) => [d.date, d]));
  for (const p of people) {
    for (const m of p.messages) {
      const s = index.get(m.createdAt.slice(0, 10));
      if (s) s.sent += 1;
      const o = m.openedAt && index.get(m.openedAt.slice(0, 10));
      if (o) o.opened += 1;
    }
    const c = p.cameBackAt && index.get(p.cameBackAt.slice(0, 10));
    if (c) c.cameBack += 1;
  }
  return days;
}

function rangeOf({ from, to }, now) {
  const toDay = DATE_RE.test(to ?? '') ? to : now.toISOString().slice(0, 10);
  const fromDay = DATE_RE.test(from ?? '') ? from : new Date(new Date(`${toDay}T00:00:00.000Z`).getTime() - 6 * DAY_MS).toISOString().slice(0, 10);
  const span = (new Date(`${toDay}T00:00:00Z`) - new Date(`${fromDay}T00:00:00Z`)) / DAY_MS;
  if (!(span >= 0) || span > MAX_RANGE_DAYS) throw badRequest('invalid_range');
  return { from: fromDay, to: toDay };
}

export async function getCartReminderOversight({ q, status, page, from, to, now = new Date() } = {}) {
  if (status && status !== 'all' && !OVERSIGHT_STATUSES.includes(status)) throw badRequest('invalid_status');
  const range = rangeOf({ from, to }, now);
  const store = getStore();
  const [reminders, enrolments, users] = await Promise.all([listAgentReminders(), store.read('enrolments'), store.read('users')]);
  const people = derivePeople(reminders, enrolments, users, now);
  const query = String(q ?? '').trim().toLowerCase();
  const filtered = people.filter((p) => (!status || status === 'all' || p.status === status) && (!query || p.name.toLowerCase().includes(query)));
  const pageNumber = Math.max(1, Number.parseInt(page, 10) || 1);
  return {
    people: filtered.slice((pageNumber - 1) * PAGE_SIZE, pageNumber * PAGE_SIZE),
    total: filtered.length,
    page: pageNumber,
    pageSize: PAGE_SIZE,
    stats: deriveStats(people),
    range,
    daily: deriveDaily(people, range.from, range.to),
  };
}