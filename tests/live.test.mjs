// The live rider/contact model, driven against the real service code with a
// simulated network. This is the hackathon demo, minus the browsers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createService } from '../backend/src/core.mjs';
import { createMemStore } from '../backend/src/mem-store.mjs';

const L = createRequire(import.meta.url)('../web/live-model.js');
const TZ = 'Asia/Kolkata';
const T0 = Date.UTC(2026, 11, 19, 23, 40); // 05:10 IST
const MIN = 60000;

function world({ phoneSkewMs = 0 } = {}) {
  let now = T0;
  const fired = [];
  const svc = createService({ store: createMemStore(), scheduler: { schedule: async s => fired.push(s), cancel: async () => {} }, clock: () => now });
  const phone = () => now + phoneSkewMs; // the phone's own clock
  let seq = 0;
  const key = () => 'test-key-' + String(++seq).padStart(4, '0');
  // One send attempt, as the browser would do it.
  async function send(s, { network = 'up' } = {}) {
    s = L.beginSend(s, phone());
    const p = s.pending;
    if (network === 'down') return L.failLive(s, p.key, 'network', phone());
    const res = await svc.checkIn(s.session.id, s.session.riderToken, { key: p.key, tappedAt: p.tappedAt });
    if (network === 'reply-lost') return L.failLive(s, p.key, 'network', phone());
    return L.ackLive(s, res, phone());
  }
  return { svc, fired, phone, key, send, at: ms => { now = ms; }, plus: ms => { now += ms; } };
}

test('the full demo: offline tap, server records the missed deadline with the browser closed, one late receipt after reconnect', async () => {
  const w = world();
  const start = await w.svc.startSession({ riderLabel: 'Arjun', contactLabel: 'Meera', intervalMin: 2 });
  let rider = L.createLive(start, w.phone(), 'http://api');
  const watch = async () => {
    const tl = await w.svc.timeline(start.sessionId, start.contactToken);
    return L.contactLiveView(tl, { fetchedAt: w.phone(), clientNow: w.phone(), offsetMs: tl.serverNow - w.phone(), tz: TZ });
  };
  assert.equal((await watch()).kind, 'ok');

  w.plus(30000);
  rider = L.tapLive(rider, w.phone(), w.key());
  assert.equal(L.riderLiveView(rider, w.phone(), { online: false, tz: TZ }).kind, 'offline');
  assert.equal(L.tapLive(rider, w.phone(), w.key()), rider, 'second tap while waiting is ignored');

  // Browser closed: persist, then nothing runs on the phone.
  const saved = L.serialize(rider);
  w.plus(2 * MIN); // deadline 05:12 passes
  assert.equal(await w.svc.deadlineFired({ sessionId: start.sessionId, ver: 1 }), 'recorded');
  const c1 = await watch();
  assert.equal(c1.kind, 'overdue');
  assert.match(c1.detail, /It was due at 05:12/);

  // Reopen, signal back: the saved check-in goes out once.
  w.plus(3 * MIN);
  rider = L.parse(saved);
  rider = await w.send(rider);
  assert.equal(rider.pending, null);
  assert.equal(rider.lastAck.late, true);
  const c2 = await watch();
  assert.equal(c2.kind, 'late');
  assert.deepEqual(c2.events.map(e => e.type), ['started', 'overdue', 'received']);
  assert.match(c2.events[2].detail, /4 min after the 05:12 deadline\. The phone reported the tap at 05:10\./);
  assert.equal(L.riderLiveView(rider, w.phone(), { tz: TZ }).headline, 'Received 05:15, late');
});

test('lost reply: the phone says "Not confirmed", retries with the same key, and the server keeps one receipt', async () => {
  const w = world();
  const start = await w.svc.startSession({ intervalMin: 30 });
  let rider = L.createLive(start, w.phone(), 'x');
  rider = L.tapLive(rider, w.phone(), w.key());
  rider = await w.send(rider, { network: 'reply-lost' });
  assert.equal(L.riderLiveView(rider, w.phone(), { tz: TZ }).kind, 'failed');
  assert.equal(L.riderLiveView(rider, w.phone(), { tz: TZ }).headline, 'Not confirmed');
  assert.equal(L.beginSend(rider, w.phone()), rider, 'waits for backoff');
  w.plus(2500);
  rider = await w.send(rider);
  assert.equal(rider.pending, null);
  const tl = await w.svc.timeline(start.sessionId, start.contactToken);
  assert.equal(tl.events.filter(e => e.type === 'received').length, 1);
});

test('backoff grows and "Try again now" skips the wait without a new key', () => {
  const start = { sessionId: 'S'.repeat(16), riderToken: 'r'.repeat(32), contactToken: 'c'.repeat(32), deadline: T0 + MIN, serverNow: T0, intervalMin: 1, riderLabel: 'A', contactLabel: 'B' };
  let s = L.tapLive(L.createLive(start, T0, 'x'), T0, 'kkkkkkkk1');
  const key = s.pending.key;
  const waits = [];
  let t = T0;
  for (let i = 0; i < 6; i++) {
    s = L.beginSend(s, t);
    s = L.failLive(s, key, 'network', t);
    waits.push((s.pending.nextTryAt - t) / 1000);
    t = s.pending.nextTryAt;
  }
  assert.deepEqual(waits, [2, 4, 8, 15, 30, 30]);
  s = L.retryNow(s);
  assert.equal(s.pending.nextTryAt, 0);
  assert.equal(s.pending.key, key);
});

test('offline before sending is not an attempt; rejected check-ins stop retrying', () => {
  const start = { sessionId: 'S'.repeat(16), riderToken: 'r'.repeat(32), contactToken: 'c'.repeat(32), deadline: T0 + MIN, serverNow: T0, intervalMin: 1, riderLabel: 'A', contactLabel: 'B' };
  let s = L.tapLive(L.createLive(start, T0, 'x'), T0, 'kkkkkkkk2');
  s = L.failLive(L.beginSend(s, T0), 'kkkkkkkk2', 'offline', T0);
  assert.equal(s.pending.state, 'queued');
  assert.equal(s.pending.attempts, 0);
  s = L.failLive(L.beginSend(s, T0), 'kkkkkkkk2', 'rejected', T0, 'This shift has ended.');
  assert.equal(L.riderLiveView(s, T0, { tz: TZ }).headline, 'Not accepted');
  assert.equal(L.beginSend(s, T0), s);
  assert.equal(L.dismissRejected(s).pending, null);
});

test('reload during a send resumes as "Not confirmed", never as received', () => {
  const start = { sessionId: 'S'.repeat(16), riderToken: 'r'.repeat(32), contactToken: 'c'.repeat(32), deadline: T0 + MIN, serverNow: T0, intervalMin: 1, riderLabel: 'A', contactLabel: 'B' };
  const s = L.beginSend(L.tapLive(L.createLive(start, T0, 'x'), T0, 'kkkkkkkk3'), T0);
  assert.equal(s.pending.state, 'sending');
  const back = L.parse(L.serialize(s));
  assert.equal(back.pending.state, 'unconfirmed');
  assert.equal(L.parse('{"v":2}'), null);
  assert.equal(L.parse('nope'), null);
});

test('a phone with a wrong clock cannot move deadlines; times shown come from the server', async () => {
  const w = world({ phoneSkewMs: 47 * MIN }); // phone clock 47 min fast
  const start = await w.svc.startSession({ intervalMin: 30 });
  let rider = L.createLive(start, w.phone(), 'x');
  w.plus(MIN);
  rider = L.tapLive(rider, w.phone(), w.key());
  rider = await w.send(rider);
  assert.equal(rider.lastAck.phoneClock, 'ahead');
  assert.equal(rider.lastAck.tappedAt, null);
  assert.equal(rider.server.deadline, T0 + MIN + 30 * MIN);
  assert.equal(L.riderLiveView(rider, w.phone(), { tz: TZ }).headline, 'Received 05:11', 'server time, despite the phone clock');
});

test('the contact can tell their own connection apart from the rider’s', async () => {
  const w = world();
  const start = await w.svc.startSession({ riderLabel: 'Arjun', intervalMin: 30 });
  const tl = await w.svc.timeline(start.sessionId, start.contactToken);
  const fetchedAt = w.phone();
  const fresh = L.contactLiveView(tl, { fetchedAt, clientNow: fetchedAt + 5000, offsetMs: 0, tz: TZ });
  assert.equal(fresh.stale, false);
  assert.match(fresh.freshness, /^Updated 05:10:00 from Kanpan\.$/);
  const old = L.contactLiveView(tl, { fetchedAt, clientNow: fetchedAt + 60000, offsetMs: 0, error: 'timeout', tz: TZ });
  assert.equal(old.stale, true);
  assert.match(old.freshness, /This device can’t reach Kanpan/);
  assert.equal(L.contactLiveView(null, { error: 'offline' }).kind, 'unknown');
  // Nothing in the contact view describes the rider's phone or signal.
  assert.doesNotMatch(JSON.stringify(fresh), /signal|battery|offline|location/i);
});

test('share links keep the token in the fragment and parse strictly', () => {
  const start = { sessionId: 'AbCdEfGhIjKlMnOp', riderToken: 'r'.repeat(32), contactToken: 'TOKEN_tok-en1234567890', deadline: 0, serverNow: 0, intervalMin: 1 };
  const link = L.contactLink('https://kanpan.example/', L.createLive(start, 0, 'x'));
  assert.equal(link, 'https://kanpan.example/#/watch/AbCdEfGhIjKlMnOp.TOKEN_tok-en1234567890');
  assert.deepEqual(L.parseWatch(new URL(link).hash), { id: 'AbCdEfGhIjKlMnOp', token: 'TOKEN_tok-en1234567890' });
  for (const bad of ['#/watch/x.y', '#/watch/AbCdEfGhIjKlMnOp', '#/watch/AbCdEfGhIjKlMnOp.<script>aaaaaaaaaaaa', '']) assert.equal(L.parseWatch(bad), null);
});

test('a slow timeline answer that started before a check-in cannot move the deadline back', async () => {
  const w = world();
  const start = await w.svc.startSession({ intervalMin: 2 });
  let rider = L.createLive(start, w.phone(), 'x');
  w.plus(3 * MIN);
  const staleTl = await w.svc.timeline(start.sessionId, start.riderToken); // overdue, before the check-in
  rider = L.tapLive(rider, w.phone(), w.key());
  rider = await w.send(rider); // late receipt lands
  rider = L.applyTimeline(rider, staleTl, w.phone()); // the slow GET answers now
  assert.equal(rider.server.deadline, rider.lastAck.receivedAt + 2 * MIN);
  assert.equal(L.riderLiveView(rider, w.phone(), { tz: TZ }).kind, 'received');
  // but an end-of-shift is never lost, even from an older answer
  await w.svc.endSession(start.sessionId, start.riderToken);
  const endedTl = await w.svc.timeline(start.sessionId, start.riderToken);
  const older = { ...endedTl, session: { ...endedTl.session, lastReceivedAt: 0 } };
  assert.equal(L.riderLiveView(L.applyTimeline(rider, older, w.phone()), w.phone(), { tz: TZ }).kind, 'ended');
});
