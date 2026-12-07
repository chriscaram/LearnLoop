import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { IDS, fixtureData, setupTestEnvironment } from '@learnloop/shared/testing';
import {
  CART_FOLLOWUP_JOB, FLAG_KEY, MAX_OUTPUT_TOKENS, MODEL_BATCH_SIZE, OUTPUT_TOKENS_PER_ITEM, defaultDeps, runCartFollowup,
} from '../src/jobs/cartFollowup.js';
import { deriveDaily, derivePeople, deriveStats } from '../src/jobs/cartFollowupOversight.js';
import { handler } from '../src/handler.js';

const NOW = new Date('2026-11-03T12:00:00Z');
const ON = { [FLAG_KEY]: { enabled: true } };
let env;
const setup = (flags = {}) => {
  const data = fixtureData();
  // The learner's cart also holds a course they are already enrolled in (must be filtered out).
  data.carts[0].items.push({ course_id: IDS.cloud, added_at: '2026-10-29T09:00:00.000Z' });
  // A newer cart stored FIRST, so ordering by insertion would pick it before the older one.
  data.carts.unshift({ user_id: IDS.learnerNoSub, items: [{ course_id: IDS.cloud, added_at: '2026-11-01T06:00:00.000Z' }] });
  env = setupTestEnvironment({ data, flags });
};
beforeEach(() => setup());

function fakeModel(reply, stopReason = 'end_turn') {
  const calls = [];
  return {
    calls,
    async invoke(messages) {
      calls.push(messages);
      return { content: typeof reply === 'function' ? reply(messages) : reply, response_metadata: { stopReason } };
    },
  };
}
const learnersIn = (messages) => JSON.parse(messages[1][1]).learners;
const sendAll = (messages) => JSON.stringify({
  decisions: learnersIn(messages).map((l) => ({ ref: l.ref, decision: 'send', title: 'Your cart is waiting', body: `${l.courses[0].title} is still in your cart. Finish checking out when you are ready.` })),
});
function spyDeps() {
  const calls = {};
  const deps = {};
  for (const [name, fn] of Object.entries(defaultDeps)) {
    deps[name] = async (...args) => { calls[name] = (calls[name] ?? 0) + 1; return fn(...args); };
  }
  return { deps, calls };
}
const summaries = () => env.logs.records.filter((r) => r.job === CART_FOLLOWUP_JOB);
const agentReminders = async () => (await env.store.read('notifications')).filter((n) => n.type === 'cart_reminder');

test('flag off: the job does nothing and logs one flag_off summary', async () => {
  const model = fakeModel(sendAll);
  const result = await runCartFollowup(NOW, { model });
  env.logs.restore();
  assert.equal(result.reason, 'flag_off');
  assert.equal(model.calls.length, 0);
  assert.equal((await agentReminders()).length, 0);
  const lines = summaries();
  assert.equal(lines.length, 1);
  assert.deepEqual([lines[0].reason, lines[0].acted, lines[0].candidates], ['flag_off', 0, 0]);
});

test('the catalog handler routes the scheduled job and stays off without the flag', async () => {
  assert.deepEqual(await handler({ job: CART_FOLLOWUP_JOB }, { awsRequestId: 'abc' }), { ok: true });
  assert.deepEqual(await handler({ listJobs: true }), { jobs: [CART_FOLLOWUP_JOB] });
  env.logs.restore();
  const [line] = summaries();
  assert.deepEqual([line.reason, line['service.name']], ['flag_off', 'catalog']);
  assert.equal((await agentReminders()).length, 0);
});

test('flag on: deterministic code selects, the model writes, reminders are marked applied_by_agent', async () => {
  setup(ON);
  const { deps, calls } = spyDeps();
  const model = fakeModel(sendAll);
  const result = await runCartFollowup(NOW, { model, deps });
  env.logs.restore();
  assert.deepEqual([result.reason, result.acted, result.candidates], ['completed', 2, 2]);
  for (const name of ['listCartItems', 'isEnrolled', 'getCourseDetail', 'getSubscription', 'isActive', 'listNotifications', 'createNotification']) {
    assert.ok(calls[name] > 0, `${name} was called`);
  }
  assert.equal(model.calls.length, 1);
  const prompt = JSON.stringify(model.calls[0]);
  assert.ok(!prompt.includes('lee.learner@example.com') && !prompt.includes('Lee Learner') && !prompt.includes(IDS.learner), 'no personal data reaches the model');
  const [first, second] = learnersIn(model.calls[0]);
  assert.deepEqual(first.courses.map((c) => c.title), ['SQL for Analysts'], 'enrolled course filtered out in code');
  assert.deepEqual([first.cartAgeDays, first.planActive, first.pastEnrolments], [5, true, 1]);
  assert.equal(second.planActive, false);
  const sent = await agentReminders();
  assert.equal(sent.length, 2);
  assert.ok(sent.every((n) => n.applied_by_agent === true && n.link === '/cart'));
  assert.equal(summaries().length, 1);
});

test('under a cap the longest-waiting cart goes first, not insertion order', async () => {
  setup(ON);
  const model = fakeModel(sendAll);
  const result = await runCartFollowup(NOW, { model, limits: { maxUsers: 1 } });
  env.logs.restore();
  assert.equal(result.acted, 1);
  assert.deepEqual(learnersIn(model.calls[0]).map((l) => l.courses[0].title), ['SQL for Analysts']);
  assert.deepEqual((await agentReminders()).map((n) => n.user_id), [IDS.learner]);
});

test('a truncated reply is reported as model_reply_truncated, never as "no decisions"', async () => {
  setup(ON);
  const model = fakeModel('{"decisions":[{"ref":"c1","decision":"se', 'max_tokens');
  const result = await runCartFollowup(NOW, { model });
  env.logs.restore();
  assert.deepEqual([result.reason, result.acted, result.candidates], ['model_reply_truncated', 0, 2]);
  assert.equal((await agentReminders()).length, 0);
  const lines = summaries();
  assert.equal(lines.length, 1);
  assert.equal(lines[0].reason, 'model_reply_truncated');
});

test('an unparseable reply is reported as model_reply_unparseable', async () => {
  setup(ON);
  const result = await runCartFollowup(NOW, { model: fakeModel('I think you should send them all.') });
  env.logs.restore();
  assert.equal(result.reason, 'model_reply_unparseable');
  assert.equal((await agentReminders()).length, 0);
});

test('guardrails: price talk is rejected in code; a second run inside 14 days finds nobody', async () => {
  setup(ON);
  const pricey = (messages) => JSON.stringify({ decisions: learnersIn(messages).map((l) => ({ ref: l.ref, decision: 'send', title: 'Cart', body: `${l.courses[0].title} is 50% off today.` })) });
  const rejected = await runCartFollowup(NOW, { model: fakeModel(pricey) });
  assert.deepEqual([rejected.reason, rejected.acted, rejected.rejected_by_guardrail], ['completed', 0, 2]);
  await runCartFollowup(NOW, { model: fakeModel(sendAll) });
  const again = await runCartFollowup(new Date(NOW.getTime() + 86_400_000), { model: fakeModel(sendAll) });
  env.logs.restore();
  assert.equal(again.reason, 'no_candidates');
  assert.equal((await agentReminders()).length, 2);
});

test('daily cap stops the run before the model is called', async () => {
  setup(ON);
  const model = fakeModel(sendAll);
  const result = await runCartFollowup(NOW, { model, limits: { dailyCap: 0 } });
  env.logs.restore();
  assert.deepEqual([result.reason, result.candidates], ['daily_cap', 2]);
  assert.equal(model.calls.length, 0);
});

test('output budget covers a full batch with headroom', () => {
  assert.ok(MAX_OUTPUT_TOKENS >= OUTPUT_TOKENS_PER_ITEM * MODEL_BATCH_SIZE * 1.5);
});

test('oversight read derives statuses, stats and the daily series from existing records', () => {
  const r = (id, user, created, read = null) => ({ id, user_id: user, type: 'cart_reminder', applied_by_agent: true, title: 't', body: 'b', created_at: created, read_at: read });
  const reminders = [
    r('ntf_00000000a001', 'u1', '2026-11-01T10:00:00.000Z', '2026-11-01T12:00:00.000Z'),
    r('ntf_00000000a002', 'u2', '2026-11-02T10:00:00.000Z'),
    r('ntf_00000000a003', 'u3', '2026-10-20T10:00:00.000Z'),
    r('ntf_00000000a004', 'u4', '2026-11-02T09:00:00.000Z', '2026-11-02T09:30:00.000Z'),
    r('ntf_00000000a005', 'u1', '2026-10-15T10:00:00.000Z'),
  ];
  const enrolments = [
    { user_id: 'u1', course_id: 'crs_000000000001', enrolled_at: '2026-11-02T08:00:00.000Z' },
    { user_id: 'u4', course_id: 'crs_000000000001', enrolled_at: '2026-10-01T08:00:00.000Z' },
  ];
  const people = derivePeople(reminders, enrolments, [{ id: 'u1', name: 'Una' }], NOW);
  const byId = Object.fromEntries(people.map((p) => [p.userId, p]));
  assert.deepEqual([byId.u1.status, byId.u2.status, byId.u3.status, byId.u4.status], ['came_back', 'sent', 'no_response', 'opened']);
  assert.equal(byId.u1.name, 'Una');
  assert.deepEqual(byId.u1.messages.map((m) => m.id), ['ntf_00000000a005', 'ntf_00000000a001'], 'oldest first');
  assert.deepEqual(deriveStats(people), { sent: 4, opened: 2, cameBack: 1 });
  assert.deepEqual(deriveDaily(people, '2026-11-01', '2026-11-02'), [
    { date: '2026-11-01', sent: 1, opened: 1, cameBack: 0 },
    { date: '2026-11-02', sent: 2, opened: 1, cameBack: 1 },
  ]);
});