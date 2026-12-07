import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { IDS, fixtureData, setupTestEnvironment } from '@learnloop/shared/testing';
import { listProgressOverview } from '@learnloop/learning/services/progress';
import { findLessonById } from '@learnloop/learning/repositories/lessons';
import { createNotification, listNotifications } from '@learnloop/notifications/services/inbox';
import { sendEmail } from '@learnloop/notifications/services/email';
import { listLearners } from '../src/services/learners.js';
import {
  FLAG_KEY, MAX_OUTPUT_TOKENS, MODEL_BATCH_SIZE, OUTPUT_TOKENS_PER_ITEM, RE_ENGAGE_JOB, SUMMARY_MESSAGE,
  orderByRisk, reEngageLearners,
} from '../src/agents/reEngageLearners.js';
import { deriveOutreach } from '../src/agents/outreachOversight.js';
import { handler } from '../src/handler.js';

const NOW = new Date('2026-11-03T12:00:00Z');
const GOOD = JSON.stringify({ decisions: [{ ref: 'c1', nudge: true, courseRef: 'k1', title: 'Pick up Cloud Foundations', body: 'You are 17% through Cloud Foundations. Next up: Two, a 20 minute lesson.' }] });

let env;
beforeEach(() => { env = setupTestEnvironment({ data: fixtureData(), flags: { [FLAG_KEY]: { enabled: true } } }); });

function fakeModel(text, stopReason = 'end_turn') {
  const m = { calls: [], async invoke(messages) { m.calls.push(messages); return { content: text, response_metadata: { stopReason } }; } };
  return m;
}

function spies() {
  const calls = {};
  const wrap = (name, fn) => async (...args) => { calls[name] = (calls[name] ?? 0) + 1; return fn(...args); };
  const deps = {
    listLearners: wrap('listLearners', listLearners),
    listProgressOverview: wrap('listProgressOverview', listProgressOverview),
    listNotifications: wrap('listNotifications', listNotifications),
    findLessonById: wrap('findLessonById', findLessonById),
    createNotification: wrap('createNotification', createNotification),
    sendEmail: wrap('sendEmail', sendEmail),
  };
  return { calls, deps };
}

const summaries = () => env.logs.records.filter((r) => r.message === SUMMARY_MESSAGE);

test('output budget covers a full batch with 50% headroom', () => {
  assert.ok(MAX_OUTPUT_TOKENS >= OUTPUT_TOKENS_PER_ITEM * MODEL_BATCH_SIZE * 1.5);
});

test('flag off: the scheduled job does nothing and says why', async () => {
  env = setupTestEnvironment({ data: fixtureData() });
  const result = await handler({ job: RE_ENGAGE_JOB });
  const lines = summaries();
  env.logs.restore();
  assert.deepEqual(result, { ok: true });
  assert.equal(lines.length, 1);
  assert.equal(lines[0]['agent.reason'], 'flag_off');
  assert.equal((await listNotifications(IDS.learner)).length, 2);
  assert.equal(env.ses.sent.length, 0);
});

test('flag on: uses the deterministic functions, nudges the lapsed subscriber with the next lesson link', async () => {
  const { calls, deps } = spies();
  const model = fakeModel(GOOD);
  const result = await reEngageLearners(NOW, { model, deps });
  const lines = summaries();
  env.logs.restore();
  assert.deepEqual(result, { reason: 'completed', acted: 1, candidates: 1 });
  for (const name of ['listLearners', 'listProgressOverview', 'listNotifications', 'findLessonById', 'createNotification', 'sendEmail']) {
    assert.ok(calls[name] >= 1, `${name} called`);
  }
  const sentPrompt = JSON.stringify(model.calls[0]);
  assert.ok(!sentPrompt.includes('Lee') && !sentPrompt.includes('example.com') && !sentPrompt.includes('Finance'), 'no personal attributes reach the model');
  assert.ok(sentPrompt.includes('nextLessonMinutes'));
  const [latest] = await listNotifications(IDS.learner);
  assert.deepEqual([latest.type, latest.applied_by_agent, latest.link], ['re_engagement', true, `/lessons/${IDS.lesson2}`]);
  assert.equal(env.ses.sent.length, 1);
  assert.equal(lines.length, 1);
  assert.deepEqual([lines[0]['agent.acted'], lines[0]['agent.candidates'], lines[0]['agent.reason']], [1, 1, 'completed']);
});

test('truncated reply is reported as model_reply_truncated, nobody is contacted', async () => {
  const result = await reEngageLearners(NOW, { model: fakeModel('{"decisions":[{"ref":"c1","nud', 'max_tokens') });
  const lines = summaries();
  env.logs.restore();
  assert.equal(result.reason, 'model_reply_truncated');
  assert.equal(lines.length, 1);
  assert.equal(lines[0]['agent.reason'], 'model_reply_truncated');
  assert.equal(lines[0]['agent.candidates'], 1);
  assert.equal((await listNotifications(IDS.learner)).length, 2);
  assert.equal(env.ses.sent.length, 0);
});

test('unparseable reply is reported as model_reply_unparseable', async () => {
  const result = await reEngageLearners(NOW, { model: fakeModel('Sure, here are some ideas.') });
  env.logs.restore();
  assert.equal(result.reason, 'model_reply_unparseable');
  assert.equal(env.ses.sent.length, 0);
});

test('a nudge less than 14 days ago blocks another one; the model is not called', async () => {
  await env.store.update('notifications', (all) => {
    all.push({ id: 'ntf_0000000000e9', user_id: IDS.learner, type: 're_engagement', title: 't', body: 'b', link: `/lessons/${IDS.lesson2}`, created_at: '2026-10-29T09:00:00.000Z', read_at: null, applied_by_agent: true });
  });
  const model = fakeModel(GOOD);
  const result = await reEngageLearners(NOW, { model });
  env.logs.restore();
  assert.equal(result.reason, 'no_candidates');
  assert.equal(model.calls.length, 0);
});

test('orderByRisk puts the longest stall first, then the closest to finishing', () => {
  const ordered = orderByRisk([
    { userId: 'a', daysInactive: 8, maxPercent: 90 },
    { userId: 'b', daysInactive: 40, maxPercent: 10 },
    { userId: 'c', daysInactive: 40, maxPercent: 70 },
  ]);
  assert.deepEqual(ordered.map((c) => c.userId), ['c', 'b', 'a']);
});

test('deriveOutreach: statuses, rates and daily counts from existing records', () => {
  const learners = ['u1', 'u2', 'u3', 'u4', 'u5'].map((id) => ({ id, name: id.toUpperCase(), email: `${id}@x.test` }));
  const n = (id, created, read, agent = true) => ({ id, title: 't', body: 'b', link: '/lessons/x', created_at: created, read_at: read, ...(agent ? { applied_by_agent: true } : {}) });
  const notes = new Map([
    ['u1', [n('a', '2026-11-01T08:00:00.000Z', '2026-11-01T09:00:00.000Z')]],
    ['u2', [n('b', '2026-11-01T08:00:00.000Z', '2026-11-02T09:00:00.000Z')]],
    ['u3', [n('c', '2026-11-02T08:00:00.000Z', null)]],
    ['u4', [n('d', '2026-10-20T08:00:00.000Z', null), n('e', '2026-10-21T08:00:00.000Z', null, false)]],
    ['u5', [n('f', '2026-10-21T08:00:00.000Z', null, false)]],
  ]);
  const activity = new Map([['u1', '2026-11-02T10:00:00.000Z'], ['u4', '2026-10-01T10:00:00.000Z']]);
  const out = deriveOutreach(learners, notes, activity, NOW);
  const byId = Object.fromEntries(out.people.map((p) => [p.userId, p]));
  assert.deepEqual(Object.keys(byId).sort(), ['u1', 'u2', 'u3', 'u4']);
  assert.deepEqual([byId.u1.status, byId.u2.status, byId.u3.status, byId.u4.status], ['came_back', 'opened', 'sent', 'no_response']);
  assert.equal(byId.u4.messages.length, 1);
  assert.deepEqual(out.totals, { sent: 4, opened: 2, cameBack: 1 });
  assert.deepEqual(out.daily.find((d) => d.date === '2026-11-01'), { date: '2026-11-01', sent: 2, opened: 1, cameBack: 0 });
  assert.equal(out.daily.find((d) => d.date === '2026-11-02').cameBack, 1);
});