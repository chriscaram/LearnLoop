import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IDS, fixtureData, setupTestEnvironment } from '@learnloop/shared/testing';
import { listNotifications } from '@learnloop/notifications/services/inbox';
import {
  FLAG_KEY, MAX_OUTPUT_TOKENS, MODEL_BATCH_SIZE, NUDGE_JOB, OUTPUT_TOKENS_PER_ITEM,
  approveDraft, guardrailBlock, nudgeInactiveLearners, orderByRisk,
} from '../src/agents/nudgeInactiveLearners.js';
import { GA_OVERSIGHT, dailySeries, deriveMessage, getAgentOversight, personStatus, rates } from '../src/agents/oversight.js';
import { handler } from '../src/handler.js';

const NOW = new Date('2026-11-03T12:00:00Z');
const OTHER = 'usr_0000000000c3';
let env;

function data() {
  const d = fixtureData();
  d.users.push({ id: OTHER, email: 'cy.recent@example.com', name: 'Cy Recent', role: 'learner', created_at: '2026-06-01T09:00:00.000Z', department: 'Sales' });
  d.enrolments.push({ id: 'enr_0000000000a2', user_id: OTHER, course_id: IDS.data, enrolled_at: '2026-09-02T10:00:00.000Z' });
  d.progress.courses.push({ user_id: OTHER, course_id: IDS.data, last_activity_at: '2026-10-24T10:00:00.000Z' }); // 10 days idle
  return d;
}
const setup = (enabled = true) => { env = setupTestEnvironment({ data: data(), flags: enabled ? { [FLAG_KEY]: { enabled: true } } : {} }); };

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
const promptOf = (messages) => JSON.parse(messages[1][1]);
const nudgeAll = (messages) => JSON.stringify({ decisions: promptOf(messages).learners.map((l) => ({
  ref: l.ref, nudge: true, course_id: l.courses[0].course_id, tone: 'encouraging',
  title: `Pick up ${l.courses[0].course_title}`, body: `You are ${l.courses[0].percent_complete}% through. Next up: ${l.courses[0].next_lesson}.`,
})) });
function summaryOf() {
  env.logs.restore();
  const lines = env.logs.records.filter((r) => r.job === NUDGE_JOB);
  assert.equal(lines.length, 1, 'exactly one summary line');
  return lines[0];
}
const drafts = async () => (await env.store.read('notifications')).filter((n) => n.review_status === 'pending_review');

test('output budget covers a full batch with headroom', () => {
  assert.ok(MAX_OUTPUT_TOKENS >= OUTPUT_TOKENS_PER_ITEM * MODEL_BATCH_SIZE * 1.5);
});

test('flag off: the job does nothing and says why', async () => {
  setup(false);
  const model = fakeModel(nudgeAll);
  await nudgeInactiveLearners(NOW, { model });
  const summary = summaryOf();
  assert.equal(model.calls.length, 0);
  assert.equal((await env.store.read('notifications')).length, 2);
  assert.deepEqual([summary.reason, summary.acted, summary.candidates], ['flag_off', 0, 0]);
  await assert.rejects(approveDraft(IDS.staff, 'ntf_000000000000', NOW), (e) => e.status === 403);
});

test('the scheduled handler routes the job (flag off by default)', async () => {
  setup(false);
  assert.deepEqual(await handler({ job: NUDGE_JOB }, { awsRequestId: 'abc' }), { ok: true });
  assert.equal(summaryOf().reason, 'flag_off');
});

test('drafts reminders from the existing progress functions; drafts stay out of the inbox', async () => {
  setup();
  const model = fakeModel(nudgeAll);
  const result = await nudgeInactiveLearners(NOW, { model });
  const summary = summaryOf();
  assert.deepEqual([summary.reason, summary.acted, summary.candidates], ['completed', 2, 2]);
  const prompt = promptOf(model.calls[0]);
  const lee = prompt.learners[0];
  assert.deepEqual([lee.days_idle, lee.courses[0].percent_complete, lee.courses[0].next_lesson, lee.courses[0].last_lesson], [29, 17, 'Two', 'Two']);
  assert.ok(!JSON.stringify(prompt).match(/Lee|example\.com|Finance|Sales|org_/), 'activity data only');
  const pending = await drafts();
  assert.equal(pending.length, 2);
  const leeDraft = pending.find((n) => n.user_id === IDS.learner);
  assert.deepEqual([leeDraft.applied_by_agent, leeDraft.link, leeDraft.course_id], [true, `/lessons/${IDS.lesson2}`, IDS.cloud]);
  assert.equal((await listNotifications(IDS.learner)).length, 2, 'learner inbox unchanged until approved');
  assert.equal(env.ses.sent.length, 0);
  assert.equal(result.acted, 2);
});

test('a second run inside 7 days finds no candidates (guardrail before the model)', async () => {
  setup();
  await nudgeInactiveLearners(NOW, { model: fakeModel(nudgeAll) });
  env.logs.clear();
  const model = fakeModel(nudgeAll);
  await nudgeInactiveLearners(new Date('2026-11-05T12:00:00Z'), { model });
  assert.equal(model.calls.length, 0);
  assert.equal(summaryOf().reason, 'no_candidates');
});

test('guardrailBlock: 7-day spacing and 3 per idle period', () => {
  const lastActivityAt = '2026-10-01T00:00:00.000Z';
  assert.equal(guardrailBlock({ lastActivityAt, nudgeTimes: [], now: NOW }), null);
  assert.equal(guardrailBlock({ lastActivityAt, nudgeTimes: ['2026-11-01T00:00:00.000Z'], now: NOW }), 'too_soon');
  assert.equal(guardrailBlock({ lastActivityAt, nudgeTimes: ['2026-10-05T00:00:00.000Z', '2026-10-12T00:00:00.000Z', '2026-10-19T00:00:00.000Z'], now: NOW }), 'idle_period_cap');
  assert.equal(guardrailBlock({ lastActivityAt: '2026-10-20T00:00:00.000Z', nudgeTimes: ['2026-10-05T00:00:00.000Z', '2026-10-12T00:00:00.000Z', '2026-10-19T00:00:00.000Z'], now: NOW }), null);
});

test('the cap keeps the most idle learner first, not insertion order', async () => {
  const c = (id, daysIdle, percent) => ({ user: { id }, daysIdle, courses: [{ percent }] });
  assert.deepEqual(orderByRisk([c('a', 10, 90), c('b', 29, 0), c('c', 10, 95)]).map((x) => x.user.id), ['b', 'c', 'a']);
  setup();
  await env.store.update('users', (users) => { users.reverse(); });
  const model = fakeModel(nudgeAll);
  await nudgeInactiveLearners(NOW, { model, maxPerRun: 1 });
  const summary = summaryOf();
  assert.equal(promptOf(model.calls[0]).learners.length, 1);
  assert.equal(promptOf(model.calls[0]).learners[0].days_idle, 29);
  assert.deepEqual([summary.reason, summary.acted, summary.candidates], ['daily_cap', 1, 2]);
  assert.deepEqual((await drafts()).map((n) => n.user_id), [IDS.learner]);
});

test('a truncated reply is a failure, never "no decisions"', async () => {
  setup();
  const model = fakeModel('{"decisions":[{"ref":"L1","nudge":true,"course_id":"crs_0000000000c1","ti', 'max_tokens');
  await nudgeInactiveLearners(NOW, { model });
  const summary = summaryOf();
  assert.deepEqual([summary.reason, summary.acted, summary.candidates], ['model_reply_truncated', 0, 2]);
  assert.equal((await drafts()).length, 0);
});

test('an unparseable reply is reported', async () => {
  setup();
  await nudgeInactiveLearners(NOW, { model: fakeModel('I would rather not.') });
  assert.equal(summaryOf().reason, 'model_reply_unparseable');
});

test('decisions that break a guardrail are dropped in code', async () => {
  setup();
  const reply = JSON.stringify({ decisions: [
    { ref: 'L1', nudge: true, course_id: IDS.data, title: 'Try SQL', body: 'Not your course.' },
    { ref: 'L2', nudge: true, course_id: IDS.data, title: 'Come back', body: 'Get 20% off if you finish this week!' },
  ] });
  await nudgeInactiveLearners(NOW, { model: fakeModel(reply) });
  assert.equal(summaryOf().acted, 0);
  assert.equal((await drafts()).length, 0);
});

test('approveDraft sends through the inbox and email; a learner who came back is withdrawn', async () => {
  setup();
  await nudgeInactiveLearners(NOW, { model: fakeModel(nudgeAll) });
  const pending = await drafts();
  const lee = pending.find((n) => n.user_id === IDS.learner);
  const later = new Date('2026-11-03T15:00:00Z');
  const sent = await approveDraft(IDS.staff, lee.id, later);
  assert.equal(sent.status, 'sent');
  assert.equal(env.ses.sent.length, 1);
  const inbox = await listNotifications(IDS.learner);
  assert.equal(inbox.length, 3);
  const record = (await env.store.read('notifications')).find((n) => n.id === sent.notificationId);
  assert.deepEqual([record.applied_by_agent, record.link, record.approved_by], [true, `/lessons/${IDS.lesson2}`, IDS.staff]);
  await assert.rejects(approveDraft(IDS.staff, lee.id, later), (e) => e.status === 404);
  await env.store.update('progress', (p) => { p.courses.find((c) => c.user_id === OTHER).last_activity_at = '2026-11-03T13:00:00.000Z'; });
  const cy = pending.find((n) => n.user_id === OTHER);
  assert.equal((await approveDraft(IDS.staff, cy.id, later)).status, 'withdrawn');
  env.logs.restore();
  assert.equal(env.ses.sent.length, 1);
});

test('oversight: statuses derived from existing records', async () => {
  assert.equal(GA_OVERSIGHT, 'ga-oversight');
  const records = [{ started_at: '2026-10-01T10:00:00.000Z', completed_at: '2026-10-01T10:12:00.000Z' }, { started_at: '2026-11-02T09:00:00.000Z', completed_at: null }];
  const m = deriveMessage({ id: 'ntf_000000000001', title: 't', body: 'b', link: '/lessons/x', created_at: '2026-11-01T08:00:00.000Z', read_at: null }, records);
  assert.equal(m.cameBackAt, '2026-11-02T09:00:00.000Z');
  const base = { sentAt: '2026-11-01T08:00:00.000Z', openedAt: null, cameBackAt: null };
  assert.equal(personStatus([base], NOW), 'No response yet');
  assert.equal(personStatus([{ ...base, sentAt: '2026-11-03T08:00:00.000Z' }], NOW), 'Sent');
  assert.equal(personStatus([{ ...base, openedAt: '2026-11-01T09:00:00.000Z' }], NOW), 'Opened');
  assert.equal(personStatus([base, { ...base, cameBackAt: '2026-11-02T09:00:00.000Z' }], NOW), 'Came back');
  const msgs = [{ ...base, openedAt: '2026-11-01T09:00:00.000Z', cameBackAt: '2026-11-02T09:00:00.000Z' }, { ...base, openedAt: '2026-11-02T09:00:00.000Z' }, base];
  assert.deepEqual(rates(msgs), { sent: 3, opened: 2, cameBack: 1, openedPct: 67, cameBackPct: 50 });
  assert.deepEqual(dailySeries(msgs, '2026-11-01', '2026-11-02'), [
    { date: '2026-11-01', sent: 3, opened: 1, cameBack: 0 },
    { date: '2026-11-02', sent: 0, opened: 1, cameBack: 1 },
  ]);

  setup();
  await env.store.update('notifications', (all) => {
    all.push({ id: 'ntf_00000000aa01', user_id: IDS.learner, type: 'staff_message', title: 'Back to Cloud', body: 'b', link: `/lessons/${IDS.lesson2}`, created_at: '2026-10-04T08:00:00.000Z', read_at: '2026-10-04T09:00:00.000Z', applied_by_agent: true });
    all.push({ id: 'ntf_00000000aa02', user_id: OTHER, type: 'staff_message', title: 'Draft', body: 'b', link: `/lessons/${IDS.dataLesson}`, created_at: '2026-10-06T08:00:00.000Z', read_at: null, applied_by_agent: true, review_status: 'pending_review', drafted_at: '2026-10-06T08:00:00.000Z' });
  });
  const view = await getAgentOversight(NOW, { from: '2026-10-01', to: '2026-10-07' });
  assert.deepEqual(view.people.map((p) => [p.name, p.status, p.messages.length]), [['Lee Learner', 'Came back', 1]]);
  assert.equal(view.people[0].messages[0].cameBackAt, '2026-10-05T10:00:00.000Z');
  assert.deepEqual([view.stats.sent, view.stats.opened, view.stats.cameBack], [1, 1, 1]);
  assert.equal(view.daily.length, 7);
  assert.deepEqual([view.daily[3].sent, view.daily[3].opened, view.daily[4].cameBack], [1, 1, 1]);
  assert.deepEqual(view.pending.map((p) => p.name), ['Cy Recent']);
  await assert.rejects(getAgentOversight(NOW, { from: '2026-12-01', to: '2026-10-01' }), (e) => e.status === 400);
});