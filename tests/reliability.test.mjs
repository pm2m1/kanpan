// Phase 1 reliability regressions: scheduling failures, the sweeper, early
// firing, duplicate deliveries, duplicate acknowledgements, revocation, the
// production Scheduler wiring in the SAM template, and log hygiene.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createService, HttpError } from '../backend/src/core.mjs';
import { createMemStore } from '../backend/src/mem-store.mjs';
import { configFromEnv, createAwsScheduler, scheduleName, SCHEDULER_ENV } from '../backend/src/aws.mjs';
import { jsonLogger } from '../backend/src/http.mjs';
import { parseYaml, findCycle, refsOf } from './helpers/cfn-yaml.mjs';

const T0 = Date.UTC(2026, 11, 19, 23, 40);
const MIN = 60000;

function setup({ store = createMemStore(), failing = () => false } = {}) {
  let now = T0;
  const scheduled = [], logs = [], slept = [];
  const scheduler = {
    async schedule(s) { if (failing(s)) throw Object.assign(new Error('boom'), { name: 'ThrottlingException' }); scheduled.push(s); },
    async cancel() {}
  };
  const svc = createService({ store, scheduler, clock: () => now, log: (...a) => logs.push(a), sleep: async ms => { slept.push(ms); now += ms; } });
  return { svc, store, scheduled, logs, slept, plus: ms => { now += ms; }, at: ms => { now = ms; }, now: () => now };
}
const types = tl => tl.events.map(e => e.type);

test('a failed schedule is durable: sweep entry + visible degraded state, and the sweeper records the overdue event with nobody opening a page', async () => {
  let fail = true;
  const ctx = setup({ failing: () => fail });
  const s = await ctx.svc.startSession({ intervalMin: 2 });
  assert.equal(s.scheduled, false);
  assert.equal(s.monitoring.deadline, 'degraded');
  const sweep = ctx.store._items('SWEEP');
  assert.equal(sweep.length, 1);
  assert.equal(sweep[0].kind, 'deadline');
  assert.equal(sweep[0].at, s.deadline);
  // Before the deadline the sweeper only retries scheduling (still failing).
  ctx.plus(30000);
  assert.deepEqual((await ctx.svc.sweep()).results, ['still_failing']);
  // Deadline passes. No timeline read happens. The sweeper records it.
  ctx.plus(2 * MIN);
  assert.deepEqual((await ctx.svc.sweep()).results, ['recorded']);
  assert.equal(ctx.store._items('SWEEP').length, 0, 'sweep entry removed once handled');
  const ev = ctx.store._dump(s.sessionId).events;
  const overdue = ev.filter(e => e.type === 'overdue');
  assert.equal(overdue.length, 1);
  assert.equal(overdue[0].source, 'sweeper', 'never presented as scheduler evidence');
  assert.ok(ev.some(e => e.type === 'monitoring_degraded') && ev.some(e => e.type === 'monitoring_restored'));
  // Running the sweeper again does nothing.
  assert.deepEqual((await ctx.svc.sweep()).results, []);
  fail = false;
});

test('the sweeper restores a real schedule when the Scheduler recovers before the deadline', async () => {
  let fail = true;
  const ctx = setup({ failing: () => fail });
  const s = await ctx.svc.startSession({ intervalMin: 10 });
  fail = false;
  ctx.plus(MIN);
  assert.deepEqual((await ctx.svc.sweep()).results, ['rescheduled']);
  assert.equal(ctx.scheduled.length, 1);
  assert.equal(ctx.scheduled[0].at, s.deadline);
  const tl = await ctx.svc.timeline(s.sessionId, s.contactToken);
  assert.equal(tl.monitoring.deadline, 'scheduled');
});

test('a worker fired a few seconds early waits in-process and records exactly once', async () => {
  const ctx = setup();
  const s = await ctx.svc.startSession({ intervalMin: 2 });
  ctx.at(s.deadline - 3000);
  assert.equal(await ctx.svc.deadlineFired({ sessionId: s.sessionId, ver: 1 }), 'recorded_after_wait');
  assert.equal(ctx.slept.length, 1);
  assert.ok(ctx.slept[0] <= 3001);
  assert.equal(ctx.scheduled.length, 1, 'no extra schedule needed');
  assert.equal(await ctx.svc.deadlineFired({ sessionId: s.sessionId, ver: 1 }), 'already');
});

test('an early fire that cannot reschedule leaves a sweep entry instead of silence', async () => {
  let fail = false;
  const ctx = setup({ failing: () => fail });
  const s = await ctx.svc.startSession({ intervalMin: 5 });
  ctx.plus(MIN);
  fail = true;
  assert.equal(await ctx.svc.deadlineFired({ sessionId: s.sessionId, ver: 1 }), 'early_degraded');
  assert.equal(ctx.store._items('SWEEP').length, 1);
});

test('duplicate Scheduler deliveries and simultaneous workers record one overdue event', async () => {
  for (let i = 0; i < 20; i++) {
    const store = createMemStore({ beforeCommit: () => new Promise(r => setTimeout(r, Math.random() * 2)) });
    const ctx = setup({ store });
    const s = await ctx.svc.startSession({ intervalMin: 2 });
    ctx.plus(2 * MIN + 2000);
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => ctx.svc.timerFired({ sessionId: s.sessionId, ver: 1 })));
    assert.equal(results.filter(r => r === 'recorded').length, 1, `run ${i}: ${results}`);
    assert.equal(ctx.store._dump(s.sessionId).events.filter(e => e.type === 'overdue').length, 1);
  }
});

test('a stale scheduled job after a newer check-in does nothing', async () => {
  const ctx = setup();
  const s = await ctx.svc.startSession({ intervalMin: 2 });
  ctx.plus(MIN);
  await ctx.svc.checkIn(s.sessionId, s.riderToken, { key: 'fresh-key-1' });
  ctx.plus(2 * MIN);
  assert.equal(await ctx.svc.timerFired({ sessionId: s.sessionId, ver: 1 }), 'stale');
  assert.equal(ctx.store._dump(s.sessionId).events.filter(e => e.type === 'overdue').length, 0);
});

test('a retried (duplicate) check-in reports the real tracking state, never a reset', async () => {
  const ok = setup();
  const s = await ok.svc.startSession({ intervalMin: 5 });
  const first = await ok.svc.checkIn(s.sessionId, s.riderToken, { key: 'dup-track-1' });
  assert.equal(first.scheduled, true);
  const again = await ok.svc.checkIn(s.sessionId, s.riderToken, { key: 'dup-track-1' });
  assert.equal(again.status, 'duplicate');
  assert.equal(again.scheduled, true, 'a lost reply must not turn into "tracking unconfirmed"');
  assert.equal(again.deadline, first.deadline);

  let fail = false;
  const bad = setup({ failing: () => fail });
  const s2 = await bad.svc.startSession({ intervalMin: 5 });
  fail = true;
  const r = await bad.svc.checkIn(s2.sessionId, s2.riderToken, { key: 'dup-track-2' });
  assert.equal(r.status, 'recorded');
  assert.equal(r.scheduled, false);
  const d = await bad.svc.checkIn(s2.sessionId, s2.riderToken, { key: 'dup-track-2' });
  assert.equal(d.scheduled, false, 'and a degraded state is not hidden either');
  assert.equal(d.monitoring.deadline, 'degraded');
});

test('legacy and kinded timer payloads; unknown kinds are rejected', async () => {
  const ctx = setup();
  const s = await ctx.svc.startSession({ intervalMin: 2 });
  ctx.plus(3 * MIN);
  assert.equal(await ctx.svc.timerFired({ kind: 'deadline', sessionId: s.sessionId, ver: 1 }), 'recorded');
  assert.equal(await ctx.svc.timerFired({ kind: 'rm -rf', sessionId: s.sessionId, ver: 1 }), 'invalid');
  assert.equal(await ctx.svc.timerFired({ kind: 'escalate', sessionId: s.sessionId, ver: 1 }), 'unhandled');
});

test('the rider can revoke a contact link; the contact then sees the same 404 as a wrong token', async () => {
  const ctx = setup();
  const s = await ctx.svc.startSession({ intervalMin: 5, contact2Label: 'Ravi' });
  assert.ok(s.contact2Token);
  assert.equal((await ctx.svc.timeline(s.sessionId, s.contact2Token)).role, 'contact2');
  await assert.rejects(ctx.svc.revokeLink(s.sessionId, s.contactToken, { role: 'contact2' }), e => e.status === 403);
  await ctx.svc.revokeLink(s.sessionId, s.riderToken, { role: 'contact2' });
  await assert.rejects(ctx.svc.timeline(s.sessionId, s.contact2Token), e => e instanceof HttpError && e.status === 404);
  assert.equal((await ctx.svc.timeline(s.sessionId, s.contactToken)).role, 'contact', 'other links unaffected');
  assert.ok(types(await ctx.svc.timeline(s.sessionId, s.riderToken)).includes('link_revoked'));
});

test('self-reported feeling is optional, validated, and kept with the receipt', async () => {
  const ctx = setup();
  const s = await ctx.svc.startSession({ intervalMin: 5 });
  await assert.rejects(ctx.svc.checkIn(s.sessionId, s.riderToken, { key: 'feel-key-1', feel: 'freezing!!' }), e => e.status === 400);
  const r = await ctx.svc.checkIn(s.sessionId, s.riderToken, { key: 'feel-key-2', feel: 'very_cold' });
  assert.equal(r.receipt.feel, 'very_cold');
  const tl = await ctx.svc.timeline(s.sessionId, s.contactToken);
  assert.equal(tl.events.find(e => e.type === 'received').feel, 'very_cold');
});

test('production Scheduler adapter: names per kind, DLQ attached, legacy deadline payload', async () => {
  const sent = [];
  class C { constructor(i) { this.input = i; } }
  const s = createAwsScheduler({ client: { send: async c => sent.push(c.input) }, commands: { CreateScheduleCommand: C, DeleteScheduleCommand: C }, group: 'g', targetArn: 'arn:worker', roleArn: 'arn:role', dlqArn: 'arn:dlq' });
  await s.schedule({ sessionId: 'A'.repeat(16), ver: 3, at: Date.UTC(2026, 0, 1) });
  await s.schedule({ kind: 'escalate', sessionId: 'A'.repeat(16), ver: 3, at: Date.UTC(2026, 0, 1) });
  await s.schedule({ kind: 'heartbeat', sessionId: 'A'.repeat(32), ver: 99999, at: Date.UTC(2026, 0, 1) });
  assert.equal(sent[0].Name, 'kp-' + 'A'.repeat(16) + '-3');
  assert.deepEqual(JSON.parse(sent[0].Target.Input), { sessionId: 'A'.repeat(16), ver: 3 });
  assert.deepEqual(JSON.parse(sent[1].Target.Input), { kind: 'escalate', sessionId: 'A'.repeat(16), ver: 3 });
  assert.notEqual(sent[0].Name, sent[1].Name);
  assert.ok(sent.every(x => x.Name.length <= 64 && /^[0-9A-Za-z_.-]+$/.test(x.Name)));
  assert.ok(sent.every(x => x.Target.DeadLetterConfig.Arn === 'arn:dlq' && x.Target.RoleArn === 'arn:role'));
  assert.equal(scheduleName('x'.repeat(16), 1, 'heartbeat'), 'kp-' + 'x'.repeat(16) + '-h1');
});

test('configFromEnv fails loudly when a function lacks Scheduler configuration', () => {
  assert.throws(() => configFromEnv({ TABLE_NAME: 't' }), /SCHEDULE_GROUP.*WORKER_FUNCTION_ARN.*SCHEDULER_ROLE_ARN/);
  const c = configFromEnv({ TABLE_NAME: 't', SCHEDULE_GROUP: 'g', DEADLINE_FUNCTION_ARN: 'arn:old', SCHEDULER_ROLE_ARN: 'arn:r' });
  assert.equal(c.targetArn, 'arn:old', 'legacy variable still accepted');
});

test('SAM template: every function that creates schedules has the env, PassRole and scope it needs, with no dependency cycle', () => {
  const t = parseYaml(readFileSync(new URL('../backend/template.yaml', import.meta.url), 'utf8'));
  const env = t.Globals.Function.Environment.Variables;
  for (const k of SCHEDULER_ENV) assert.ok(k in env, `Globals env has ${k}`);
  // Worker ARN is built from the worker's fixed name, not a reference to it.
  assert.ok(!refsOf(env.WORKER_FUNCTION_ARN).has('DeadlineFunction'));
  const workerName = t.Resources.DeadlineFunction.Properties.FunctionName['!Sub'];
  assert.equal(workerName, '${AWS::StackName}-worker');
  assert.ok(env.WORKER_FUNCTION_ARN['!Sub'].endsWith(':function:' + workerName));
  for (const fn of ['ApiFunction', 'DeadlineFunction']) {
    const pol = JSON.stringify(t.Resources[fn].Properties.Policies);
    assert.match(pol, /scheduler:CreateSchedule/, `${fn} may create schedules`);
    assert.match(pol, /iam:PassRole/, `${fn} may pass the Scheduler role`);
    assert.match(pol, /iam:PassedToService/, `${fn} PassRole is limited to Scheduler`);
    assert.match(pol, /schedule\/\$\{AWS::StackName\}-deadlines\/\*/, `${fn} scheduler scope is this stack's group`);
    assert.ok(!t.Resources[fn].Properties.ReservedConcurrentExecutions, 'no reserved concurrency: account limit is 10');
  }
  const role = t.Resources.SchedulerRole.Properties;
  assert.ok(!refsOf(role).has('DeadlineFunction'), 'Scheduler role does not reference the worker resource');
  assert.match(JSON.stringify(role.Policies), /function:\$\{AWS::StackName\}-worker/);
  assert.match(JSON.stringify(role.AssumeRolePolicyDocument), /aws:SourceAccount/);
  assert.equal(findCycle(t), null);
  assert.equal(t.Resources.SweepSchedule.Properties.Target.Input, '{"kind":"sweep"}');
  assert.ok(t.Resources.ScheduleDLQ && t.Resources.ScheduleDLQAlarm);
  assert.equal(t.Resources.Table.Properties.TimeToLiveSpecification.Enabled, true);
  for (const lg of ['ApiLogs', 'DeadlineLogs']) assert.deepEqual(t.Resources[lg].Properties.RetentionInDays, { '!Ref': 'LogRetentionDays' });
  assert.ok(!/\b\d{12}\b/.test(readFileSync(new URL('../backend/template.yaml', import.meta.url), 'utf8')), 'no hard-coded account id');
});

test('the cycle detector itself finds a cycle when one exists', () => {
  const t = { Resources: { A: { Properties: { x: { '!GetAtt': 'B.Arn' } } }, B: { Properties: { y: { '!Sub': '${A}' } } } } };
  assert.deepEqual(findCycle(t), ['A', 'B', 'A']);
});

test('structured logs drop secret-looking fields and shorten session ids', () => {
  const lines = [];
  const log = jsonLogger({ fn: 't' }, l => lines.push(l));
  log('info', 'x', { sid: 'ABCDEFGHIJKLMNOP', riderToken: 'secret-1', authorization: 'Bearer z', endpoint: 'https://push.example/abc', email: 'a@b.c', ok: 1 });
  const o = JSON.parse(lines[0]);
  assert.equal(o.sid, 'ABCDEF');
  assert.equal(o.ok, 1);
  for (const k of ['riderToken', 'authorization', 'endpoint', 'email']) assert.ok(!(k in o), k);
});
