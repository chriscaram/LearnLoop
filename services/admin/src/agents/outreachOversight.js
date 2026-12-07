// Read-only oversight of what the re-engagement agent sent. Reads only existing
// records: notifications marked applied_by_agent: true (created_at, read_at) and
// the learner's last lesson activity. Every status is derived on read.
import { ok } from '@learnloop/shared/http';
import { listNotifications } from '@learnloop/notifications/services/inbox';
import { getLastActivityAt } from '../clients/learning.js';
import { listUsersByRole } from '../repositories/learners.js';

export const GA_OVERSIGHT = 'ga-oversight';
export const SENT_GRACE_DAYS = 3;
const DAY_MS = 86_400_000;

/** learners: [{ id, name, email }]; notificationsByUser / lastActivityByUser: Map by user id. */
export function deriveOutreach(learners, notificationsByUser, lastActivityByUser, now = new Date()) {
  const people = [];
  const daily = new Map();
  const bump = (iso, key) => {
    if (!iso) return;
    const date = iso.slice(0, 10);
    const row = daily.get(date) ?? { date, sent: 0, opened: 0, cameBack: 0 };
    row[key] += 1;
    daily.set(date, row);
  };
  const totals = { sent: 0, opened: 0, cameBack: 0 };
  for (const learner of learners) {
    const own = (notificationsByUser.get(learner.id) ?? []).filter((n) => n.applied_by_agent === true)
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
    if (own.length === 0) continue;
    const last = lastActivityByUser.get(learner.id) ?? null;
    const messages = own.map((n) => ({
      id: n.id, title: n.title, body: n.body, link: n.link, createdAt: n.created_at, readAt: n.read_at ?? null,
      opened: Boolean(n.read_at), cameBack: Boolean(last && last > n.created_at), appliedByAgent: true,
    }));
    for (const m of messages) {
      totals.sent += 1;
      bump(m.createdAt, 'sent');
      if (m.opened) {
        totals.opened += 1;
        bump(m.readAt, 'opened');
        if (m.cameBack) totals.cameBack += 1;
      }
    }
    const cameBack = messages.some((m) => m.cameBack);
    if (cameBack) bump(last, 'cameBack');
    const lastSentAt = messages.at(-1).createdAt;
    const status = cameBack ? 'came_back'
      : messages.some((m) => m.opened) ? 'opened'
        : now - new Date(lastSentAt) < SENT_GRACE_DAYS * DAY_MS ? 'sent' : 'no_response';
    people.push({ userId: learner.id, name: learner.name, email: learner.email, status, lastSentAt, lastActivityAt: last, messages });
  }
  people.sort((a, b) => b.lastSentAt.localeCompare(a.lastSentAt));
  return { people, totals, daily: [...daily.values()].sort((a, b) => a.date.localeCompare(b.date)) };
}

export async function getAgentOutreach(now = new Date()) {
  const learners = await listUsersByRole('learner');
  const [inboxes, activity] = await Promise.all([
    Promise.all(learners.map(async (u) => [u.id, await listNotifications(u.id)])),
    Promise.all(learners.map(async (u) => [u.id, await getLastActivityAt(u.id)])),
  ]);
  return deriveOutreach(learners, new Map(inboxes), new Map(activity), now);
}

async function agentOutreach({ now }) {
  return ok(await getAgentOutreach(now));
}

export const oversightRoutes = [
  { method: 'GET', path: '/api/admin/agent-outreach', auth: 'staff', handler: agentOutreach },
];