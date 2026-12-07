// Staff oversight read for the re-engagement agent (GA_OVERSIGHT). Read-only over
// records that already exist: notifications the agent created (applied_by_agent:
// true) and the learners' lesson progress. Every status is derived on read.
import { badRequest } from '@learnloop/shared/http';
import { getStore } from '@learnloop/shared/store';
import { listUsers } from '@learnloop/notifications/repositories/users';
import { listLessonProgress } from '../repositories/progress.js';

export { approveDraft } from './nudgeInactiveLearners.js';

export const GA_OVERSIGHT = 'ga-oversight';
export const PERSON_STATUSES = Object.freeze(['Sent', 'Opened', 'Came back', 'No response yet']);
export const NO_RESPONSE_AFTER_HOURS = 48;
export const MAX_RANGE_DAYS = 92;
const DAY_MS = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** First lesson start or completion after `iso`: the learner coming back to the lessons. */
export function firstActivityAfter(records, iso) {
  return records.flatMap((r) => [r.started_at, r.completed_at]).filter((t) => t && t > iso).sort()[0] ?? null;
}

export function deriveMessage(n, records) {
  return {
    id: n.id, title: n.title, body: n.body, link: n.link, courseId: n.course_id ?? null,
    sentAt: n.created_at, openedAt: n.read_at ?? null, cameBackAt: firstActivityAfter(records, n.created_at), appliedByAgent: true,
  };
}

export function personStatus(messages, now = new Date()) {
  if (messages.some((m) => m.cameBackAt)) return 'Came back';
  if (messages.some((m) => m.openedAt)) return 'Opened';
  const last = messages.map((m) => m.sentAt).sort().at(-1);
  return now - new Date(last) >= NO_RESPONSE_AFTER_HOURS * 3_600_000 ? 'No response yet' : 'Sent';
}

const pct = (part, whole) => (whole ? Math.round((100 * part) / whole) : 0);

/** "Opened out of sent" and "Came back out of opened". */
export function rates(messages) {
  const sent = messages.length;
  const opened = messages.filter((m) => m.openedAt).length;
  const cameBack = messages.filter((m) => m.openedAt && m.cameBackAt).length;
  return { sent, opened, cameBack, openedPct: pct(opened, sent), cameBackPct: pct(cameBack, opened) };
}

export function parseRange({ from, to } = {}, now = new Date()) {
  const end = to ?? now.toISOString().slice(0, 10);
  const start = from ?? new Date(Date.parse(`${end}T00:00:00Z`) - 6 * DAY_MS).toISOString().slice(0, 10);
  if (!DATE_RE.test(start) || !DATE_RE.test(end) || start > end) throw badRequest('invalid_range');
  const days = (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / DAY_MS + 1;
  if (!Number.isFinite(days) || days > MAX_RANGE_DAYS) throw badRequest('invalid_range');
  return { from: start, to: end };
}

export function dailySeries(messages, from, to) {
  const out = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += DAY_MS) {
    const date = new Date(t).toISOString().slice(0, 10);
    const on = (iso) => Boolean(iso) && iso.slice(0, 10) === date;
    out.push({
      date,
      sent: messages.filter((m) => on(m.sentAt)).length,
      opened: messages.filter((m) => on(m.openedAt)).length,
      cameBack: messages.filter((m) => on(m.cameBackAt)).length,
    });
  }
  return out;
}

export async function getAgentOversight(now = new Date(), query = {}) {
  const { from, to } = parseRange(query, now);
  const [all, users] = await Promise.all([getStore().read('notifications'), listUsers()]);
  const byId = new Map(users.map((u) => [u.id, u]));
  const agentRecords = all.filter((n) => n.applied_by_agent === true);
  const groups = new Map();
  for (const n of agentRecords.filter((r) => !r.review_status)) {
    if (!groups.has(n.user_id)) groups.set(n.user_id, []);
    groups.get(n.user_id).push(n);
  }
  const people = await Promise.all([...groups].map(async ([userId, list]) => {
    const records = await listLessonProgress(userId);
    const messages = list.map((n) => deriveMessage(n, records)).sort((a, b) => a.sentAt.localeCompare(b.sentAt));
    const user = byId.get(userId);
    return {
      userId, name: user?.name ?? 'Unknown learner', email: user?.email ?? '',
      status: personStatus(messages, now), lastSentAt: messages.at(-1).sentAt, messages,
    };
  }));
  people.sort((a, b) => b.lastSentAt.localeCompare(a.lastSentAt));
  const messages = people.flatMap((p) => p.messages);
  const inRange = messages.filter((m) => m.sentAt.slice(0, 10) >= from && m.sentAt.slice(0, 10) <= to);
  const pending = agentRecords.filter((n) => n.review_status === 'pending_review').map((n) => ({
    id: n.id, userId: n.user_id, name: byId.get(n.user_id)?.name ?? 'Unknown learner',
    title: n.title, body: n.body, link: n.link, draftedAt: n.drafted_at ?? n.created_at, appliedByAgent: true,
  }));
  return { range: { from, to }, people, stats: rates(inRange), daily: dailySeries(messages, from, to), pending };
}