// Daily re-engagement agent (finding find_0655fbe389fb). The admin function is
// invoked with { "job": "re_engage_learners" }; handler.js routes that here.
// Every fact and rule comes from existing code; the model only decides whether to
// nudge, which in-progress course to point to, and writes the title and body.
// Off unless the feature flag "ga-find_0655fbe389fb" is enabled.
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { ChatBedrockConverse } from '@langchain/aws';
import { isEnabled } from '@learnloop/shared/flags';
import { buildLogRecord, getLogContext, logWarn, newTraceId, runWithLogContext, serialize, setLogSink } from '@learnloop/shared/logger';
import { listProgressOverview } from '@learnloop/learning/services/progress';
import { findLessonById } from '@learnloop/learning/repositories/lessons';
import { createNotification, listNotifications } from '@learnloop/notifications/services/inbox';
import { sendEmail } from '@learnloop/notifications/services/email';
import { listLearners } from '../services/learners.js';
import { validateMessage } from '../services/messages.js';

export const RE_ENGAGE_JOB = 're_engage_learners';
export const FLAG_KEY = 'ga-find_0655fbe389fb';
export const AGENT_NOTIFICATION_TYPE = 're_engagement';

// Guardrails (deterministic, checked before the agent acts)
export const INACTIVE_DAYS = 7;
export const NUDGE_SPACING_DAYS = 14;
export const MAX_NUDGES_BEFORE_RETURN = 3;
export const DAILY_SEND_CAP = 25;
export const MAX_CANDIDATES_PER_RUN = 30;

// Model budget: one decision + title + two-to-three sentence body per learner
export const OUTPUT_TOKENS_PER_ITEM = 200;
export const MODEL_BATCH_SIZE = 10;
export const MAX_OUTPUT_TOKENS = Math.ceil(OUTPUT_TOKENS_PER_ITEM * MODEL_BATCH_SIZE * 1.5); // 3000
export const MODEL_CONCURRENCY = 2;

const DEFAULT_MODEL_ID = 'us.anthropic.claude-haiku-4-5-20251001-v1:0';
const DAY_MS = 86_400_000;
export const SUMMARY_MESSAGE = 're_engage_learners run';
const QUIET_REASONS = new Set(['completed', 'flag_off', 'no_candidates', 'daily_cap']);
// The model may not invent offers, discounts or prices.
const OFFER_RE = /[$€£]|\b(discount|coupon|promo|promotion|offer|price|pricing|free trial|refund|voucher)\b/i;

const SYSTEM_PROMPT = `You help an online learning platform invite lapsed learners back to a course they already started.
You receive JSON {"learners":[...]}. Each learner has: ref, daysInactive, nudgesSinceLastActivity, nudgesOpened,
daysSinceLastNudge (null if never nudged) and courses (courseRef, courseTitle, percent, completedLessons, totalLessons,
nextLessonTitle, nextLessonMinutes).
For each learner decide whether a short in-app note today is likely to help (skip learners whose earlier notes were
ignored if another one would feel pushy), and pick ONE courseRef to point to.
When nudging, write a friendly title (max 80 characters) and body (max 300 characters) naming the course title, the
next lesson title and its length in minutes. Use ONLY the facts given. Never mention prices, offers, discounts, other
courses or anything not in the input. Do not greet by name.
Reply with JSON only: {"decisions":[{"ref":"c1","nudge":true,"courseRef":"k1","title":"...","body":"..."}]}
Use {"ref":"c2","nudge":false} to wait.`;

const DEFAULT_DEPS = { isEnabled, listLearners, listProgressOverview, listNotifications, findLessonById, createNotification, sendEmail };

export const isAgentNudge = (n) => n?.applied_by_agent === true && n.type === AGENT_NOTIFICATION_TYPE;

/** Earlier nudges (newest-first inbox) and whether another one is allowed now. */
export function nudgeHistory(inbox, lastActivityAt, now = new Date()) {
  const nudges = inbox.filter(isAgentNudge).sort((a, b) => b.created_at.localeCompare(a.created_at));
  const sinceReturn = nudges.filter((n) => !lastActivityAt || n.created_at > lastActivityAt);
  const last = nudges[0];
  const daysSinceLastNudge = last ? Math.floor((now - new Date(last.created_at)) / DAY_MS) : null;
  const spacingOk = daysSinceLastNudge === null || daysSinceLastNudge >= NUDGE_SPACING_DAYS;
  return {
    allowed: spacingOk && sinceReturn.length < MAX_NUDGES_BEFORE_RETURN,
    count: sinceReturn.length,
    opened: sinceReturn.filter((n) => n.read_at).length,
    daysSinceLastNudge,
  };
}

/** Most at risk first: longest stall, then closest to finishing. */
export function orderByRisk(candidates) {
  return [...candidates].sort((a, b) => b.daysInactive - a.daysInactive || b.maxPercent - a.maxPercent);
}

function logRunSummary({ reason, acted, candidates }) {
  const ctx = getLogContext() ?? {};
  const record = {
    ...buildLogRecord({
      timestamp: new Date().toISOString(),
      level: QUIET_REASONS.has(reason) ? 'info' : 'warn',
      service: ctx.service ?? 'admin',
      version: ctx.version ?? 'dev',
      environment: ctx.environment ?? 'dev',
      traceId: ctx.traceId ?? newTraceId(),
      requestId: ctx.requestId ?? '-',
      message: SUMMARY_MESSAGE,
    }),
    'agent.job': RE_ENGAGE_JOB,
    'agent.reason': reason,
    'agent.acted': acted,
    'agent.candidates': candidates,
  };
  // write through the repository's current log sink
  const sink = setLogSink(() => {});
  setLogSink(sink);
  sink(serialize(record));
}

async function buildModel() {
  const region = process.env.AWS_REGION;
  let credentials;
  if (process.env.BEDROCK_ROLE_ARN) {
    const out = await new STSClient({ region }).send(new AssumeRoleCommand({
      RoleArn: process.env.BEDROCK_ROLE_ARN, RoleSessionName: 're-engage-learners',
    }));
    credentials = {
      accessKeyId: out.Credentials.AccessKeyId,
      secretAccessKey: out.Credentials.SecretAccessKey,
      sessionToken: out.Credentials.SessionToken,
    };
  }
  return new ChatBedrockConverse({
    model: process.env.BEDROCK_MODEL_ID || DEFAULT_MODEL_ID,
    region,
    maxTokens: MAX_OUTPUT_TOKENS,
    temperature: 0.3,
    ...(credentials ? { credentials } : {}),
  });
}

async function findCandidates(rows, inboxes, now, d) {
  const lapsed = rows
    .filter((r) => Number.isInteger(r.daysSinceLastActivity) && r.daysSinceLastActivity >= INACTIVE_DAYS)
    .map((r) => ({ row: r, history: nudgeHistory(inboxes.get(r.userId) ?? [], r.lastActivityAt, now) }))
    .filter((x) => x.history.allowed);
  const out = await Promise.all(lapsed.map(async ({ row, history }) => {
    const open = (await d.listProgressOverview(row.userId)).filter((p) => p.nextLesson);
    if (open.length === 0) return null;
    const courses = await Promise.all(open.map(async (p) => ({
      ...p, nextLessonMinutes: (await d.findLessonById(p.nextLesson.id))?.duration_min ?? null,
    })));
    return {
      userId: row.userId, name: row.name, email: row.email, daysInactive: row.daysSinceLastActivity,
      maxPercent: Math.max(...courses.map((c) => c.percent)), history, courses,
    };
  }));
  return out.filter(Boolean);
}

function replyText(res) {
  const c = res?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('');
  return '';
}

function parseDecisions(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < start) return null;
  try {
    const value = JSON.parse(text.slice(start, end + 1));
    return Array.isArray(value?.decisions) ? value.decisions : null;
  } catch {
    return null;
  }
}

async function decideBatch(llm, batch) {
  const refs = new Map(batch.map((c, i) => [`c${i + 1}`, c]));
  const learners = batch.map((c, i) => ({
    ref: `c${i + 1}`,
    daysInactive: c.daysInactive,
    nudgesSinceLastActivity: c.history.count,
    nudgesOpened: c.history.opened,
    daysSinceLastNudge: c.history.daysSinceLastNudge,
    courses: c.courses.map((k, j) => ({
      courseRef: `k${j + 1}`, courseTitle: k.courseTitle, percent: k.percent, completedLessons: k.completedLessons,
      totalLessons: k.totalLessons, nextLessonTitle: k.nextLesson.title, nextLessonMinutes: k.nextLessonMinutes,
    })),
  }));
  let res;
  try {
    res = await llm.invoke([['system', SYSTEM_PROMPT], ['human', JSON.stringify({ learners })]]);
  } catch (error) {
    logWarn('re-engage model call failed', { errorType: error?.name ?? 'Error' });
    return { ok: false, reason: 'model_call_failed' };
  }
  if (res?.response_metadata?.stopReason === 'max_tokens') {
    logWarn('re-engage model reply truncated', { errorType: 'MaxTokens' });
    return { ok: false, reason: 'model_reply_truncated' };
  }
  const raw = parseDecisions(replyText(res));
  if (!raw) {
    logWarn('re-engage model reply unparseable', { errorType: 'Unparseable' });
    return { ok: false, reason: 'model_reply_unparseable' };
  }
  const decisions = [];
  const seen = new Set();
  for (const item of raw) {
    const candidate = refs.get(item?.ref);
    if (!candidate || seen.has(item.ref) || item.nudge !== true) continue;
    const match = /^k(\d+)$/.exec(String(item.courseRef ?? ''));
    const course = match ? candidate.courses[Number(match[1]) - 1] : undefined;
    if (!course) continue;
    let message;
    try { message = validateMessage({ title: item.title, body: item.body }); } catch { continue; }
    if (OFFER_RE.test(`${message.title} ${message.body}`)) continue;
    seen.add(item.ref);
    decisions.push({ candidate, course, ...message });
  }
  return { ok: true, decisions };
}

async function decideAll(llm, selected) {
  const batches = [];
  for (let i = 0; i < selected.length; i += MODEL_BATCH_SIZE) batches.push(selected.slice(i, i + MODEL_BATCH_SIZE));
  const results = [];
  for (let i = 0; i < batches.length; i += MODEL_CONCURRENCY) {
    results.push(...await Promise.all(batches.slice(i, i + MODEL_CONCURRENCY).map((b) => decideBatch(llm, b))));
  }
  return results;
}

async function act({ candidate, course, title, body }, now, d) {
  const notification = await d.createNotification(candidate.userId, {
    type: AGENT_NOTIFICATION_TYPE, title, body, link: `/lessons/${course.nextLesson.id}`, appliedByAgent: true,
  }, now);
  await d.sendEmail({ to: candidate.email, template: 'staff_message', data: { name: candidate.name, title, body, staffName: 'The LearnLoop team' } });
  return Boolean(notification);
}

/** One daily run; returns { reason, acted, candidates } and logs it as one summary line. */
export async function reEngageLearners(now = new Date(), { model, deps = {} } = {}) {
  const d = { ...DEFAULT_DEPS, ...deps };
  const finish = (reason, acted = 0, candidates = 0) => {
    logRunSummary({ reason, acted, candidates });
    return { reason, acted, candidates };
  };
  if (!(await d.isEnabled(FLAG_KEY))) return finish('flag_off');

  const rows = (await d.listLearners(now)).filter((r) => r.subscriptionStatus === 'active');
  const inboxes = new Map(await Promise.all(rows.map(async (r) => [r.userId, await d.listNotifications(r.userId)])));
  const today = now.toISOString().slice(0, 10);
  const sentToday = [...inboxes.values()].flat().filter((n) => isAgentNudge(n) && n.created_at.slice(0, 10) === today).length;
  const candidates = await findCandidates(rows, inboxes, now, d);
  if (candidates.length === 0) return finish('no_candidates');
  const remaining = DAILY_SEND_CAP - sentToday;
  if (remaining <= 0) return finish('daily_cap', 0, candidates.length);

  const selected = orderByRisk(candidates).slice(0, Math.min(remaining, MAX_CANDIDATES_PER_RUN));
  let llm;
  try {
    llm = model ?? await buildModel();
  } catch (error) {
    logWarn('re-engage model setup failed', { errorType: error?.name ?? 'Error' });
    return finish('model_call_failed', 0, candidates.length);
  }
  const results = await decideAll(llm, selected);
  const decisions = results.flatMap((r) => (r.ok ? r.decisions : []));
  const parent = getLogContext() ?? {};
  let acted = 0;
  for (const decision of decisions) {
    if (acted >= remaining) break;
    const ctx = { ...parent, userId: decision.candidate.userId, sessionId: undefined, role: 'system' };
    if (await runWithLogContext(ctx, () => act(decision, now, d))) acted += 1;
  }
  const failure = results.find((r) => !r.ok);
  return finish(failure ? failure.reason : 'completed', acted, candidates.length);
}