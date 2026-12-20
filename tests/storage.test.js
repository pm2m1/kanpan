// Phase 1, client side: a check-in that is only in memory is never shown as
// saved; duplicate replies never reset tracking state; expiry stops retries;
// the delivery vocabulary keeps local, sent and received apart.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createStorage } = require('../web/storage.js');
const L = require('../web/live-model.js');

function fakeLS({ quotaAfter = Infinity, throwOnGet = false, lie = false } = {}) {
  const m = new Map();
  return {
    m,
    setItem(k, v) { if (m.size >= quotaAfter && !m.has(k)) throw Object.assign(new Error('full'), { name: 'QuotaExceededError' }); m.set(k, lie ? v.slice(0, -1) : v); },
    getItem(k) { if (throwOnGet) throw Object.assign(new Error('no'), { name: 'SecurityError' }); return m.has(k) ? m.get(k) : null; },
    removeItem(k) { m.delete(k); }
  };
}

test('storage: verified save, quota exhaustion, disabled storage and read-back mismatch are all reported', () => {
  assert.deepEqual(createStorage(fakeLS()).save('a', 'x'), { durable: true, reason: 'none' });
  assert.deepEqual(createStorage(fakeLS({ quotaAfter: 0 })).save('a', 'x'), { durable: false, reason: 'quota' });
  assert.deepEqual(createStorage(null).save('a', 'x'), { durable: false, reason: 'blocked' });
  assert.deepEqual(createStorage(fakeLS({ lie: true })).save('a', 'xyz'), { durable: false, reason: 'mismatch' });
  const st = createStorage(fakeLS({ quotaAfter: 0 }));
  st.save('a', 'x');
  assert.match(st.message(st.status.reason), /storage is full/);
});

test('storage: corrupted data is quarantined and reported, never treated as an empty outbox silently', () => {
  const ls = fakeLS();
  ls.setItem('kanpan.live.v1', '{"v":1, broken');
  const r = createStorage(ls).load('kanpan.live.v1', raw => L.parse(raw));
  assert.equal(r.corrupt, true);
  assert.equal(r.value, null);
  assert.equal(ls.getItem('kanpan.live.v1.corrupt'), '{"v":1, broken');
  assert.equal(ls.getItem('kanpan.live.v1'), null);
  const blocked = createStorage(fakeLS({ throwOnGet: true })).load('k');
  assert.equal(blocked.reason, 'blocked');
});

const start = { sessionId: 'A'.repeat(16), riderToken: 'r'.repeat(32), contactToken: 'c'.repeat(32), riderLabel: 'Arjun', contactLabel: 'Meera', intervalMin: 5, expiresAt: 9e12, serverNow: 1000, deadline: 301000, scheduled: true };

test('a duplicate reply without tracking info does not reset "scheduled"; a degraded one is not hidden', () => {
  let s = L.createLive(start, 1000, '/api');
  s = L.tapLive(s, 2000, 'key-00000001');
  s = L.beginSend(s, 2000);
  const receipt = { key: 'key-00000001', receivedAt: 2100, late: false };
  assert.equal(L.ackLive(s, { status: 'duplicate', receipt, deadline: 302100, serverNow: 2100 }, 2100).scheduled, true);
  assert.equal(L.ackLive(s, { status: 'duplicate', receipt, deadline: 302100, scheduled: false, serverNow: 2100 }, 2100).scheduled, false);
});

test('delivery vocabulary: saved locally, memory only, sending, unconfirmed, received and rejected stay distinct', () => {
  let s = L.createLive(start, 1000, '/api');
  assert.equal(L.deliveryState(s), 'none');
  s = L.tapLive(s, 2000, 'key-00000002');
  assert.equal(L.deliveryState(s), 'saved_locally');
  assert.equal(L.deliveryState(s, { durable: false }), 'memory_only');
  const offline = L.riderLiveView(s, 2000, { online: false, durable: false, storageMessage: 'Storage is full.' });
  assert.equal(offline.headline, 'Not received, not saved');
  assert.match(offline.detail, /not saved on this phone/);
  assert.match(offline.detail, /Keep this page open/);
  const saved = L.riderLiveView(s, 2000, { online: false, durable: true });
  assert.match(saved.detail, /saved on this phone/);
  assert.doesNotMatch(saved.detail, /not saved/);
  s = L.beginSend(s, 2000);
  assert.equal(L.deliveryState(s), 'sending');
  const lost = L.failLive(s, 'key-00000002', 'network', 2500);
  assert.equal(L.deliveryState(lost), 'unconfirmed');
  assert.match(L.riderLiveView(lost, 2500, { durable: false }).detail, /Keep this page open/);
  const ok = L.ackLive(s, { status: 'recorded', receipt: { key: 'key-00000002', receivedAt: 2600 }, deadline: 302600, scheduled: true, serverNow: 2600 }, 2600);
  assert.equal(L.deliveryState(ok), 'received');
  const no = L.failLive(s, 'key-00000002', 'rejected', 2600, 'No.');
  assert.equal(L.deliveryState(no), 'rejected');
});

test('an expired shift turns a waiting check-in into a clear rejection instead of endless retries', () => {
  let s = L.createLive(start, 1000, '/api');
  s = L.tapLive(s, 2000, 'key-00000003');
  s = L.expireLive(s);
  assert.equal(s.pending.state, 'rejected');
  assert.equal(L.beginSend(s, 3000), s, 'nothing more is sent');
  const v = L.riderLiveView(L.dismissRejected(s), 3000);
  assert.equal(v.headline, 'Shift expired');
});

test('timeline monitoring state updates the rider’s tracking flag both ways', () => {
  const s = L.createLive({ ...start, scheduled: false }, 1000, '/api');
  const tl = state => ({ serverNow: 5000, state: 'ok', monitoring: { deadline: state }, session: { deadline: 301000, lastReceivedAt: null, endedAt: null } });
  assert.equal(L.applyTimeline(s, tl('scheduled'), 5000).scheduled, true);
  assert.equal(L.applyTimeline({ ...s, scheduled: true }, tl('degraded'), 5000).scheduled, false);
});
