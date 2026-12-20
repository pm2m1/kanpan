import test from 'node:test';
import assert from 'node:assert/strict';
import { createService, ConflictError, DuplicateKeyError, HttpError, hashToken } from '../backend/src/core.mjs';
import { createMemStore } from '../backend/src/mem-store.mjs';
import { createDdbStore } from '../backend/src/ddb-store.mjs';
import { handleHttp } from '../backend/src/http.mjs';
import { atExpression, scheduleName, createAwsScheduler } from '../backend/src/aws.mjs';
import { startLocal } from '../backend/local/server.mjs';

const T0 = Date.UTC(2026, 11, 19, 23, 40); // 05:10 IST
const MIN = 60000;

function setup({ store = createMemStore(), schedulerFails = false } = {}) {
  let now = T0;
  const scheduled = [];
  const cancelled = [];
  const logs = [];
  const scheduler = {
    async schedule(s) { if (schedulerFails) throw Object.assign(new Error('boom'), { name: 'ThrottlingException' }); scheduled.push(s); },
    async cancel(s) { cancelled.push(s); }
  };
  const svc = createService({ store, scheduler, clock: () => now, log: (...a) => logs.push(a) });
  return { svc, store, scheduled, cancelled, logs, at: ms => { now = ms; }, plus: ms => { now += ms; }, now: () => now };
}

async function started(ctx, intervalMin = 2) {
  const s = await ctx.svc.startSession({ riderLabel: 'Arjun', contactLabel: 'Meera', intervalMin });
  return s;
}
const types = tl => tl.events.map(e => e.type);
const rejects = (p, status) => assert.rejects(p, e => e instanceof HttpError && e.status === status);

test('start: tokens are returned once and stored only as hashes', async () => {
  const ctx = setup();
  const s = await started(ctx);
  const dump = ctx.store._dump(s.sessionId);
  assert.equal(dump.meta.riderHash, hashToken(s.riderToken));
  assert.ok(!JSON.stringify(dump).includes(s.riderToken));
  assert.ok(!JSON.stringify(dump).includes(s.contactToken));
  assert.equal(s.deadline, T0 + 2 * MIN);
  assert.deepEqual(ctx.scheduled, [{ kind: 'deadline', sessionId: s.sessionId, ver: 1, at: T0 + 2 * MIN }]);
  const tl = await ctx.svc.timeline(s.sessionId, s.contactToken);
  assert.equal(tl.role, 'contact');
  assert.equal(tl.state, 'ok');
  assert.deepEqual(types(tl), ['started']);
});

test('check-in moves the server deadline from server time, and a retry returns the original receipt', async () => {
  const ctx = setup();
  const s = await started(ctx);
  ctx.plus(30000);
  const a = await ctx.svc.checkIn(s.sessionId, s.riderToken, { key: 'key-0001', tappedAt: T0 + 25000 });
  assert.equal(a.status, 'recorded');
  assert.equal(a.receipt.receivedAt, T0 + 30000);
  assert.equal(a.receipt.tappedAt, T0 + 25000);
  assert.equal(a.deadline, T0 + 30000 + 2 * MIN);
  ctx.plus(5000); // the reply was lost; the phone tries again
  const b = await ctx.svc.checkIn(s.sessionId, s.riderToken, { key: 'key-0001', tappedAt: T0 + 25000 });
  assert.equal(b.status, 'duplicate');
  assert.equal(b.receipt.receivedAt, T0 + 30000, 'original receipt time');
  const tl = await ctx.svc.timeline(s.sessionId, s.contactToken);
  assert.deepEqual(types(tl), ['started', 'received']);
  assert.deepEqual(ctx.cancelled, [{ kind: 'deadline', sessionId: s.sessionId, ver: 1 }], 'old deadline schedule cancelled');
});

test('concurrent duplicate requests with one key create exactly one receipt', async () => {
  const ctx = setup();
  const s = await started(ctx);
  const results = await Promise.all(Array.from({ length: 6 }, () => ctx.svc.checkIn(s.sessionId, s.riderToken, { key: 'same-key-1' })));
  assert.equal(results.filter(r => r.status === 'recorded').length, 1);
  assert.ok(results.every(r => r.receipt.receivedAt === results[0].receipt.receivedAt));
  const tl = await ctx.svc.timeline(s.sessionId, s.riderToken);
  assert.equal(tl.events.filter(e => e.type === 'received').length, 1);
});

test('concurrent check-ins with different keys are all kept, in order, with one deadline chain', async () => {
  const ctx = setup();
  const s = await started(ctx);
  await Promise.all(['k-aaaaaaa1', 'k-aaaaaaa2', 'k-aaaaaaa3'].map(key => ctx.svc.checkIn(s.sessionId, s.riderToken, { key })));
  const dump = ctx.store._dump(s.sessionId);
  assert.equal(dump.keys.length, 3);
  assert.equal(dump.meta.deadlineVer, 4);
  assert.equal(dump.events.filter(e => e.type === 'received').length, 3);
});

test('the deadline worker records one overdue event; repeats and stale versions do nothing', async () => {
  const ctx = setup();
  const s = await started(ctx);
  ctx.plus(2 * MIN + 1000);
  assert.equal(await ctx.svc.deadlineFired({ sessionId: s.sessionId, ver: 1 }), 'recorded');
  assert.equal(await ctx.svc.deadlineFired({ sessionId: s.sessionId, ver: 1 }), 'already');
  assert.equal(await ctx.svc.deadlineFired({ sessionId: s.sessionId, ver: 7 }), 'stale');
  assert.equal(await ctx.svc.deadlineFired({ sessionId: 'nope', ver: 1 }), 'gone');
  assert.equal(await ctx.svc.deadlineFired({}), 'invalid');
  const tl = await ctx.svc.timeline(s.sessionId, s.contactToken);
  assert.equal(tl.state, 'overdue');
  assert.deepEqual(types(tl), ['started', 'overdue']);
  assert.equal(tl.events[1].at, s.deadline, 'overdue is stamped at the deadline, not when the worker ran');
});

test('a worker that fires early does not record anything and reschedules', async () => {
  const ctx = setup();
  const s = await started(ctx);
  ctx.plus(MIN);
  // A minute early is beyond the in-function wait, so a fresh schedule is created.
  assert.equal(await ctx.svc.deadlineFired({ sessionId: s.sessionId, ver: 1 }), 'early_rescheduled');
  assert.equal(ctx.scheduled.length, 2);
  assert.deepEqual(types(await ctx.svc.timeline(s.sessionId, s.contactToken)), ['started']);
});

for (const order of ['worker-then-late-receipt', 'late-receipt-then-worker']) {
  test(`deadline race, ${order}: one overdue event, one late receipt, same history`, async () => {
    const ctx = setup();
    const s = await started(ctx);
    ctx.plus(2 * MIN + 90000); // deadline passed 90 s ago
    const late = () => ctx.svc.checkIn(s.sessionId, s.riderToken, { key: 'late-key-1', tappedAt: T0 + 60000 });
    const worker = () => ctx.svc.deadlineFired({ sessionId: s.sessionId, ver: 1 });
    let w;
    if (order === 'worker-then-late-receipt') { w = await worker(); await late(); } else { await late(); w = await worker(); }
    assert.equal(w, order === 'worker-then-late-receipt' ? 'recorded' : 'stale');
    const tl = await ctx.svc.timeline(s.sessionId, s.contactToken);
    assert.deepEqual(types(tl), ['started', 'overdue', 'received']);
    assert.equal(tl.events[1].at, s.deadline);
    assert.equal(tl.events[2].late, true);
    assert.equal(tl.events[2].tappedAt, T0 + 60000, 'the phone-reported tap time is kept');
    assert.equal(tl.state, 'ok', 'a late receipt starts a new interval');
  });
}

test('deadline race under concurrency: 40 random interleavings never duplicate or lose the overdue event', async () => {
  for (let i = 0; i < 40; i++) {
    // Random delays inside commit shuffle who wins.
    const store = createMemStore({ beforeCommit: () => new Promise(r => setTimeout(r, Math.random() * 3)) });
    const ctx = setup({ store });
    const s = await started(ctx);
    ctx.plus(2 * MIN + 5000);
    await Promise.all([
      ctx.svc.deadlineFired({ sessionId: s.sessionId, ver: 1 }),
      ctx.svc.checkIn(s.sessionId, s.riderToken, { key: 'race-key-' + i }),
      ctx.svc.timeline(s.sessionId, s.contactToken), // read-repair joins the race
      ctx.svc.checkIn(s.sessionId, s.riderToken, { key: 'race-key-' + i }) // duplicate retry
    ]);
    const ev = ctx.store._dump(s.sessionId).events;
    assert.equal(ev.filter(e => e.type === 'overdue').length, 1, `run ${i}: one overdue`);
    assert.equal(ev.filter(e => e.type === 'received').length, 1, `run ${i}: one receipt`);
    assert.equal(ev.find(e => e.type === 'received').late, true);
  }
});

test('read-repair records the overdue event even if the scheduler never fired', async () => {
  const ctx = setup({ schedulerFails: true });
  const s = await started(ctx);
  assert.ok(ctx.logs.some(l => l[1] === 'schedule_failed'), 'failure is logged');
  ctx.plus(3 * MIN);
  const tl = await ctx.svc.timeline(s.sessionId, s.contactToken);
  assert.equal(tl.repaired, 'recorded');
  // The scheduling failure is durable and visible, and the overdue event says
  // it came from read-repair, never from the scheduler.
  assert.deepEqual(types(tl), ['started', 'monitoring_degraded', 'overdue']);
  assert.equal(tl.events.find(e => e.type === 'overdue').source, 'read');
  assert.equal(tl.monitoring.deadline, 'degraded');
  const again = await ctx.svc.timeline(s.sessionId, s.contactToken);
  assert.equal(again.repaired, null);
  assert.equal(again.events.length, 3);
});

test('authorization: wrong or missing tokens look like a missing session; contacts cannot check in or end', async () => {
  const ctx = setup();
  const s = await started(ctx);
  await rejects(ctx.svc.timeline(s.sessionId, 'x'.repeat(32)), 404);
  await rejects(ctx.svc.timeline(s.sessionId, null), 404);
  await rejects(ctx.svc.timeline('../../etc', s.riderToken), 404);
  await rejects(ctx.svc.timeline('A'.repeat(16), s.riderToken), 404);
  await rejects(ctx.svc.checkIn(s.sessionId, s.contactToken, { key: 'contact-key' }), 403);
  await rejects(ctx.svc.endSession(s.sessionId, s.contactToken), 403);
  const other = await started(ctx);
  await rejects(ctx.svc.timeline(s.sessionId, other.contactToken), 404, 'a token for another session does not work');
});

test('expired sessions refuse every request', async () => {
  const ctx = setup();
  const s = await started(ctx);
  ctx.plus(16 * 3600000 + 1);
  await rejects(ctx.svc.timeline(s.sessionId, s.contactToken), 410);
  await rejects(ctx.svc.checkIn(s.sessionId, s.riderToken, { key: 'too-late-1' }), 410);
  const dump = ctx.store._dump(s.sessionId);
  assert.ok(dump.meta.ttl * 1000 > dump.meta.expiresAt, 'DynamoDB TTL is set after expiry');
});

test('phone clock is never trusted: future or pre-shift tap times are dropped, deadlines use server time', async () => {
  const ctx = setup();
  const s = await started(ctx);
  ctx.plus(10000);
  const ahead = await ctx.svc.checkIn(s.sessionId, s.riderToken, { key: 'clock-ahd1', tappedAt: T0 + 3600000 });
  assert.equal(ahead.receipt.tappedAt, null);
  assert.equal(ahead.receipt.phoneClock, 'ahead');
  assert.equal(ahead.deadline, T0 + 10000 + 2 * MIN);
  const behind = await ctx.svc.checkIn(s.sessionId, s.riderToken, { key: 'clock-bhd1', tappedAt: T0 - 86400000 });
  assert.equal(behind.receipt.phoneClock, 'behind');
  await rejects(ctx.svc.checkIn(s.sessionId, s.riderToken, { key: 'clock-bad1', tappedAt: 'yesterday' }), 400);
});

test('input validation', async () => {
  const ctx = setup();
  await rejects(ctx.svc.startSession({ intervalMin: 0 }), 400);
  await rejects(ctx.svc.startSession({ intervalMin: 2.5 }), 400);
  await rejects(ctx.svc.startSession({ intervalMin: 121 }), 400);
  await rejects(ctx.svc.startSession({ intervalMin: 30, riderLabel: 'x'.repeat(25) }), 400);
  await rejects(ctx.svc.startSession({ intervalMin: 30, riderLabel: { a: 1 } }), 400);
  const s = await ctx.svc.startSession({ intervalMin: 30, riderLabel: '  <b>Ravi</b>\u0007 ', contactLabel: '' });
  assert.equal(s.riderLabel, 'bRavi/b');
  assert.equal(s.contactLabel, 'Contact');
  for (const key of [undefined, 'short', 'has space!', 'x'.repeat(65), 42]) {
    await rejects(ctx.svc.checkIn(s.sessionId, s.riderToken, { key }), 400);
  }
});

test('ending a shift: later check-ins are refused, the worker stops, retries of old keys still get their receipt', async () => {
  const ctx = setup();
  const s = await started(ctx);
  await ctx.svc.checkIn(s.sessionId, s.riderToken, { key: 'before-end' });
  const end = await ctx.svc.endSession(s.sessionId, s.riderToken);
  assert.equal((await ctx.svc.endSession(s.sessionId, s.riderToken)).endedAt, end.endedAt, 'idempotent');
  await rejects(ctx.svc.checkIn(s.sessionId, s.riderToken, { key: 'after-end1' }), 409);
  assert.equal((await ctx.svc.checkIn(s.sessionId, s.riderToken, { key: 'before-end' })).status, 'duplicate');
  ctx.plus(10 * MIN);
  assert.equal(await ctx.svc.deadlineFired({ sessionId: s.sessionId, ver: 2 }), 'ended');
  const tl = await ctx.svc.timeline(s.sessionId, s.contactToken);
  assert.equal(tl.state, 'ended');
  assert.deepEqual(types(tl), ['started', 'received', 'ended']);
});

test('HTTP layer: routes, status codes, body limits, and no token ever reaches the logs', async () => {
  const ctx = setup();
  const lines = [];
  const log = (...a) => lines.push(JSON.stringify(a));
  const call = (method, path, body, token) => handleHttp({
    requestContext: { http: { method } }, rawPath: path,
    headers: token ? { authorization: 'Bearer ' + token } : {},
    body: body == null ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
  }, ctx.svc, log);
  const st = await call('POST', '/sessions', { intervalMin: 2 });
  assert.equal(st.statusCode, 201);
  assert.equal(st.headers['cache-control'], 'no-store');
  const s = JSON.parse(st.body);
  assert.equal((await call('POST', `/sessions/${s.sessionId}/checkins`, { key: 'http-key-1' }, s.riderToken)).statusCode, 201);
  assert.equal((await call('POST', `/sessions/${s.sessionId}/checkins`, { key: 'http-key-1' }, s.riderToken)).statusCode, 200);
  assert.equal((await call('GET', `/sessions/${s.sessionId}`, null, s.contactToken)).statusCode, 200);
  assert.equal((await call('GET', `/sessions/${s.sessionId}`, null, null)).statusCode, 404);
  assert.equal((await call('POST', '/sessions', 'not json')).statusCode, 400);
  assert.equal((await call('POST', '/sessions', '[1]')).statusCode, 400);
  assert.equal((await call('POST', '/sessions', JSON.stringify({ intervalMin: 2, pad: 'x'.repeat(3000) }))).statusCode, 413);
  assert.equal((await call('DELETE', '/sessions')).statusCode, 404);
  assert.equal((await call('GET', '/health')).statusCode, 200);
  const all = lines.join('\n');
  assert.ok(!all.includes(s.riderToken) && !all.includes(s.contactToken), 'tokens never logged');
});

test('HTTP layer: unexpected errors become a 500 without internals', async () => {
  const broken = { startSession: async () => { throw new Error('secret table name xyz'); } };
  const res = await handleHttp({ requestContext: { http: { method: 'POST' } }, rawPath: '/sessions', body: '{}' }, broken);
  assert.equal(res.statusCode, 500);
  assert.ok(!res.body.includes('xyz'));
});

test('DynamoDB store: transaction shape and cancellation mapping', async () => {
  const sent = [];
  let fail = null;
  class Cmd { constructor(input) { this.input = input; this.kind = this.constructor.name; } }
  const commands = { GetCommand: class GetCommand extends Cmd {}, PutCommand: class PutCommand extends Cmd {}, QueryCommand: class QueryCommand extends Cmd {}, TransactWriteCommand: class TransactWriteCommand extends Cmd {} };
  const client = { async send(c) { sent.push(c); if (fail) { const f = fail; fail = null; throw f; } return {}; } };
  const store = createDdbStore({ client, table: 'T', commands });
  await store.commit('sid', { deadlineVer: 3, overdueVer: 2 }, { deadline: 9, deadlineVer: 4 }, { key: 'k', item: { receivedAt: 1 } }, [{ sk: 'E#1#3R#k', type: 'received' }], 123);
  const tx = sent[0].input.TransactItems;
  assert.equal(sent[0].kind, 'TransactWriteCommand');
  assert.equal(tx[0].Update.ConditionExpression, 'deadlineVer = :dv AND overdueVer = :ov');
  assert.equal(tx[0].Update.ExpressionAttributeValues[':dv'], 3);
  assert.equal(tx[1].Put.Item.sk, 'K#k');
  assert.equal(tx[1].Put.ConditionExpression, 'attribute_not_exists(pk)');
  assert.equal(tx[2].Put.Item.ttl, 123);
  fail = Object.assign(new Error(), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }, { Code: 'None' }] });
  await assert.rejects(store.commit('sid', { deadlineVer: 1, overdueVer: 0 }, {}, { key: 'k', item: {} }, [], 1), DuplicateKeyError);
  fail = Object.assign(new Error(), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }] });
  await assert.rejects(store.commit('sid', { deadlineVer: 1, overdueVer: 0 }, {}, { key: 'k', item: {} }, [], 1), ConflictError);
  fail = Object.assign(new Error(), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'TransactionConflict' }] });
  await assert.rejects(store.commit('sid', { deadlineVer: 1, overdueVer: 0 }, {}, null, [], 1), ConflictError);
  fail = Object.assign(new Error('net'), { name: 'NetworkingError' });
  await assert.rejects(store.commit('sid', { deadlineVer: 1, overdueVer: 0 }, {}, null, [], 1), /net/);
});

test('Scheduler: one-time UTC expression one second after the deadline, named per version', async () => {
  assert.equal(atExpression(Date.UTC(2026, 11, 19, 23, 50, 0, 0)), 'at(2026-12-19T23:50:01)');
  assert.equal(atExpression(Date.UTC(2026, 11, 19, 23, 50, 0, 300)), 'at(2026-12-19T23:50:02)');
  assert.ok(scheduleName('A'.repeat(16), 999).length <= 64);
  const sent = [];
  class C { constructor(i) { this.input = i; } }
  const s = createAwsScheduler({ client: { send: async c => { sent.push(c.input); if (c.input.Name === 'kp-gone-1' && !c.input.Target) throw Object.assign(new Error(), { name: 'ResourceNotFoundException' }); } }, commands: { CreateScheduleCommand: C, DeleteScheduleCommand: C }, group: 'g', targetArn: 'arn:fn', roleArn: 'arn:role' });
  await s.schedule({ sessionId: 'abc', ver: 2, at: Date.UTC(2026, 0, 1) });
  assert.equal(sent[0].ActionAfterCompletion, 'DELETE');
  assert.equal(sent[0].FlexibleTimeWindow.Mode, 'OFF');
  assert.deepEqual(JSON.parse(sent[0].Target.Input), { sessionId: 'abc', ver: 2 });
  await s.cancel({ sessionId: 'gone', ver: 1 }); // missing schedule is fine
});

test('local server end to end over real HTTP', async () => {
  const { server, port } = await startLocal({ port: 0, quiet: true });
  try {
    const base = `http://127.0.0.1:${port}`;
    const post = (p, body, token) => fetch(base + '/api' + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: JSON.stringify(body) });
    const s = await (await post('/sessions', { intervalMin: 1, riderLabel: 'Arjun' })).json();
    const r = await post(`/sessions/${s.sessionId}/checkins`, { key: 'e2e-key-01', tappedAt: Date.now() }, s.riderToken);
    assert.equal(r.status, 201);
    const tl = await (await fetch(`${base}/api/sessions/${s.sessionId}`, { headers: { authorization: 'Bearer ' + s.contactToken } })).json();
    assert.deepEqual(tl.events.map(e => e.type), ['started', 'received']);
    assert.match(await (await fetch(base + '/config.js')).text(), /api: location.origin/);
    assert.equal((await fetch(base + '/../../etc/passwd')).status, 404);
    assert.equal((await fetch(base + '/index.html')).status, 200);
  } finally {
    server.close();
  }
});

test('closing after the deadline before the worker preserves the missed event', async () => {
  const ctx = setup();
  const s = await started(ctx);
  ctx.at(s.deadline + 5);
  await ctx.svc.endSession(s.sessionId, s.riderToken);
  await ctx.svc.deadlineFired({sessionId: s.sessionId, ver: 1});
  const tl = await ctx.svc.timeline(s.sessionId, s.contactToken);
  assert.deepEqual(types(tl), ['started', 'overdue', 'ended']);
  assert.equal(tl.events[1].at, s.deadline);
});

test('an in-flight receipt cannot commit after the shift has ended', async () => {
  let resume, paused;
  const blocked = new Promise(resolve => { paused = resolve; });
  const gate = new Promise(resolve => { resume = resolve; });
  let first = true;
  const store = createMemStore({ beforeCommit: async () => {
    if (first) { first = false; paused(); await gate; }
  }});
  const ctx = setup({store});
  const s = await started(ctx);
  const receipt = ctx.svc.checkIn(s.sessionId, s.riderToken, {key:'in-flight-key'});
  await blocked;
  await ctx.svc.endSession(s.sessionId,s.riderToken);
  resume();
  await rejects(receipt,409);
  const tl = await ctx.svc.timeline(s.sessionId,s.contactToken);
  assert.deepEqual(types(tl), ['started','ended']);
});

test('a deadline after session expiry never creates an overdue event', async () => {
  const ctx = setup();
  const s = await started(ctx);
  ctx.at(s.expiresAt-5);
  await ctx.svc.checkIn(s.sessionId,s.riderToken,{key:'final-interval'});
  ctx.plus(3*MIN);
  assert.equal(await ctx.svc.deadlineFired({sessionId:s.sessionId,ver:2}), 'expired');
  assert.deepEqual(types(ctx.store._dump(s.sessionId)),['started','overdue','received']);
});

test('scheduling errors surface independently from a successful receipt', async () => {
  const ctx = setup({schedulerFails:true});
  const s = await started(ctx);
  assert.equal(s.scheduled,false);
  const result = await ctx.svc.checkIn(s.sessionId,s.riderToken,{key:'schedule-failure'});
  assert.equal(result.status,'recorded');
  assert.equal(result.scheduled,false);
});
