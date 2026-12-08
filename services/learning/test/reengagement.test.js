import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { IDS, fixtureData, setupTestEnvironment } from '@learnloop/shared/testing';
import { isEnabled } from '@learnloop/shared/flags';
import { listLearners } from '@learnloop/admin/services/learners';
import { validateMessage } from '@learnloop/admin/services/messages';
import { createNotification, listNotifications } from '@learnloop/notifications/services/inbox';
import { sendEmail } from '@learnloop/notifications/services/email';
import { listProgressOverview } from '../src/services/progress.js';
import {
  FLAG_KEY, MAX_OUTPUT_TOKENS, MODEL_BATCH_SIZE, NUDGE_JOB, OUTPUT_TOKENS_PER_ITEM, nudgeAllowed, runLearningNudges,
} from '../src/agents/reengagement.js';
import { deriveOutreach, listAgentOutreach } from '../src/agents/oversight.js';
import { handler } from '../src/handler.js';

const NOW = new Date('2026-11-03T12:00:00Z');
const EARLY = 'usr_0000000000c3';
let env;

beforeEach(() => {
  env = setupTestEnvironment({ data: fixtureData(), flags: { [FLAG_KEY]: { enabled: true } } });
});

/** A second active learner with a SHORTER stall (9 days) whose name sorts first. */
async function addEarlyLearner() {
  await env.store.update('users', (u) => { u.push({ id: EARLY, email: 'abe.early@example.com', name: 'Abe Early', role: 'learner', created_at: '2026-06-01T09:00:00.000Z' }); });
  await env.store.update('subscriptions', (s) => { s.push({ id: 'sub_0000000000d2', user_id: EARLY, plan: 'monthly', price_usd: 19, status: 'active', started_at: '2026-06-10T08:00:00.000Z', current_period_start: '2026-10-10T08:00:00.000Z', current_period_end: '2026-11-10T08:00:00.000Z', cancelled_at: null }); });
  await env.store.update('enrolments', (e) => { e.push({ id: 'enr_0000000000a2', user_id: EARLY, course_id: IDS.cloud, enrolled_at: '2026-09-01T10:00:00.000Z' }); });
  await env.store.update('progress', (p) => { p.courses.push({ user_id: EARLY, course_id: IDS.cloud, last_activity_at: '2026-10-25T10:00:00.000Z' }); });
}

function fakeModel(reply, stopReason = 'end_turn') {
  const calls = [];
  return {
    calls,
    invoke: async (messages) => {
      calls.push(messages);
      return { content: typeof reply === 'function' ? reply(messages) : reply, response_metadata: { stopReason } };
    },
  };
}

const learnersIn = (messages) => JSON.parse(messages[1][1]).learners;
const nudgeAll = (messages) => JSON.stringify({ decisions: learnersIn(messages).map((l) => ({
  ref: l.ref, action: 'nudge', courseId: l.courses[0].courseId, lessonId: l.courses[0].nextLesson.id,
  title: `Back to ${l.courses[0].courseTitle}`, body: `Your next lesson "${l.courses[0].nextLesson.title}" is ready when you are.`,
})) });

function harness(model) {
  const called = {};
  const summaries = [];
  const wrap = (name, fn) => (...args) => { called[name] = (called[name] ?? 0) + 1; return fn(...args); };
  const deps = {
    isEnabled: wrap('isEnabled', isEnabled),
    listLearners: wrap('listLearners', listLearners),
    listProgressOverview: wrap('listProgressOverview', listProgressOverview),
    listNotifications: wrap('listNotifications', listNotifications),
    createNotification: wrap('createNotification', createNotification),
    sendEmail: wrap('sendEmail', sendEmail),
    validateMessage: wrap('validateMessage', validateMessage),
    createModel: wrap('createModel', async () => model),
    logSummary: (s) => summaries.push({ ...s }),
  };
  return { deps, called, summaries };
}

const agentNotifications = async (userId) => (await listNotifications(userId)).filter((n) => n.applied_by_agent === true);

test('output budget covers a full batch with 50% headroom', () => {
  assert.ok(MAX_OUTPUT_TOKENS >= OUTPUT_TOKENS_PER_ITEM * MODEL_BATCH_SIZE * 1.5);
});

test('flag off: the job does nothing and says why', async () => {
  env = setupTestEnvironment({ data: fixtureData() });
  const model = fakeModel(nudgeAll);
  const h = harness(model);
  const result = await runLearningNudges(NOW, h.deps);
  assert.equal(result.reason, 'flag_off');
  assert.deepEqual(h.summaries, [{ job: NUDGE_JOB, reason: 'flag_off', acted: 0, candidates: 0, rejected: 0, fallback: 0 }]);
  assert.equal(h.called.listLearners, undefined);
  assert.equal(model.calls.length, 0);
  assert.equal(env.ses.sent.length, 0);
  assert.deepEqual(await agentNotifications(IDS.learner), []);
});

test('job routing: the handler runs learning_nudges and logs one summary line (flag off)', async () => {
  env = setupTestEnvironment({ data: fixtureData() });
  assert.ok((await handler({ listJobs: true })).jobs.includes(NUDGE_JOB));
  const out = await handler({ job: NUDGE_JOB }, {});
  env.logs.restore();
  assert.deepEqual(out, { ok: true });
  const lines = env.logs.records.filter((r) => r.job === NUDGE_JOB);
  assert.equal(lines.length, 1);
  assert.deepEqual([lines[0].reason, lines[0].acted, lines[0].candidates], ['flag_off', 0, 0]);
});

test('nudges stalled learners through the cited functions, longest stall first, without personal data in the prompt', async () => {
  await addEarlyLearner();
  const model = fakeModel(nudgeAll);
  const h = harness(model);
  const result = await runLearningNudges(NOW, h.deps);
  assert.deepEqual([result.reason, result.acted, result.candidates], ['completed', 2, 2]);
  for (const name of ['isEnabled', 'listLearners', 'listProgressOverview', 'listNotifications', 'validateMessage', 'createNotification', 'sendEmail']) {
    assert.ok(h.called[name] > 0, `${name} is called`);
  }
  assert.deepEqual(learnersIn(model.calls[0]).map((l) => l.daysSinceLastActivity), [29, 9]);
  const prompt = JSON.stringify(model.calls);
  for (const secret of ['Lee Learner', 'Abe Early', 'example.com', 'Acme', 'Finance', IDS.learner]) assert.ok(!prompt.includes(secret), `${secret} is not sent to the model`);
  const [n] = await agentNotifications(IDS.learner);
  assert.deepEqual([n.type, n.link, n.applied_by_agent, n.title], ['learning_nudge', `/lessons/${IDS.lesson2}`, true, 'Back to Cloud Foundations']);
  assert.equal(env.ses.sent.length, 2);
});

test('a cap keeps the most at-risk learner (longest stall), not the first by name', async () => {
  await addEarlyLearner();
  const model = fakeModel(nudgeAll);
  const h = harness(model);
  const result = await runLearningNudges(NOW, h.deps, { maxPerRun: 1 });
  assert.equal(result.acted, 1);
  assert.deepEqual(learnersIn(model.calls[0]).map((l) => l.daysSinceLastActivity), [29]);
  assert.equal((await agentNotifications(IDS.learner)).length, 1);
  assert.equal((await agentNotifications(EARLY)).length, 0);
});

test('guardrails: a nudge in the last 7 days or 3 in 30 days blocks the learner before the model is called', async () => {
  const nudge = (days) => ({ type: 'learning_nudge', applied_by_agent: true, created_at: new Date(NOW - days * 86_400_000).toISOString() });
  assert.equal(nudgeAllowed([nudge(8), nudge(20)], NOW), true);
  assert.equal(nudgeAllowed([nudge(6)], NOW), false);
  assert.equal(nudgeAllowed([nudge(8), nudge(15), nudge(25)], NOW), false);
  assert.equal(nudgeAllowed([{ type: 'staff_message', created_at: NOW.toISOString() }], NOW), true);
  await createNotification(IDS.learner, { type: 'learning_nudge', title: 't', body: 'b', link: '/lessons/x', appliedByAgent: true }, new Date('2026-10-31T09:00:00Z'));
  const model = fakeModel(nudgeAll);
  const h = harness(model);
  const result = await runLearningNudges(NOW, h.deps);
  assert.deepEqual([result.reason, result.acted], ['no_candidates', 0]);
  assert.equal(h.called.createModel, undefined);
  assert.equal(model.calls.length, 0);
});

test('a truncated reply is reported as model_reply_truncated and nobody is contacted', async () => {
  const model = fakeModel('{"decisions":[{"ref":"L1","action":"nudge","courseId":"crs_0000000000c1","lesso', 'max_tokens');
  const h = harness(model);
  const result = await runLearningNudges(NOW, h.deps);
  assert.equal(model.calls.length, 1);
  assert.deepEqual([h.summaries[0].reason, h.summaries[0].acted, h.summaries[0].candidates], ['model_reply_truncated', 0, 1]);
  assert.equal(result.reason, 'model_reply_truncated');
  assert.deepEqual(await agentNotifications(IDS.learner), []);
  assert.equal(env.ses.sent.length, 0);
});

test('an unparseable reply is reported as model_reply_unparseable', async () => {
  const h = harness(fakeModel('Sure, I would nudge everyone!'));
  const result = await runLearningNudges(NOW, h.deps);
  assert.deepEqual([result.reason, result.acted], ['model_reply_unparseable', 0]);
});

test('a lesson not on the allowed list is rejected; invalid text falls back to the fixed template', async () => {
  await addEarlyLearner();
  const reply = (messages) => {
    const [lee, abe] = learnersIn(messages);
    return JSON.stringify({ decisions: [
      { ref: lee.ref, action: 'nudge', courseId: lee.courses[0].courseId, lessonId: IDS.lesson3, title: 'Skip ahead', body: 'Try "Three".' },
      { ref: abe.ref, action: 'nudge', courseId: abe.courses[0].courseId, lessonId: abe.courses[0].nextLesson.id, title: 'Hi', body: 'x'.repeat(2500) },
    ] });
  };
  const h = harness(fakeModel(reply));
  const result = await runLearningNudges(NOW, h.deps);
  assert.deepEqual([result.acted, result.rejected, result.fallback], [1, 1, 1]);
  assert.deepEqual(await agentNotifications(IDS.learner), []);
  const [n] = await agentNotifications(EARLY);
  assert.equal(n.title, 'Your next lesson in Cloud Foundations');
  assert.equal(n.link, `/lessons/${IDS.lesson1}`);
});

test('oversight: statuses and rates are derived on read from agent-marked notifications', () => {
  const msg = (id, created, read = null) => ({ id, type: 'learning_nudge', applied_by_agent: true, title: 't', body: 'b', link: '/lessons/x', created_at: created, read_at: read });
  const rows = [
    { userId: 'u1', name: 'A', email: 'a@x.test', lastActivityAt: '2026-11-01T10:00:00.000Z', notifications: [
      msg('n2', '2026-10-30T08:00:00.000Z', '2026-10-31T08:00:00.000Z'), msg('n1', '2026-10-20T08:00:00.000Z', '2026-10-20T09:00:00.000Z'),
      { id: 'w', type: 'welcome', title: 'w', body: 'b', created_at: '2026-06-01T08:00:00.000Z', read_at: null },
    ] },
    { userId: 'u2', name: 'B', email: 'b@x.test', lastActivityAt: '2026-10-01T10:00:00.000Z', notifications: [msg('n3', '2026-10-28T08:00:00.000Z', '2026-10-29T08:00:00.000Z')] },
    { userId: 'u3', name: 'C', email: 'c@x.test', lastActivityAt: null, notifications: [msg('n4', '2026-11-02T08:00:00.000Z')] },
    { userId: 'u4', name: 'D', email: 'd@x.test', lastActivityAt: null, notifications: [msg('n5', '2026-10-25T08:00:00.000Z')] },
    { userId: 'u5', name: 'E', email: 'e@x.test', lastActivityAt: null, notifications: [] },
  ];
  const { people, totals } = deriveOutreach(rows, NOW);
  assert.deepEqual(people.map((p) => [p.userId, p.status]), [['u3', 'sent'], ['u1', 'came_back'], ['u2', 'opened'], ['u4', 'no_response']]);
  assert.deepEqual(people.find((p) => p.userId === 'u1').messages.map((m) => [m.id, m.cameBackAt]), [['n1', null], ['n2', '2026-11-01T10:00:00.000Z']]);
  assert.deepEqual([totals.sent, totals.opened, totals.cameBack, totals.cameBackOfOpened], [5, 3, 1, 1]);
  assert.deepEqual(totals.byStatus, { sent: 1, opened: 1, came_back: 1, no_response: 1 });
});

test('oversight read shows what the agent sent after a run', async () => {
  await runLearningNudges(NOW, harness(fakeModel(nudgeAll)).deps);
  const { people } = await listAgentOutreach(NOW);
  assert.deepEqual(people.map((p) => [p.userId, p.status, p.messages.length, p.messages[0].appliedByAgent]), [[IDS.learner, 'sent', 1, true]]);
});