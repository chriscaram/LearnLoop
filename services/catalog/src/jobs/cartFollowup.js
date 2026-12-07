// Daily cart follow-up agent (finding find_d6822ba67d5c). The catalog function is invoked
// with { "job": "cart_followup" }; handler.js routes that here. Off unless the feature
// flag "ga-find_d6822ba67d5c" is enabled. Deterministic code selects who is eligible and
// enforces every guardrail; the model only decides send/wait/skip and writes the text.
// The agent only creates in-app notifications: it never enrols, edits carts or touches billing.
import { ChatBedrockConverse } from '@langchain/aws';
import { isEnabled } from '@learnloop/shared/flags';
import { buildLogRecord, getLogContext, logError, runWithLogContext, serialize, setLogSink } from '@learnloop/shared/logger';
import { getStore } from '@learnloop/shared/store';
import { getSubscription, isActive } from '@learnloop/billing/services/subscription';
import { createNotification, listNotifications } from '@learnloop/notifications/services/inbox';
import { listCartItems } from '../repositories/carts.js';
import { getCourseDetail } from '../services/catalog.js';
import { isEnrolled, listUserEnrolments } from '../services/enrolment.js';
import { listAgentReminders, REMINDER_TYPE } from './cartFollowupOversight.js';

export const CART_FOLLOWUP_JOB = 'cart_followup';
export const FLAG_KEY = 'ga-find_d6822ba67d5c';
export const DEFAULT_MODEL_ID = 'us.anthropic.claude-haiku-4-5-20251001-v1:0';

const DAY_MS = 86_400_000;
/** A cart must have waited this long before any reminder. */
export const MIN_CART_AGE_MS = 2 * DAY_MS;
/** Guardrail: at most one cart reminder per user every 14 days. */
export const REMINDER_GAP_MS = 14 * DAY_MS;
/** Guardrail: at most 2 reminders per cart. */
export const MAX_REMINDERS_PER_CART = 2;
/** At most this many reminders per UTC day, across all users. */
export const DAILY_SEND_CAP = 50;
/** At most this many users go to the model per run; the rest wait for the next run. */
export const MAX_USERS_PER_RUN = 40;

// Output budget: one decision with a title and a two-sentence body is about 160 tokens.
export const OUTPUT_TOKENS_PER_ITEM = 160;
export const MODEL_BATCH_SIZE = 10;
export const MAX_OUTPUT_TOKENS = Math.ceil(OUTPUT_TOKENS_PER_ITEM * MODEL_BATCH_SIZE * 1.5); // 2400
export const MAX_CONCURRENT_CALLS = 2;

const TITLE_MAX = 80;
const BODY_MAX = 400;
const FORBIDDEN_RE = /[$€£]|\d+\s*%|\b(usd|eur|gbp|price|prices|pricing|coupon|coupons|discount|discounts|promo|refund|refunds|free|deal|offer|sale)\b/i;
const OK_REASONS = new Set(['completed', 'flag_off', 'no_candidates', 'daily_cap']);

const SYSTEM_PROMPT = [
  'You help an online-course platform remind learners about courses left waiting in their cart.',
  'For each learner you get only behaviour signals: cartAgeDays, coursesWaiting, pastEnrolments, planActive,',
  'remindersAlreadySentForThisCart, and the title and summary of each course still in the cart.',
  'Decide "send" (a reminder is likely to help now), "wait" (not yet) or "skip" (do not remind).',
  'For "send", write a short factual title (max 80 characters) and body (max 2 sentences, max 400 characters)',
  'that names at least one course title exactly as given and invites them to finish checking out from their cart.',
  'Use only the course facts given. Never mention prices, discounts, coupons, refunds, free offers or promises.',
  'Answer with JSON only: {"decisions":[{"ref":"c1","decision":"send|wait|skip","title":"...","body":"..."}]}',
].join(' ');

const listCartUserIds = async () => (await getStore().read('carts')).map((c) => c.user_id);

export const defaultDeps = {
  isEnabled, listCartUserIds, listCartItems, isEnrolled, getCourseDetail, getSubscription, isActive,
  listUserEnrolments, listNotifications, createNotification, listAgentReminders,
};

/** Bedrock through LangChain, default credential chain; optional role from BEDROCK_ROLE_ARN. */
export async function buildModel() {
  const region = process.env.AWS_REGION;
  let credentials;
  if (process.env.BEDROCK_ROLE_ARN) {
    const { STSClient, AssumeRoleCommand } = await import('@aws-sdk/client-sts');
    const out = await new STSClient({ region }).send(new AssumeRoleCommand({
      RoleArn: process.env.BEDROCK_ROLE_ARN,
      RoleSessionName: 'learnloop-cart-followup',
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

/** Exactly one structured summary line per run, in the shared logger's format and sink. */
function logSummary(fields) {
  const ctx = getLogContext() ?? {};
  const record = {
    ...buildLogRecord({
      timestamp: new Date().toISOString(),
      level: OK_REASONS.has(fields.reason) ? 'info' : 'warn',
      service: ctx.service ?? 'catalog',
      version: ctx.version ?? 'dev',
      environment: ctx.environment ?? 'dev',
      traceId: ctx.traceId,
      requestId: ctx.requestId,
      message: 'cart_followup run',
    }),
    job: CART_FOLLOWUP_JOB,
    ...fields,
  };
  const sink = setLogSink(() => {});
  setLogSink(sink);
  sink(serialize(record));
  return fields;
}

/** Eligible users, filtered in code before the model sees anything. */
async function findCandidates(now, deps) {
  const candidates = [];
  for (const userId of await deps.listCartUserIds()) {
    const pending = [];
    for (const item of await deps.listCartItems(userId)) {
      if (!(await deps.isEnrolled(userId, item.course_id))) pending.push(item);
    }
    if (pending.length === 0) continue;
    const oldestAddedAt = pending.map((i) => i.added_at).sort()[0];
    if (now - new Date(oldestAddedAt) < MIN_CART_AGE_MS) continue;
    const reminders = (await deps.listNotifications(userId)).filter((n) => n.type === REMINDER_TYPE);
    if (reminders.some((n) => now - new Date(n.created_at) < REMINDER_GAP_MS)) continue;
    const remindersForCart = reminders.filter((n) => n.created_at >= oldestAddedAt).length;
    if (remindersForCart >= MAX_REMINDERS_PER_CART) continue;
    candidates.push({ userId, pending, oldestAddedAt, remindersForCart });
  }
  // Most at risk first: the longest-waiting cart, then the most courses waiting.
  return candidates.sort((a, b) => a.oldestAddedAt.localeCompare(b.oldestAddedAt) || b.pending.length - a.pending.length);
}

async function enrich(candidate, now, deps) {
  const details = await Promise.all(candidate.pending.map((i) => deps.getCourseDetail(i.course_id)));
  const courses = details.filter(Boolean).map((c) => ({ title: c.title, summary: c.summary }));
  const planActive = Boolean(await deps.isActive(await deps.getSubscription(candidate.userId), now));
  const pastEnrolments = (await deps.listUserEnrolments(candidate.userId)).length;
  return { ...candidate, courses, planActive, pastEnrolments };
}

function toModelItem(c, now) {
  return {
    ref: c.ref,
    cartAgeDays: Math.floor((now - new Date(c.oldestAddedAt)) / DAY_MS),
    coursesWaiting: c.courses.length,
    pastEnrolments: c.pastEnrolments,
    planActive: c.planActive,
    remindersAlreadySentForThisCart: c.remindersForCart,
    courses: c.courses,
  };
}

function textOf(response) {
  const content = response?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('');
  return '';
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
    logError('cart follow-up model call failed', { errorType: error?.name ?? 'Error' });
    return { failure: 'model_call_failed' };
  }
  if (response?.response_metadata?.stopReason === 'max_tokens') {
    logError('cart follow-up model reply truncated', { errorType: 'MaxTokens' });
    return { failure: 'model_reply_truncated' };
  }
  const decisions = parseDecisions(textOf(response));
  if (!decisions) {
    logError('cart follow-up model reply unparseable', { errorType: 'Unparseable' });
    return { failure: 'model_reply_unparseable' };
  }
  return { decisions };
}

/** Guardrail on content: short, names a course in the cart, no prices/coupons/refunds. */
export function checkMessage(decision, candidate) {
  const title = typeof decision?.title === 'string' ? decision.title.trim() : '';
  const body = typeof decision?.body === 'string' ? decision.body.trim() : '';
  if (!title || !body || title.length > TITLE_MAX || body.length > BODY_MAX) return null;
  if (FORBIDDEN_RE.test(title) || FORBIDDEN_RE.test(body)) return null;
  const text = `${title} ${body}`.toLowerCase();
  if (!candidate.courses.some((c) => text.includes(c.title.toLowerCase()))) return null;
  return { title, body };
}

export async function runCartFollowup(now = new Date(), { model, deps: overrides = {}, limits = {} } = {}) {
  const deps = { ...defaultDeps, ...overrides };
  const dailyCap = limits.dailyCap ?? DAILY_SEND_CAP;
  const maxUsers = limits.maxUsers ?? MAX_USERS_PER_RUN;

  if (!(await deps.isEnabled(FLAG_KEY))) return logSummary({ acted: 0, candidates: 0, reason: 'flag_off' });

  const candidates = await findCandidates(now, deps);
  if (candidates.length === 0) return logSummary({ acted: 0, candidates: 0, reason: 'no_candidates' });

  const today = now.toISOString().slice(0, 10);
  const sentToday = (await deps.listAgentReminders()).filter((n) => n.created_at.slice(0, 10) === today).length;
  const room = Math.min(maxUsers, dailyCap - sentToday);
  if (room <= 0) return logSummary({ acted: 0, candidates: candidates.length, reason: 'daily_cap' });

  const selected = [];
  for (const candidate of candidates.slice(0, room)) {
    const enriched = await enrich(candidate, now, deps);
    if (enriched.courses.length > 0) selected.push({ ...enriched, ref: `c${selected.length + 1}` });
  }
  if (selected.length === 0) return logSummary({ acted: 0, candidates: candidates.length, reason: 'no_candidates' });

  let llm = model;
  if (!llm) {
    try {
      llm = await buildModel();
    } catch (error) {
      logError('cart follow-up model setup failed', { errorType: error?.name ?? 'Error' });
      return logSummary({ acted: 0, candidates: candidates.length, reason: 'model_call_failed' });
    }
  }

  const chunks = [];
  for (let i = 0; i < selected.length; i += MODEL_BATCH_SIZE) chunks.push(selected.slice(i, i + MODEL_BATCH_SIZE));
  const results = [];
  for (let i = 0; i < chunks.length; i += MAX_CONCURRENT_CALLS) {
    const wave = chunks.slice(i, i + MAX_CONCURRENT_CALLS);
    const replies = await Promise.all(wave.map((chunk) => callModel(llm, chunk.map((c) => toModelItem(c, now)))));
    replies.forEach((reply, j) => results.push({ chunk: wave[j], ...reply }));
  }

  const parent = getLogContext() ?? {};
  let acted = 0;
  let rejected = 0;
  let notSent = 0;
  let failure = null;
  for (const { chunk, decisions, failure: chunkFailure } of results) {
    if (chunkFailure) {
      failure ??= chunkFailure;
      continue;
    }
    const byRef = new Map(decisions.filter((d) => d && typeof d.ref === 'string').map((d) => [d.ref, d]));
    for (const candidate of chunk) {
      const decision = byRef.get(candidate.ref);
      if (decision?.decision !== 'send') { notSent += 1; continue; }
      const message = checkMessage(decision, candidate);
      if (!message || sentToday + acted >= dailyCap) { rejected += 1; continue; }
      const ctx = { ...parent, userId: candidate.userId, sessionId: undefined, role: 'system' };
      await runWithLogContext(ctx, () => deps.createNotification(candidate.userId, {
        type: REMINDER_TYPE, title: message.title, body: message.body, link: '/cart', appliedByAgent: true,
      }, now));
      acted += 1;
    }
  }

  return logSummary({
    acted,
    candidates: candidates.length,
    reason: failure ?? 'completed',
    sent_to_model: selected.length,
    wait_or_skip: notSent,
    rejected_by_guardrail: rejected,
  });
}