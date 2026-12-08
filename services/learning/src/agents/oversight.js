// Read-only data for the staff oversight screen of the re-engagement agent
// (web/src/pages/AgentOversight.jsx, GET /api/admin/agent-outreach). It reads only
// records that already exist: the notifications the agent created
// (applied_by_agent: true) and each learner's last lesson activity from listLearners.
// Every status is derived here on read; nothing is stored.
import { listLearners } from '@learnloop/admin/services/learners';
import { listNotifications } from '@learnloop/notifications/services/inbox';

export const GA_OVERSIGHT = 'ga-oversight';
export const NO_RESPONSE_AFTER_DAYS = 3;
export const OUTREACH_STATUSES = Object.freeze(['sent', 'opened', 'came_back', 'no_response']);

const DAY_MS = 86_400_000;

/**
 * The agent's messages to one learner, oldest first. A message "came back" when
 * the learner's latest lesson activity falls after it and before the next message.
 */
export function agentMessages(notifications, lastActivityAt) {
  const mine = notifications
    .filter((n) => n.applied_by_agent === true)
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  return mine.map((n, i) => {
    const next = mine[i + 1];
    const cameBack = Boolean(lastActivityAt) && lastActivityAt > n.created_at && (!next || lastActivityAt <= next.created_at);
    return {
      id: n.id,
      type: n.type,
      title: n.title,
      body: n.body,
      link: n.link,
      createdAt: n.created_at,
      readAt: n.read_at ?? null,
      opened: Boolean(n.read_at),
      cameBackAt: cameBack ? lastActivityAt : null,
      appliedByAgent: true,
    };
  });
}

export function personStatus(messages, now = new Date()) {
  const last = messages.at(-1);
  if (last.cameBackAt) return 'came_back';
  if (last.opened) return 'opened';
  return (now - new Date(last.createdAt)) / DAY_MS >= NO_RESPONSE_AFTER_DAYS ? 'no_response' : 'sent';
}

/** rows: [{ userId, name, email, organization, lastActivityAt, notifications }] */
export function deriveOutreach(rows, now = new Date()) {
  const people = rows
    .map((r) => ({ ...r, messages: agentMessages(r.notifications ?? [], r.lastActivityAt) }))
    .filter((p) => p.messages.length > 0)
    .map(({ notifications, ...p }) => ({ ...p, status: personStatus(p.messages, now), lastMessageAt: p.messages.at(-1).createdAt }))
    .sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt) || a.userId.localeCompare(b.userId));
  const all = people.flatMap((p) => p.messages);
  const byStatus = Object.fromEntries(OUTREACH_STATUSES.map((s) => [s, people.filter((p) => p.status === s).length]));
  return {
    people,
    totals: {
      people: people.length,
      sent: all.length,
      opened: all.filter((m) => m.opened).length,
      cameBack: all.filter((m) => m.cameBackAt).length,
      cameBackOfOpened: all.filter((m) => m.opened && m.cameBackAt).length,
      byStatus,
    },
  };
}

export async function listAgentOutreach(now = new Date(), deps = {}) {
  const d = { listLearners, listNotifications, ...deps };
  const learners = await d.listLearners(now);
  const rows = await Promise.all(learners.map(async (l) => ({
    userId: l.userId,
    name: l.name,
    email: l.email,
    organization: l.organization,
    lastActivityAt: l.lastActivityAt,
    notifications: await d.listNotifications(l.userId),
  })));
  return deriveOutreach(rows, now);
}