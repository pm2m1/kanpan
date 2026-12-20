// Notification durability and integrity: deterministic failure injection and
// interleavings for the transactional outbox (core.mjs + escalation.mjs), the
// stale-alert race, secondary eligibility, email confirmation, and the
// production DynamoDB query contract.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemStore } from '../backend/src/mem-store.mjs';
import { createPlatform } from '../backend/src/platform.mjs';
import { createDdbStore } from '../backend/src/ddb-store.mjs';
import { createSnsEmailChannel } from '../backend/src/aws.mjs';
import { handleHttp } from '../backend/src/http.mjs';
import { LIMITS } from '../backend/src/core.mjs';

const T0 = Date.UTC(2026, 11, 20, 0, 30); // 06:00 IST
const MIN = 60000;

// A world that can be "restarted": the store and clock survive, the platform
// (process) is rebuilt. Failure injection: `fail(op, info)` returns true to
// make one store call throw; `before(op, info)` runs first (interleavings).
function world({ channels: mkChannels, contact2 = true } = {}) {
  const w = { now: T0, timers: [], fail: null, before: null, sent: [] };
  w.store = createMemStore({
    failOn: async (op, info) => !!(w.fail && w.fail(op, info)),
    beforeOp: async (op, info) => { if (w.before) await w.before(op, info); }
  });
  w.scheduler = {
    async schedule(s) { if (!w.timers.some(t => !t.cancelled && t.kind === s.kind && t.sessionId === s.sessionId && t.ver === s.ver && t.suffix === s.suffix)) w.timers.push({ ...s }); },
    async cancel(s) { for (const t of w.timers) if (t.kind === (s.kind || 'deadline') && t.sessionId === s.sessionId && t.ver === s.ver) t.cancelled = true; }
  };
  w.boot = async () => {
    const extra = mkChannels ? mkChannels(w) : {};
    w.p = await createPlatform({ store: w.store, scheduler: w.scheduler, clock: () => w.now, sleep: async ms => { w.now += ms; }, mode: 'local', channels: extra, weatherProvider: null });
    w.p.sink.outbox.length = 0;
    return w.p;
  };
  w.api = async (method, path, { token, body } = {}) => {
    const r = await handleHttp({ requestContext: { http: { method } }, rawPath: path, rawQueryString: '', headers: token ? { authorization: 'Bearer ' + token } : {}, body: body ? JSON.stringify(body) : undefined }, w.p);
    return { status: r.statusCode, body: JSON.parse(r.body) };
  };
  w.fire = async kind => {
    const due = w.timers.filter(t => !t.cancelled && t.kind === kind && t.at <= w.now && !t.fired);
    for (const t of due) { t.fired = true; t.result = await w.p.service.timerFired({ kind: t.kind, sessionId: t.sessionId, ver: t.ver }); }
    return due.map(t => t.result);
  };
  w.shift = async (extra = {}) => {
    const r = await w.api('POST', '/v1/sessions', { body: { intervalMin: 5, riderLabel: 'Arjun', contactLabel: 'Meera', ...(contact2 ? { contact2Label: 'Ravi' } : {}), lang: 'en', ...extra } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body;
  };
  w.sub = (s, token, body = { channel: 'local', consent: true }) => w.api('POST', `/v1/sessions/${s.sessionId}/notifications/subscribe`, { token, body });
  w.outbox = () => w.store._items('SWEEP').filter(e => e.kind === 'notify');
  w.alerts = () => w.p.sink.outbox.map(o => `${o.to.role}:${o.message.kind}`);
  w.events = s => w.store._dump(s.sessionId).events;
  w.checkIn = (s, key = 'late-key-' + w.now) => w.api('POST', `/v1/sessions/${s.sessionId}/checkins`, { token: s.riderToken, body: { key } });
  return w;
}
// Runs `fn` once, at the first store read after an attempt for `step` is
// claimed: i.e. between the claim and the last-moment check before sending.
function afterClaim(w, step, fn) {
  let claimed = false, done = false;
  return async (op, i) => {
    if (done) return;
    if (op === 'put' && new RegExp(`^A#\\d+#${step}#`).test(i.sk || '')) { claimed = true; return; }
    if (claimed && op === 'getMeta') { done = true; const b = w.before; w.before = null; await fn(); w.before = b; }
  };
}
const once = pred => { let done = false; return (op, info) => { if (!done && pred(op, info)) { done = true; return true; } return false; }; };

test('reported failure: the overdue commits, the first notification write fails → the sweep finds the outbox entry and alerts exactly once', async () => {
  for (const [name, pred] of [
    ['subscription read', (op, i) => op === 'query' && i.prefix === 'SUB#'],
    ['attempt claim', (op, i) => op === 'put' && /^A#/.test(i.sk)],
    ['escalation record read', (op, i) => op === 'get' && /^ESC#/.test(i.sk)],
    ['attempt result write', (op, i) => op === 'update' && /^A#/.test(i.sk)],
    ['escalation record update', (op, i) => op === 'update' && /^ESC#/.test(i.sk)],
    ['no-subscription event', (op, i) => op === 'putEvent' && /#6N#/.test(i.sk)]
  ]) {
    const w = world();
    await w.boot();
    const s = await w.shift();
    if (name !== 'no-subscription event') await w.sub(s, s.contactToken);
    w.now += 5 * MIN + 2000;
    w.fail = once(pred);
    const r = await w.fire('deadline');
    w.fail = null;
    assert.equal(w.outbox().length, 1, `${name}: work is still owed`);
    assert.ok(['recorded_notify_deferred', 'recorded'].includes(r[0]), name);
    // Before the lease runs out the sweeper leaves it alone.
    await w.p.service.sweep();
    w.now += LIMITS.outboxLeaseMs + 61000; // also past the stale-sending window
    const sw = await w.p.service.sweep();
    assert.ok(sw.results.includes('notify_recovered'), `${name}: ${JSON.stringify(sw.results)}`);
    assert.equal(w.outbox().length, 0, `${name}: outbox drained`);
    const primary = w.alerts().filter(a => a === 'contact:overdue');
    if (name === 'no-subscription event') {
      assert.equal(primary.length, 0);
      assert.equal(w.events(s).filter(e => e.outcome === 'no_subscription').length, 1, 'reported once');
    } else {
      assert.ok(primary.length >= 1 && primary.length <= (name === 'attempt result write' ? 2 : 1), `${name}: ${primary.length} alerts`);
    }
    const esc = w.store._items('N#' + s.sessionId).find(i => i.sk.startsWith('ESC#'));
    assert.ok(esc.primaryAt && esc.escalateArmedAt, `${name}: escalation armed`);
    assert.ok(w.timers.some(t => t.kind === 'escalate'), name);
    // Sweeping again changes nothing.
    await w.p.service.sweep();
    assert.equal(w.alerts().filter(a => a === 'contact:overdue').length, primary.length);
  }
});

test('a transient database error on the overdue commit itself: the worker fails, the Scheduler retry records and alerts once', async () => {
  const w = world();
  await w.boot();
  const s = await w.shift();
  await w.sub(s, s.contactToken);
  w.now += 5 * MIN + 2000;
  w.fail = once(op => op === 'commit');
  await assert.rejects(w.p.service.timerFired({ sessionId: s.sessionId, ver: 1 }), /injected commit/);
  w.fail = null;
  assert.equal(w.events(s).filter(e => e.type === 'overdue').length, 0, 'nothing half-written');
  assert.equal(w.outbox().length, 0);
  assert.equal(await w.p.service.timerFired({ sessionId: s.sessionId, ver: 1 }), 'recorded');
  assert.deepEqual(w.alerts(), ['contact:overdue']);
  assert.equal(await w.p.service.timerFired({ sessionId: s.sessionId, ver: 1 }), 'already');
  assert.deepEqual(w.alerts(), ['contact:overdue']);
});

test('an escalation round that hits a database error fails the invocation (so the Scheduler retries) instead of reporting success', async () => {
  const w = world();
  await w.boot();
  const s = await w.shift();
  await w.sub(s, s.contactToken);
  await w.sub(s, s.contact2Token);
  w.now += 5 * MIN + 2000;
  await w.fire('deadline');
  w.now += 3 * MIN;
  const t = w.timers.find(x => x.kind === 'escalate');
  w.fail = once((op, i) => op === 'query' && i.prefix === 'SUB#');
  await assert.rejects(w.p.service.timerFired({ kind: 'escalate', sessionId: s.sessionId, ver: t.ver }), /injected query/);
  w.fail = null;
  assert.equal(await w.p.service.timerFired({ kind: 'escalate', sessionId: s.sessionId, ver: t.ver }), 'escalated');
  assert.deepEqual(w.alerts(), ['contact:overdue', 'contact2:secondary']);
  // The sweeper also keeps a timer entry whose handler failed.
  await w.store.put('SWEEP', '00000000000001#escalate#' + s.sessionId + '#' + t.ver, { kind: 'escalate', sid: s.sessionId, ver: t.ver, at: 1 });
  w.fail = once((op, i) => op === 'get' && /^ESC#/.test(i.sk || ''));
  const r = await w.p.service.sweep();
  w.fail = null;
  assert.ok(r.results.includes('error'));
  assert.ok(w.store._items('SWEEP').some(e => e.kind === 'escalate'), 'kept for the next sweep');
});

test('process restart: a worker killed mid-reconcile is recovered by a fresh process from the durable outbox', async () => {
  const w = world();
  await w.boot();
  const s = await w.shift();
  await w.sub(s, s.contactToken);
  w.now += 5 * MIN + 2000;
  // The "process" dies right after the overdue commit, before any alert work.
  let killed = false;
  w.before = (op, i) => { if (!killed && op === 'query' && i.prefix === 'SUB#') { killed = true; throw Object.assign(new Error('SIGKILL'), { name: 'Killed' }); } };
  await w.fire('deadline');
  w.before = null;
  assert.equal(w.alerts().length, 0);
  // New process: nothing in memory survives except the store.
  await w.boot();
  w.now += LIMITS.outboxLeaseMs + 1000;
  await w.p.service.sweep();
  assert.deepEqual(w.alerts(), ['contact:overdue']);
  assert.equal(w.outbox().length, 0);
});

test('concurrent workers (two Scheduler deliveries, the sweeper and a page read) send one alert', async () => {
  const w = world();
  await w.boot();
  const s = await w.shift();
  await w.sub(s, s.contactToken);
  w.now += 5 * MIN + 2000;
  await Promise.all([
    w.p.service.timerFired({ sessionId: s.sessionId, ver: 1 }),
    w.p.service.timerFired({ sessionId: s.sessionId, ver: 1 }),
    w.p.service.recordOverdue(s.sessionId, 1, 'sweeper'),
    w.api('GET', `/v1/sessions/${s.sessionId}`, { token: s.contactToken })
  ]);
  w.now += LIMITS.outboxLeaseMs + 61000;
  await Promise.all([w.p.service.sweep(), w.p.service.sweep()]);
  assert.deepEqual(w.alerts(), ['contact:overdue']);
  assert.equal(w.events(s).filter(e => e.type === 'overdue').length, 1);
  assert.equal(w.outbox().length, 0);
});

test('reported race: a late check-in lands after the overdue commit but before any alert → no stale warning, no follow-up, recorded as not sent', async () => {
  const w = world();
  await w.boot();
  const s = await w.shift();
  await w.sub(s, s.contactToken);
  w.now += 5 * MIN + 2000;
  const onNotify = w.p.hooks.onNotify;
  let raced = false;
  w.p.hooks.onNotify = async (...a) => {
    if (!raced) { raced = true; assert.equal((await w.checkIn(s)).body.status, 'recorded'); }
    return onNotify(...a);
  };
  await w.fire('deadline');
  w.now += LIMITS.outboxLeaseMs + 61000;
  await w.p.service.sweep();
  assert.deepEqual(w.alerts(), [], 'the obsolete warning was suppressed');
  const ev = w.events(s);
  assert.equal(ev.filter(e => e.type === 'overdue').length, 1, 'the overdue stays in the history');
  assert.ok(ev.some(e => e.type === 'notification' && e.outcome === 'not_sent' && e.detail === 'checked_in_before_alert_was_sent'));
  const esc = w.store._items('N#' + s.sessionId).find(i => i.sk.startsWith('ESC#'));
  assert.equal(esc.closedBy, 'receipt');
  assert.equal(w.outbox().length, 0);
  // The alert was closed before anything was armed: no escalation step.
  assert.equal(w.timers.filter(t => t.kind === 'escalate').length, 0);
  w.now += 3 * MIN;
  await w.fire('escalate');
  assert.deepEqual(w.alerts(), []);
});

test('race inside the send: check-in between the last check and provider acceptance → the warning is followed by exactly one resolution', async () => {
  let w;
  const racing = { name: 'webpush', publicKey: 'x', calls: 0, async send(sub, msg) {
    this.calls++;
    if (msg.step === 'primary') await w.checkIn(w.s); // lands while the provider holds the message
    w.p.sink.outbox.push({ to: { role: sub.role, channel: 'webpush' }, message: msg });
    return { status: 'accepted', providerId: 'p' + this.calls };
  } };
  w = world({ channels: () => ({ webpush: racing }) });
  await w.boot();
  w.s = await w.shift();
  const keys = (await import('../backend/src/webpush.mjs')).generateVapidKeys();
  assert.equal((await w.sub(w.s, w.s.contactToken, { channel: 'webpush', consent: true, subscription: { endpoint: 'https://push.example.test/a', keys: { p256dh: keys.publicKey, auth: Buffer.alloc(16, 3).toString('base64url') } } })).status, 201);
  w.now += 5 * MIN + 2000;
  await w.fire('deadline');
  w.now += LIMITS.outboxLeaseMs + 61000;
  await w.p.service.sweep();
  assert.deepEqual(w.alerts(), ['contact:overdue', 'contact:resolved']);
  assert.equal(w.outbox().length, 0);
});

test('race before the send: check-in after the attempt is claimed → the claimed alert is not sent, and the receipt reconcile waits for it', async () => {
  const w = world();
  await w.boot();
  const s = await w.shift();
  await w.sub(s, s.contactToken);
  w.now += 5 * MIN + 2000;
  w.before = afterClaim(w, 'primary', () => w.checkIn(s));
  await w.fire('deadline');
  w.before = null;
  assert.deepEqual(w.alerts(), []);
  assert.ok(w.events(s).some(e => e.outcome === 'not_sent' && e.detail === 'rider_checked_in'));
  w.now += LIMITS.outboxLeaseMs + 61000;
  await w.p.service.sweep();
  assert.deepEqual(w.alerts(), [], 'no resolution for an alert that never went out');
  assert.equal(w.outbox().length, 0);
});

test('acknowledgement racing the secondary send suppresses it; acknowledging is recorded once', async () => {
  const w = world();
  await w.boot();
  const s = await w.shift();
  await w.sub(s, s.contactToken);
  await w.sub(s, s.contact2Token);
  w.now += 5 * MIN + 2000;
  await w.fire('deadline');
  w.now += 3 * MIN;
  w.before = afterClaim(w, 'secondary', async () => {
    const a = await Promise.all([1, 2].map(() => w.api('POST', `/v1/sessions/${s.sessionId}/acknowledge`, { token: s.contactToken, body: {} })));
    assert.deepEqual(a.map(r => r.status), [200, 200]);
    assert.equal(a.filter(r => r.body.duplicate).length, 1);
  });
  assert.deepEqual(await w.fire('escalate'), ['acknowledged']);
  w.before = null;
  assert.deepEqual(w.alerts(), ['contact:overdue']);
  assert.ok(w.events(s).some(e => e.step === 'secondary' && e.outcome === 'not_sent' && e.detail === 'acknowledged'));
  assert.equal(w.events(s).filter(e => e.type === 'contact_ack').length, 1);
});

test('secondary eligibility: no second contact, or a revoked second-contact link, is reported and never sent to', async () => {
  const a = world({ contact2: false });
  await a.boot();
  const s = await a.shift();
  await a.sub(s, s.contactToken);
  a.now += 5 * MIN + 2000;
  await a.fire('deadline');
  a.now += 3 * MIN;
  await a.fire('escalate');
  assert.deepEqual(a.alerts(), ['contact:overdue']);
  assert.ok(a.events(s).some(e => e.step === 'secondary' && e.detail === 'no_second_contact'));
  const tl = (await a.api('GET', `/v1/sessions/${s.sessionId}`, { token: s.contactToken })).body;
  assert.equal(tl.notifications.latest.secondaryBlocked, 'no_second_contact');
  assert.equal(tl.notifications.latest.secondaryAt, null);

  const b = world();
  await b.boot();
  const s2 = await b.shift();
  await b.sub(s2, s2.contactToken);
  await b.sub(s2, s2.contact2Token);
  b.now += 5 * MIN + 2000;
  await b.fire('deadline');
  await b.api('POST', `/v1/sessions/${s2.sessionId}/revoke`, { token: s2.riderToken, body: { role: 'contact2' } });
  b.now += 3 * MIN;
  await b.fire('escalate');
  assert.deepEqual(b.alerts(), ['contact:overdue']);
  assert.ok(b.events(s2).some(e => e.step === 'secondary' && e.detail === 'second_contact_link_revoked'));
});

test('shift ended after an accepted warning: the alerted contact is told, then subscriptions are removed; ending first suppresses the warning', async () => {
  const w = world();
  await w.boot();
  const s = await w.shift();
  await w.sub(s, s.contactToken);
  w.now += 5 * MIN + 2000;
  await w.fire('deadline');
  w.now += MIN;
  await w.api('POST', `/v1/sessions/${s.sessionId}/end`, { token: s.riderToken });
  assert.deepEqual(w.alerts(), ['contact:overdue', 'contact:ended']);
  assert.match(w.p.sink.outbox[1].message.body, /cannot tell who used the link or why/);
  assert.ok(w.store._items('N#' + s.sessionId).filter(i => i.sk.startsWith('SUB#')).every(i => i.status === 'revoked'));
  assert.equal(w.outbox().length, 0);
  w.now += 3 * MIN;
  assert.deepEqual(await w.fire('escalate'), ['ended']);
  assert.equal(w.alerts().length, 2);
});

test('provider keeps failing: bounded retries, then exhaustion is recorded; the history is never erased', async () => {
  const down = { name: 'webpush', publicKey: 'x', async send() { throw Object.assign(new Error('503'), { transient: true, code: 'http_503' }); } };
  const w = world({ channels: () => ({ webpush: down }) });
  await w.boot();
  const s = await w.shift();
  const keys = (await import('../backend/src/webpush.mjs')).generateVapidKeys();
  await w.sub(s, s.contactToken, { channel: 'webpush', consent: true, subscription: { endpoint: 'https://push.example.test/z', keys: { p256dh: keys.publicKey, auth: Buffer.alloc(16, 9).toString('base64url') } } });
  w.now += 5 * MIN + 2000;
  await w.fire('deadline');
  const results = [];
  for (let i = 0; i < 6; i++) { w.now += 8 * MIN; results.push(...await w.fire('escalate')); }
  assert.deepEqual(results, ['retry_scheduled', 'retry_scheduled', 'retry_scheduled', 'exhausted']);
  const ev = w.events(s);
  assert.equal(ev.filter(e => e.outcome === 'exhausted').length, 1);
  assert.equal(ev.filter(e => e.type === 'overdue').length, 1);
  const tl = (await w.api('GET', `/v1/sessions/${s.sessionId}`, { token: s.contactToken })).body;
  assert.ok(tl.notifications.latest.exhaustedAt);
  // A late check-in afterwards: nothing was accepted, so no follow-up is sent,
  // and the overdue stays on the timeline.
  await w.checkIn(s);
  const after = w.events(s);
  assert.equal(after.filter(e => e.type === 'overdue').length, 1);
  assert.ok(after.some(e => e.type === 'received' && e.late));
});

test('email: a pending confirmation is never counted or sent to; confirmation is reconciled with the provider; an address removed at the provider is marked gone', async () => {
  const state = { status: 'pending' };
  const sent = [];
  const email = {
    name: 'email',
    async subscribe() { return { ref: 'arn:aws:sns:ap-south-1:000000000000:t:sub1' }; },
    async status() { return state.status; },
    async send(to, msg) { sent.push({ to, step: msg.step }); return { status: 'accepted', providerId: 'm' + sent.length }; },
    async unsubscribe() {}
  };
  const w = world({ channels: () => ({ email }) });
  await w.boot();
  const s = await w.shift();
  const r = await w.sub(s, s.contactToken, { channel: 'email', email: 'meera@example.test', consent: true, test: true });
  assert.equal(r.body.status, 'pending_confirmation');
  assert.equal(r.body.test, 'not_sent_until_confirmed');
  let tl = (await w.api('GET', `/v1/sessions/${s.sessionId}`, { token: s.riderToken })).body;
  assert.equal(tl.notifications.subscriptions.contact.length, 0, 'pending is not counted as active');
  assert.equal(tl.notifications.readiness.contact.pending.length, 1);
  w.now += 5 * MIN + 2000;
  await w.fire('deadline');
  assert.equal(sent.length, 0);
  assert.ok(w.events(s).some(e => e.outcome === 'no_subscription' && e.detail === 'contact_email_not_confirmed'));
  // The contact confirms; looking at their alerts reconciles it.
  state.status = 'confirmed';
  w.now += 2 * MIN;
  const list = (await w.api('GET', `/v1/sessions/${s.sessionId}/notifications`, { token: s.contactToken })).body;
  assert.equal(list.subscriptions[0].status, 'active');
  assert.ok(w.events(s).some(e => e.type === 'notification_subscription' && e.outcome === 'confirmed'));
  // Next missed deadline reaches them.
  await w.checkIn(s);
  w.now += 5 * MIN + 2000;
  await w.fire('deadline');
  assert.equal(sent.filter(x => x.step === 'primary').length, 1);
  // They use the provider's unsubscribe link: the next send finds it gone.
  state.status = 'gone';
  await w.checkIn(s);
  w.now += 5 * MIN + 2000;
  await w.fire('deadline');
  assert.equal(sent.filter(x => x.step === 'primary').length, 1, 'no publish to a removed address');
  assert.equal(w.store._items('N#' + s.sessionId).find(i => i.sk.startsWith('SUB#')).status, 'gone');
});

test('shift isolation and revocation: a subscriber only ever receives their own shift; a revoked link stops at once', async () => {
  const w = world();
  await w.boot();
  const a = await w.shift({ riderLabel: 'Arjun' });
  const b = await w.shift({ riderLabel: 'Bina' });
  const subA = (await w.sub(a, a.contactToken)).body.subId;
  const subB = (await w.sub(b, b.contactToken)).body.subId;
  w.now += 5 * MIN + 2000;
  await w.fire('deadline');
  for (const o of w.p.sink.outbox) {
    const mine = o.to.subId === subA ? 'Arjun' : o.to.subId === subB ? 'Bina' : null;
    assert.ok(mine && o.message.body.includes(mine) && o.message.sid === (mine === 'Arjun' ? a.sessionId : b.sessionId));
  }
  assert.equal(w.p.sink.outbox.length, 2);
  // Late check-ins: each alerted contact gets their own shift's follow-up.
  await w.checkIn(a); await w.checkIn(b);
  assert.deepEqual(w.p.sink.outbox.slice(2).map(o => [o.to.subId, o.message.kind]).sort(), [[subA, 'resolved'], [subB, 'resolved']].sort());
  // Revocation between claim and send: suppressed.
  w.now += 5 * MIN + 2000;
  w.before = afterClaim(w, 'primary', () => w.api('POST', `/v1/sessions/${a.sessionId}/revoke`, { token: a.riderToken, body: { role: 'contact' } }));
  await w.p.service.timerFired({ sessionId: a.sessionId, ver: 2 });
  w.before = null;
  assert.equal(w.p.sink.outbox.length, 4, 'nothing sent after revocation');
  assert.ok(w.events(a).some(e => e.outcome === 'not_sent' && (e.detail === 'link_revoked' || e.detail === 'subscription_removed')));
});

test('SNS adapter: confirmation, exact filter policy and removal are reconciled from GetSubscriptionAttributes', async () => {
  class Cmd { constructor(i) { this.input = i; this.name = this.constructor.name; } }
  const commands = { SubscribeCommand: class SubscribeCommand extends Cmd {}, PublishCommand: class PublishCommand extends Cmd {}, UnsubscribeCommand: class UnsubscribeCommand extends Cmd {}, GetSubscriptionAttributesCommand: class GetSubscriptionAttributesCommand extends Cmd {} };
  let attrs = {};
  const client = { async send(c) { if (c.name === 'GetSubscriptionAttributesCommand') { if (attrs === 'gone') throw Object.assign(new Error('x'), { name: 'NotFoundException' }); return { Attributes: attrs }; } return {}; } };
  const ch = createSnsEmailChannel({ client, commands, topicArn: 'arn:aws:sns:ap-south-1:000000000000:t' });
  const ref = 'arn:aws:sns:ap-south-1:000000000000:t:1';
  const who = { sid: 'S'.repeat(16), role: 'contact' };
  attrs = { PendingConfirmation: 'true' };
  assert.equal(await ch.status(ref, who), 'pending');
  attrs = { PendingConfirmation: 'false', FilterPolicy: JSON.stringify({ sid: [who.sid], role: ['contact'] }), FilterPolicyScope: 'MessageAttributes' };
  assert.equal(await ch.status(ref, who), 'confirmed');
  attrs = { PendingConfirmation: 'false', FilterPolicy: JSON.stringify({ sid: [who.sid] }) };
  assert.equal(await ch.status(ref, who), 'misconfigured', 'a policy without the role would receive the other contact’s mail');
  attrs = { PendingConfirmation: 'false' };
  assert.equal(await ch.status(ref, who), 'misconfigured', 'no filter policy = every shift’s mail');
  attrs = 'gone';
  assert.equal(await ch.status(ref, who), 'gone');
  assert.equal(await ch.status('pending confirmation', who), 'pending');
});

// ---------- production DynamoDB adapter contract ----------
// A fake DynamoDB that enforces the Query rules the real service enforces
// (no empty string key values, BETWEEN bounds ordered, key conditions only on
// the sort key, Limit per page with LastEvaluatedKey) over a fixed table.
function fakeDynamo(items) {
  const calls = [];
  const send = async cmd => {
    const i = cmd.input;
    calls.push(i);
    if (cmd.kind !== 'QueryCommand') return {};
    const v = i.ExpressionAttributeValues;
    for (const [k, val] of Object.entries(v)) if (val === '') throw Object.assign(new Error(`ValidationException: ${k} is an empty string key value`), { name: 'ValidationException' });
    const kc = i.KeyConditionExpression;
    let pred;
    let m;
    if (kc === 'pk = :pk') pred = () => true;
    else if ((m = /^pk = :pk AND sk BETWEEN :lo AND :hi$/.exec(kc))) {
      if (v[':lo'] > v[':hi']) throw Object.assign(new Error('ValidationException: BETWEEN bounds out of order'), { name: 'ValidationException' });
      pred = sk => sk >= v[':lo'] && sk <= v[':hi'];
    } else if (kc === 'pk = :pk AND sk <= :hi') pred = sk => sk <= v[':hi'];
    else if (kc === 'pk = :pk AND begins_with(sk, :pre)') pred = sk => sk.startsWith(v[':pre']);
    else throw Object.assign(new Error('ValidationException: unsupported ' + kc), { name: 'ValidationException' });
    let list = items.filter(it => it.pk === v[':pk'] && pred(it.sk)).sort((a, b) => (a.sk < b.sk ? -1 : 1));
    if (i.ScanIndexForward === false) list.reverse();
    if (i.ExclusiveStartKey) list = list.slice(list.findIndex(it => it.sk === i.ExclusiveStartKey.sk) + 1);
    const page = list.slice(0, Math.min(i.Limit || 1e9, 3)); // tiny pages to exercise pagination
    return { Items: page, ...(list.length > page.length ? { LastEvaluatedKey: { pk: v[':pk'], sk: page[page.length - 1].sk } } : {}) };
  };
  return { client: { send }, calls };
}

test('DynamoDB query: upper-bound-only condition (no empty BETWEEN bound); prefix, limit, order and pagination match the in-memory store', async () => {
  class Cmd { constructor(input) { this.input = input; this.kind = this.constructor.name; } }
  const commands = { GetCommand: class GetCommand extends Cmd {}, PutCommand: class PutCommand extends Cmd {}, QueryCommand: class QueryCommand extends Cmd {}, TransactWriteCommand: class TransactWriteCommand extends Cmd {}, UpdateCommand: class UpdateCommand extends Cmd {}, DeleteCommand: class DeleteCommand extends Cmd {} };
  const sks = ['00000000000100#deadline#a#1', '00000000000200#notify#b#2#o', '00000000000300#deadline#c#3', '00000000000400#escalate#d#101', 'A#0001#primary#x', 'A#0001#secondary#y', 'A#0002#primary#x', 'ESC#0001', 'SUB#s1', 'SUB#s2'];
  const table = [...sks.slice(0, 4).map(sk => ({ pk: 'SWEEP', sk })), ...sks.slice(4).map(sk => ({ pk: 'N#x', sk }))];
  const { client, calls } = fakeDynamo(table);
  const ddb = createDdbStore({ client, table: 'T', commands });
  const mem = createMemStore();
  for (const it of table) await mem.put(it.pk, it.sk, {});
  const cases = [
    ['SWEEP', { upTo: '00000000000300~', limit: 25 }],            // the sweeper's query
    ['SWEEP', { upTo: '00000000000300~', limit: 2 }],
    ['SWEEP', { upTo: '00000000000050~' }],
    ['SWEEP', {}],
    ['SWEEP', { reverse: true, limit: 3 }],
    ['N#x', { prefix: 'A#0001#' }],
    ['N#x', { prefix: 'SUB#' }],
    ['N#x', { prefix: 'A#', upTo: 'A#0001~' }],
    ['N#x', { prefix: 'A#', upTo: 'Z' }],                          // upTo past the prefix range
    ['N#x', { prefix: 'SUB#', upTo: 'A' }],                        // upTo below the prefix: empty, no request
    ['N#x', { prefix: 'A#', limit: 2, reverse: true }],
    ['N#x', {}]
  ];
  for (const [p, opts] of cases) {
    const before = calls.length;
    const got = (await ddb.query(p, opts)).map(i => i.sk);
    const want = (await mem.query(p, opts)).map(i => i.sk);
    assert.deepEqual(got, want, `${p} ${JSON.stringify(opts)}`);
    for (const c of calls.slice(before)) assert.ok(!Object.values(c.ExpressionAttributeValues).includes(''), 'no empty key value');
  }
  const sweepCall = calls.find(c => c.ExpressionAttributeValues[':pk'] === 'SWEEP' && c.ExpressionAttributeValues[':hi']);
  assert.equal(sweepCall.KeyConditionExpression, 'pk = :pk AND sk <= :hi');
  assert.equal(sweepCall.ConsistentRead, true);
});

test('DynamoDB commit: outbox items join the same transaction as put-if-absent; null conditions match explicit NULLs', async () => {
  const sent = [];
  let fail = null;
  class Cmd { constructor(input) { this.input = input; this.kind = this.constructor.name; } }
  const commands = { GetCommand: class GetCommand extends Cmd {}, PutCommand: class PutCommand extends Cmd {}, QueryCommand: class QueryCommand extends Cmd {}, TransactWriteCommand: class TransactWriteCommand extends Cmd {}, UpdateCommand: class UpdateCommand extends Cmd {}, DeleteCommand: class DeleteCommand extends Cmd {} };
  const client = { async send(c) { sent.push(c); if (fail) { const f = fail; fail = null; throw f; } return { Attributes: {} }; } };
  const store = createDdbStore({ client, table: 'T', commands });
  await store.commit('sid', { deadlineVer: 1, overdueVer: 0 }, { overdueVer: 1 }, null, [{ sk: 'E#1#2O#v1', type: 'overdue' }], 99, [],
    [{ pk: 'SWEEP', sk: '00000000000001#notify#sid#1#o', item: { kind: 'notify', ttl: 99 } }, { pk: 'N#sid', sk: 'ESC#00000000000001', item: { ackAt: null } }]);
  const tx = sent[0].input.TransactItems;
  assert.equal(tx.length, 4);
  assert.deepEqual([tx[2].Put.Item.pk, tx[3].Put.Item.pk], ['SWEEP', 'N#sid']);
  assert.ok(tx.slice(1).every(t => t.Put.ConditionExpression === 'attribute_not_exists(pk)'));
  assert.equal(tx[3].Put.Item.ttl, 99, 'outbox items expire with the shift');
  // A cancelled outbox put cancels the whole commit (and is a retryable conflict).
  fail = Object.assign(new Error(), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'None' }, { Code: 'None' }, { Code: 'ConditionalCheckFailed' }, { Code: 'None' }] });
  await assert.rejects(store.commit('sid', { deadlineVer: 1, overdueVer: 0 }, {}, null, [{ sk: 'E#x' }], 1, [], [{ pk: 'SWEEP', sk: 'x', item: {} }]), e => e.constructor.name === 'ConflictError');
  // ackAt is written as an explicit null; "expect ackAt: null" must still match it.
  await store.update('N#sid', 'ESC#00000000000001', { ackAt: 5 }, { expect: { ackAt: null } });
  const u = sent[sent.length - 1].input;
  assert.match(u.ConditionExpression, /attribute_not_exists\(#c0\) OR attribute_type\(#c0, :c0n\)/);
  assert.equal(u.ExpressionAttributeValues[':c0n'], 'NULL');
});
