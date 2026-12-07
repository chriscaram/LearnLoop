// Daily re-engagement agent (finding find_6e5e87e2f75d). EventBridge invokes the
// learning function with { "job": "nudge_inactive_learners" }; handler.js routes
// that here. Everything is behind the feature flag "ga-find_6e5e87e2f75d".
//
// Deterministic code decides WHO may be nudged (idle days, enrolled courses with a
// next lesson, guardrails) and builds every link. The model only decides whether
// to nudge now, which of the learner's courses to feature and the tone, and writes
// the title and body. Human in the loop: review_before_send. Drafts wait for staff
// approval unless the "ga-find_6e5e87e2f75d-autosend" flag is on (sample-audit phase).
import { ChatBedrockConverse } from '@langchain/aws';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { isEnabled } from '@learnloop/shared/flags';
import { forbidden, notFound } from '@learnloop/shared/http';
import { buildLogRecord, getLogContext, logWarn, runWithLogContext, serialize, setLogSink } from '@learnloop/shared/logger';
import { getStore } from '@learnloop/shared/store';
import { createNotification, newNotificationId } from '@learnloop/notifications/services/inbox';
import { sendEmail } from '@learnloop/notifications/services/email';
import { insertNotification } from '@learnloop/notifications/repositories/notifications';
import { findUserById, listUsers } from '@learnloop/notifications/repositories/users';
import { validateMessage } from '@learnloop/admin/services/messages';
import { daysSinceLastActivity, getCourseRecord, getLastActivityAt, listProgressOverview } from '../services/progress.js';

export const NUDGE_JOB = 'nudge_inactive_learners';
export const FLAG_KEY = 'ga-find_6e5e87e2f75d';
export const AUTOSEND_FLAG_KEY = 'ga-find_6e5e87e2f75d-autosend';
export const DEFAULT_MODEL_ID = 'us.anthropic.claude-haiku-4-5-20251001-v1:0';

export const IDLE_DAYS_THRESHOLD = 7;
export const MIN_DAYS_BETWEEN_NUDGES = 7;
export const MAX_NUDGES_PER_IDLE_PERIOD = 3;
/** Daily cap: learners handled per run; the rest wait for the next run (most idle first). */
export const MAX_NUDGES_PER_RUN = 40;

// Output budget: one decision with a title and a 2-3 sentence body is about 150 tokens.
export const OUTPUT_TOKENS_PER_ITEM = 200;
export const MODEL_BATCH_SIZE = 10;
export const MAX_OUTPUT_TOKENS = Math.ceil(OUTPUT_TOKENS_PER_ITEM * MODEL_BATCH_SIZE * 1.5); // 3000
export const MODEL_CONCURRENCY = 2;

const DAY_MS = 86_400_000;
const STAFF_SIGNATURE = 'The LearnLoop team';
/** The agent may only send reminders: no offers, prices, billing or enrolment changes, no free-form links. */
const FORBIDDEN_CONTENT = /discount|coupon|promo|voucher|refund|% off|free (month|trial)|price|billing|unenrol|cancel|https?:\/\/|www\./i;

const SYSTEM_PROMPT = [
  'You help LearnLoop re-engage learners who have stopped taking lessons. You receive only activity data per learner.',
  'For each learner decide whether to send a reminder now (nudge true) or wait (nudge false, for example when earlier reminders in this idle period were ignored).',
  'If nudging, pick ONE course from that learner\'s list (copy its course_id exactly), a tone (encouraging, gentle or celebratory),',
  'a title of at most 80 characters and a body of 2-3 sentences (under 400 characters) that names the course, the progress made and the next lesson title.',
  'Do not greet by name. Never mention prices, discounts, billing, cancellations or enrolment changes, and never include links.',
  'Reply with JSON only, one entry per learner: {"decisions":[{"ref":"L1","nudge":true,"course_id":"...","tone":"...","title":"...","body":"..."}]}',
].join(' ');

/** Bedrock chat model through LangChain; default credential chain, optional assumed role. */
export async function createModel() {
  const region = process.env.AWS_REGION;
  const options = { model: process.env.BEDROCK_MODEL_ID || DEFAULT_MODEL_ID, region, maxTokens: MAX_OUTPUT_TOKENS, temperature: 0.3 };
  if (process.env.BEDROCK_ROLE_ARN) {
    const out = await new STSClient({ region }).send(new AssumeRoleCommand({
      RoleArn: process.env.BEDROCK_ROLE_ARN, RoleSessionName: 'learnloop-nudge-agent',
    }));
    options.credentials = {
      accessKeyId: out.Credentials.AccessKeyId,
      secretAccessKey: out.Credentials.SecretAccessKey,
      sessionToken: out.Credentials.SessionToken,
    };
  }
  return new ChatBedrockConverse(options);
}

/** Times (oldest first) of agent nudges that count towards the guardrails: sent or awaiting review. */
export function agentNudgeTimes(notifications, userId) {
  return notifications
    .filter((n) => n.user_id === userId && n.applied_by_agent === true && (!n.review_status || n.review_status === 'pending_review'))
    .map((n) => n.drafted_at ?? n.created_at)
    .sort();
}

/** Null when the learner may be nudged now, otherwise the guardrail that blocks it. */
export function guardrailBlock({ lastActivityAt, nudgeTimes, now }) {
  const thisIdlePeriod = nudgeTimes.filter((t) => !lastActivityAt || t > lastActivityAt);
  if (thisIdlePeriod.length >= MAX_NUDGES_PER_IDLE_PERIOD) return 'idle_period_cap';
  const last = nudgeTimes.at(-1);
  if (last && now - new Date(last) < MIN_DAYS_BETWEEN_NUDGES * DAY_MS) return 'too_soon';
  return null;
}

/** Most at risk first: the longest stall, then the course closest to finishing. */
export function orderByRisk(candidates) {
  const best = (c) => Math.max(...c.courses.map((k) => k.percent));
  return [...candidates].sort((a, b) => b.daysIdle - a.daysIdle || best(b) - best(a) || a.user.id.localeCompare(b.user.id));
}

async function listCandidates(now, notifications) {
  const learners = (await listUsers()).filter((u) => u.role === 'learner');
  const rows = await Promise.all(learners.map(async (user) => {
    const daysIdle = await daysSinceLastActivity(user.id, now);
    if (daysIdle === null || daysIdle < IDLE_DAYS_THRESHOLD) return null;
    const courses = (await listProgressOverview(user.id)).filter((c) => c.nextLesson);
    if (courses.length === 0) return null;
    const lastActivityAt = await getLastActivityAt(user.id);
    const nudgeTimes = agentNudgeTimes(notifications, user.id);
    if (guardrailBlock({ lastActivityAt, nudgeTimes, now })) return null;
    return { user, daysIdle, lastActivityAt, nudgeTimes, courses };
  }));
  return rows.filter(Boolean);
}

async function addQuizAttempts(candidates) {
  await Promise.all(candidates.flatMap((c) => c.courses.map(async (course) => {
    course.quizAttempts = (await getCourseRecord(c.user.id, course.courseId))?.quizResults.length ?? 0;
  })));
}

/** Activity only: no name, email, organisation, department or any personal attribute. */
function promptItem(c, ref, now) {
  const last = c.nudgeTimes.at(-1);
  return {
    ref,
    days_idle: c.daysIdle,
    nudges_this_idle_period: c.nudgeTimes.filter((t) => !c.lastActivityAt || t > c.lastActivityAt).length,
    days_since_last_nudge: last ? Math.floor((now - new Date(last)) / DAY_MS) : null,
    courses: c.courses.map((k) => ({
      course_id: k.courseId,
      course_title: k.courseTitle,
      percent_complete: k.percent,
      completed_lessons: k.completedLessons,
      total_lessons: k.totalLessons,
      last_lesson: k.lastLesson?.title ?? null,
      next_lesson: k.nextLesson.title,
      quiz_attempts: k.quizAttempts ?? 0,
    })),
  };
}

function replyText(response) {
  const { content } = response ?? {};
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('') : '';
}

export function parseDecisions(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1));
    return Array.isArray(parsed?.decisions) ? parsed.decisions : null;
  } catch {
    return null;
  }
}

async function callModel(model, items) {
  let response;
  try {
    response = await model.invoke([['system', SYSTEM_PROMPT], ['human', JSON.stringify({ learners: items })]]);
  } catch (error) {
    logWarn('nudge model call failed', { errorType: error?.name ?? 'Error' });
    return { failure: 'model_call_failed' };
  }
  if (response?.response_metadata?.stopReason === 'max_tokens') {
    logWarn('nudge model reply truncated', { errorType: 'ModelReplyTruncated' });
    return { failure: 'model_reply_truncated' };
  }
  const decisions = parseDecisions(replyText(response));
  if (!decisions) {
    logWarn('nudge model reply unparseable', { errorType: 'ModelReplyUnparseable' });
    return { failure: 'model_reply_unparseable' };
  }
  return { decisions };
}

/** Deterministic checks on one model decision; returns the message to send or null. */
function checkDecision(decision, candidate) {
  if (decision?.nudge !== true) return null;
  const course = candidate.courses.find((k) => k.courseId === decision.course_id);
  if (!course?.nextLesson) return null; // only the learner's own enrolled, unfinished courses
  let message;
  try {
    message = validateMessage({ title: decision.title, body: decision.body });
  } catch {
    return null;
  }
  if (FORBIDDEN_CONTENT.test(`${message.title} ${message.body}`)) return null;
  return { ...message, course, link: `/lessons/${course.nextLesson.id}` };
}

/** Sends through the existing inbox and email services and marks the record as the agent's. */
async function deliver(user, { title, body, link, courseId, lessonId, draftedAt = null, approvedBy = null }, now) {
  const notification = await createNotification(user.id, { type: 'staff_message', title, body, link }, now);
  await getStore().update('notifications', (all) => {
    const record = all.find((n) => n.id === notification.id);
    if (record) Object.assign(record, { applied_by_agent: true, course_id: courseId, lesson_id: lessonId, drafted_at: draftedAt, approved_by: approvedBy });
  });
  const email = await sendEmail({ to: user.email, template: 'staff_message', data: { name: user.name, title, body, staffName: STAFF_SIGNATURE } });
  return { notificationId: notification.id, email: email.ok ? 'sent' : 'failed' };
}

async function actOn(candidate, message, autosend, now) {
  const fields = { title: message.title, body: message.body, link: message.link, courseId: message.course.courseId, lessonId: message.course.nextLesson.id };
  if (autosend) {
    await deliver(candidate.user, fields, now);
    return true;
  }
  await insertNotification({
    id: newNotificationId(),
    user_id: candidate.user.id,
    type: 'staff_message',
    title: fields.title,
    body: fields.body,
    link: fields.link,
    created_at: now.toISOString(),
    read_at: null,
    applied_by_agent: true,
    review_status: 'pending_review',
    drafted_at: now.toISOString(),
    course_id: fields.courseId,
    lesson_id: fields.lessonId,
  });
  return true;
}

/** Exactly one structured summary line per run, through the shared log sink. */
function logSummary(summary) {
  const ctx = getLogContext() ?? {};
  const record = {
    ...buildLogRecord({
      timestamp: new Date().toISOString(),
      level: ['completed', 'flag_off', 'no_candidates', 'daily_cap'].includes(summary.reason) ? 'info' : 'warn',
      service: ctx.service ?? 'learning',
      version: ctx.version ?? 'dev',
      environment: ctx.environment ?? 'dev',
      traceId: ctx.traceId,
      requestId: ctx.requestId,
      message: 'agent job summary',
    }),
    job: NUDGE_JOB,
    acted: summary.acted,
    candidates: summary.candidates,
    reason: summary.reason,
    mode: summary.mode,
  };
  const sink = setLogSink(() => {});
  setLogSink(sink);
  sink(serialize(record));
}

/** The scheduled job. deps: { model, maxPerRun } for tests. */
export async function nudgeInactiveLearners(now = new Date(), deps = {}) {
  const summary = { acted: 0, candidates: 0, reason: 'completed', mode: 'review_before_send' };
  try {
    if (!(await isEnabled(FLAG_KEY))) {
      summary.reason = 'flag_off';
      return summary;
    }
    const notifications = await getStore().read('notifications');
    const candidates = orderByRisk(await listCandidates(now, notifications));
    summary.candidates = candidates.length;
    if (candidates.length === 0) {
      summary.reason = 'no_candidates';
      return summary;
    }
    const selected = candidates.slice(0, deps.maxPerRun ?? MAX_NUDGES_PER_RUN);
    await addQuizAttempts(selected);
    const autosend = await isEnabled(AUTOSEND_FLAG_KEY);
    if (autosend) summary.mode = 'send';
    let model = deps.model;
    if (!model) {
      try {
        model = await createModel();
      } catch (error) {
        logWarn('nudge model could not be created', { errorType: error?.name ?? 'Error' });
        summary.reason = 'model_call_failed';
        return summary;
      }
    }
    const batches = [];
    for (let i = 0; i < selected.length; i += MODEL_BATCH_SIZE) batches.push(selected.slice(i, i + MODEL_BATCH_SIZE));
    const failures = [];
    const parent = getLogContext() ?? {};
    for (let i = 0; i < batches.length; i += MODEL_CONCURRENCY) {
      const group = batches.slice(i, i + MODEL_CONCURRENCY);
      const results = await Promise.all(group.map((batch) => callModel(model, batch.map((c, j) => promptItem(c, `L${j + 1}`, now)))));
      for (const [k, result] of results.entries()) {
        if (result.failure) {
          failures.push(result.failure);
          continue;
        }
        const byRef = new Map(group[k].map((c, j) => [`L${j + 1}`, c]));
        for (const decision of result.decisions) {
          const candidate = byRef.get(decision?.ref);
          if (!candidate) continue;
          byRef.delete(decision.ref); // one message per learner per run
          const message = checkDecision(decision, candidate);
          if (!message) continue;
          const ctx = { ...parent, userId: candidate.user.id, sessionId: undefined, role: 'system' };
          if (await runWithLogContext(ctx, () => actOn(candidate, message, autosend, now))) summary.acted += 1;
        }
      }
    }
    if (failures.length) summary.reason = failures[0];
    else if (candidates.length > selected.length) summary.reason = 'daily_cap';
    return summary;
  } finally {
    logSummary(summary);
  }
}

/** Staff approve a drafted nudge; it is re-checked, then sent through the normal services. */
export async function approveDraft(staffUserId, draftId, now = new Date()) {
  if (!(await isEnabled(FLAG_KEY))) throw forbidden('agent_disabled');
  const claimed = await getStore().update('notifications', (all) => {
    const draft = all.find((n) => n.id === draftId && n.applied_by_agent === true && n.review_status === 'pending_review');
    if (!draft) return null;
    Object.assign(draft, { review_status: 'approved', reviewed_at: now.toISOString(), reviewed_by: staffUserId });
    return { ...draft };
  });
  if (!claimed) throw notFound('draft_not_found');
  const [user, lastActivityAt, overview] = await Promise.all([
    findUserById(claimed.user_id), getLastActivityAt(claimed.user_id), listProgressOverview(claimed.user_id),
  ]);
  const course = overview.find((c) => c.courseId === claimed.course_id);
  const cameBack = lastActivityAt && lastActivityAt > claimed.drafted_at;
  if (!user || cameBack || course?.nextLesson?.id !== claimed.lesson_id) {
    await getStore().update('notifications', (all) => {
      const draft = all.find((n) => n.id === draftId);
      if (draft) draft.review_status = 'withdrawn';
    });
    return { status: 'withdrawn' };
  }
  const ctx = { ...(getLogContext() ?? {}), userId: user.id, sessionId: undefined, role: 'system' };
  const out = await runWithLogContext(ctx, () => deliver(user, {
    title: claimed.title, body: claimed.body, link: claimed.link, courseId: claimed.course_id, lessonId: claimed.lesson_id,
    draftedAt: claimed.drafted_at, approvedBy: staffUserId,
  }, now));
  return { status: 'sent', ...out };
}