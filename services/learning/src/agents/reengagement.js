// Daily re-engagement agent (finding find_eb8070d8be07). The learning function is
// invoked with { "job": "learning_nudges" }; handler.js routes that here, the same
// way billing routes renew_subscriptions. Everything is behind the feature flag
// "ga-find_eb8070d8be07": while it is off the job only writes its summary line.
//
// Code decides who is eligible, enforces every guardrail and computes every figure
// (listLearners -> daysSinceLastActivity; listProgressOverview -> getCourseProgress,
// nextLessonFor, completionPercent). The model only decides nudge/wait, picks one of
// the allowed courses and writes the title and body. It never sees a name, email,
// organization or department. The agent only creates notifications and emails.
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { ChatBedrockConverse } from '@langchain/aws';
import { listLearners } from '@learnloop/admin/services/learners';
import { validateMessage } from '@learnloop/admin/services/messages';
import { createNotification, listNotifications } from '@learnloop/notifications/services/inbox';
import { sendEmail } from '@learnloop/notifications/services/email';
import { isEnabled } from '@learnloop/shared/flags';
import { buildLogRecord, getLogContext, logWarn, runWithLogContext, serialize, setLogSink } from '@learnloop/shared/logger';
import { listProgressOverview } from '../services/progress.js';

export const NUDGE_JOB = 'learning_nudges';
export const FLAG_KEY = 'ga-find_eb8070d8be07';
export const NUDGE_TYPE = 'learning_nudge';
export const DEFAULT_MODEL_ID = 'us.anthropic.claude-haiku-4-5-20251001-v1:0';

// Guardrails and caps (checked in code before the model is called).
export const INACTIVE_AFTER_DAYS = 7;
export const MIN_DAYS_BETWEEN_NUDGES = 7;
export const MAX_NUDGES_PER_30_DAYS = 3;
export const DAILY_CAP = 30;
export const MAX_PER_RUN = 30;

// Model output budget: one decision with a short title and a two-sentence body.
export const OUTPUT_TOKENS_PER_ITEM = 200;
export const MODEL_BATCH_SIZE = 10;
export const MAX_OUTPUT_TOKENS = Math.ceil(OUTPUT_TOKENS_PER_ITEM * MODEL_BATCH_SIZE * 1.5);
export const MODEL_CONCURRENCY = 3;

const DAY_MS = 86_400_000;

export const SYSTEM_PROMPT = [
  'You help learners on LearnLoop get back to courses they have paused.',
  'For each learner you get only activity and progress figures: days since their last lesson activity and, for each unfinished enrolled course,',
  'its id and title, completion percent, lessons completed, total lessons, days since activity on that course and the next lesson (id and title).',
  'For each learner decide "nudge" or "wait". If nudging, choose exactly one of their courses (usually the one closest to completion,',
  'unless another one was active much more recently) and use that course\'s nextLesson.id as lessonId.',
  'Write a title of at most 80 characters and a body of at most two short sentences that names the course title and the next lesson title exactly as given.',
  'Do not invent facts, numbers, deadlines, offers or rewards. No links, no greetings with names.',
  'Reply with JSON only, one entry per learner:',
  '{"decisions":[{"ref":"L1","action":"nudge","courseId":"...","lessonId":"...","title":"...","body":"..."},{"ref":"L2","action":"wait"}]}',
].join(' ');

export const isAgentNudge = (n) => n?.applied_by_agent === true && n.type === NUDGE_TYPE;

/** Guardrail: at most one nudge every 7 days and at most 3 in 30 days. */
export function nudgeAllowed(history, now = new Date()) {
  const ages = (history ?? []).filter(isAgentNudge).map((n) => (now - new Date(n.created_at)) / DAY_MS);
  if (ages.some((age) => age < MIN_DAYS_BETWEEN_NUDGES)) return false;
  return ages.filter((age) => age < 30).length < MAX_NUDGES_PER_30_DAYS;
}

/** Active subscription, enrolled somewhere, and no lesson activity for INACTIVE_AFTER_DAYS. */
export function isStalled(row) {
  return row.subscriptionStatus === 'active' && row.enrolledCourses.length > 0
    && row.daysSinceLastActivity !== null && row.daysSinceLastActivity >= INACTIVE_AFTER_DAYS;
}

/** Risk order: the longest stall first. */
export const byLongestStall = (a, b) => b.daysSinceLastActivity - a.daysSinceLastActivity || a.userId.localeCompare(b.userId);

export function chunk(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const k = next;
      next += 1;
      out[k] = await fn(items[k]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Only activity and progress fields go to the model. */
export function modelInput({ ref, row, courses }, now = new Date()) {
  return {
    ref,
    daysSinceLastActivity: row.daysSinceLastActivity,
    courses: courses.map((c) => ({
      courseId: c.courseId,
      courseTitle: c.courseTitle,
      percent: c.percent,
      completedLessons: c.completedLessons,
      totalLessons: c.totalLessons,
      daysSinceCourseActivity: c.lastActivityAt ? Math.floor((now - new Date(c.lastActivityAt)) / DAY_MS) : null,
      nextLesson: { id: c.nextLesson.id, title: c.nextLesson.title },
    })),
  };
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('');
  return '';
}

/** The decisions array, or null when the reply is not the JSON we asked for. */
export function parseDecisions(text) {
  const raw = String(text ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed?.decisions) ? parsed.decisions : null;
  } catch {
    return null;
  }
}

export function fallbackMessage(course) {
  return {
    title: `Your next lesson in ${course.courseTitle}`.slice(0, 120),
    body: `"${course.nextLesson.title}" is your next lesson in ${course.courseTitle}. You have completed ${course.completedLessons} of ${course.totalLessons} lessons, so pick up where you left off.`,
  };
}

/**
 * Checks one model decision against the allowed list. Returns null for "wait",
 * { rejected: true } for a course/lesson that code did not offer, else the message.
 */
export function resolveDecision(item, decision, validate = validateMessage) {
  if (!decision || decision.action !== 'nudge') return null;
  const course = item.courses.find((c) => c.courseId === decision.courseId && c.nextLesson.id === decision.lessonId);
  if (!course) return { rejected: true };
  let message;
  let fallback = false;
  try {
    message = validate({ title: decision.title, body: decision.body });
    const text = `${message.title} ${message.body}`;
    if (!message.body.includes(course.nextLesson.title) || /https?:\/\/|www\./i.test(text)) throw new Error('content_check');
  } catch {
    message = validate(fallbackMessage(course));
    fallback = true;
  }
  return { course, message, fallback, link: `/lessons/${course.nextLesson.id}` };
}

async function decideBatch(model, batch, now) {
  let response;
  try {
    response = await model.invoke([
      ['system', SYSTEM_PROMPT],
      ['human', JSON.stringify({ learners: batch.map((item) => modelInput(item, now)) })],
    ]);
  } catch (error) {
    logWarn('nudge model call failed', { errorType: error?.name ?? 'Error' });
    return { ok: false, reason: 'model_call_failed' };
  }
  if (response?.response_metadata?.stopReason === 'max_tokens') {
    logWarn('nudge model reply truncated', { errorType: 'MaxTokens' });
    return { ok: false, reason: 'model_reply_truncated' };
  }
  const decisions = parseDecisions(textOf(response?.content));
  if (!decisions) {
    logWarn('nudge model reply unparseable', { errorType: 'Unparseable' });
    return { ok: false, reason: 'model_reply_unparseable' };
  }
  return { ok: true, decisions };
}

/** Bedrock through LangChain; default credential chain, optional BEDROCK_ROLE_ARN. */
export async function createBedrockModel() {
  const region = process.env.AWS_REGION;
  let credentials;
  if (process.env.BEDROCK_ROLE_ARN) {
    const out = await new STSClient({ region }).send(new AssumeRoleCommand({
      RoleArn: process.env.BEDROCK_ROLE_ARN,
      RoleSessionName: 'learning-nudges',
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
    temperature: 0.2,
    ...(credentials ? { credentials } : {}),
  });
}

/** One structured JSON line through the shared logger's sink. */
export function writeSummary(fields) {
  const ctx = getLogContext();
  const failed = !['completed', 'flag_off', 'no_candidates', 'daily_cap'].includes(fields.reason);
  const record = {
    ...buildLogRecord({
      timestamp: new Date().toISOString(),
      level: failed ? 'warn' : 'info',
      service: ctx?.service ?? 'learning',
      version: ctx?.version ?? 'dev',
      environment: ctx?.environment ?? 'dev',
      traceId: ctx?.traceId,
      requestId: ctx?.requestId,
      message: 'agent job summary',
    }),
    ...fields,
  };
  const sink = setLogSink(() => {}); // read the active sink and put it straight back
  setLogSink(sink);
  sink(serialize(record));
}

const DEFAULT_DEPS = {
  isEnabled, listLearners, listProgressOverview, listNotifications, createNotification, sendEmail, validateMessage,
  createModel: createBedrockModel, logSummary: writeSummary,
};

export async function runLearningNudges(now = new Date(), deps = {}, options = {}) {
  const d = { ...DEFAULT_DEPS, ...deps };
  const result = { job: NUDGE_JOB, reason: 'completed', acted: 0, candidates: 0, rejected: 0, fallback: 0 };
  const finish = (reason) => {
    result.reason = reason;
    d.logSummary(result);
    return result;
  };

  if (!(await d.isEnabled(FLAG_KEY))) return finish('flag_off');

  const rows = (await d.listLearners(now)).filter((r) => r.subscriptionStatus === 'active');
  const histories = new Map(await Promise.all(rows.map(async (r) => [r.userId, await d.listNotifications(r.userId)])));
  const today = now.toISOString().slice(0, 10);
  const sentToday = [...histories.values()].flat().filter((n) => isAgentNudge(n) && n.created_at.slice(0, 10) === today).length;

  const stalled = rows.filter(isStalled).filter((r) => nudgeAllowed(histories.get(r.userId), now)).sort(byLongestStall);
  result.candidates = stalled.length;
  if (stalled.length === 0) return finish('no_candidates');
  if (sentToday >= DAILY_CAP) return finish('daily_cap');
  const limit = Math.min(options.maxPerRun ?? MAX_PER_RUN, DAILY_CAP - sentToday);

  const picked = [];
  for (const row of stalled) {
    if (picked.length >= limit) break;
    const courses = (await d.listProgressOverview(row.userId)).filter((c) => c.nextLesson);
    if (courses.length) picked.push({ ref: `L${picked.length + 1}`, row, courses });
  }
  if (picked.length === 0) return finish('no_candidates');

  let model;
  try {
    model = await d.createModel();
  } catch (error) {
    logWarn('nudge model could not be created', { errorType: error?.name ?? 'Error' });
    return finish('model_call_failed');
  }

  const batches = chunk(picked, MODEL_BATCH_SIZE);
  const replies = await mapLimit(batches, MODEL_CONCURRENCY, (batch) => decideBatch(model, batch, now));
  let failure = null;
  const parent = getLogContext() ?? {};
  for (const [i, reply] of replies.entries()) {
    if (!reply.ok) {
      failure ??= reply.reason;
      continue;
    }
    const byRef = new Map(reply.decisions.filter((x) => x && typeof x === 'object').map((x) => [x.ref, x]));
    for (const item of batches[i]) {
      const resolved = resolveDecision(item, byRef.get(item.ref), d.validateMessage);
      if (!resolved) continue;
      if (resolved.rejected) {
        result.rejected += 1;
        continue;
      }
      if (resolved.fallback) result.fallback += 1;
      const { title, body } = resolved.message;
      const ctx = { ...parent, userId: item.row.userId, sessionId: undefined, role: 'system' };
      await runWithLogContext(ctx, async () => {
        await d.createNotification(item.row.userId, { type: NUDGE_TYPE, title, body, link: resolved.link, appliedByAgent: true }, now);
        await d.sendEmail({
          to: item.row.email,
          template: 'staff_message',
          data: { name: item.row.name, title, body, staffName: 'The LearnLoop team' },
        });
      });
      result.acted += 1;
    }
  }
  if (result.rejected) logWarn('nudge decisions rejected', { errorType: 'NotAllowedLesson' });
  return finish(failure ?? 'completed');
}