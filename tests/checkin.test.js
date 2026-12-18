const test = require('node:test');
const assert = require('node:assert/strict');
const m = require('../web/checkin.js');

const at = (h, min) => h * 3600 + min * 60;
const received = s => s.server.events.filter(e => e.type === 'received');
const overdue = s => s.server.events.filter(e => e.type === 'overdue');

test('a session starts from demo fixtures with a visible deadline', () => {
  const s = m.createSession('a');
  assert.equal(m.hhmm(s.now), '05:10');
  assert.equal(m.hhmm(s.server.deadline), '05:20');
  assert.equal(m.riderView(s).kind, 'received');
  assert.equal(m.contactView(s).kind, 'ok');
  assert.deepEqual(s.server.events.map(e => e.at), [...s.server.events.map(e => e.at)].sort((a, b) => a - b));
});

test('a tap is not a receipt until the adapter delivers it', () => {
  let s = m.tap(m.advance(m.createSession('a'), 120));
  assert.equal(s.device.pending.state, 'sending');
  assert.equal(m.riderView(s).received, false);
  assert.equal(received(s).length, 1, 'only the fixture receipt so far');
  s = m.deliver(s, 'a', s.device.pending.key);
  assert.equal(s.device.pending, null);
  assert.equal(received(s).length, 2);
  assert.equal(m.riderView(s).headline, 'Received 05:12');
  assert.equal(m.hhmm(s.server.deadline), '05:42');
  assert.equal(m.contactView(s).headline, 'Checked in 05:12');
});

test('offline tap stays pending, passes the deadline, then arrives late without losing the overdue event', () => {
  let s = m.createSession('a');
  s = m.setNetwork(m.advance(s, 60), 'offline');
  s = m.tap(m.advance(s, 60));
  assert.equal(m.riderView(s).kind, 'offline');
  assert.equal(m.riderView(s).headline, 'Not received yet');
  s = m.advance(s, 10 * 60); // 05:22
  assert.equal(m.contactView(s).kind, 'overdue');
  assert.equal(m.contactView(s).headline, 'Check-in overdue');
  s = m.advance(s, 4 * 60); // 05:26, still offline
  assert.equal(overdue(s).length, 1, 'one overdue event per deadline');
  s = m.setNetwork(s, 'online');
  assert.equal(s.device.pending.state, 'sending');
  s = m.deliver(s, 'a', s.device.pending.key);
  const late = received(s).at(-1);
  assert.equal(late.late, true);
  assert.equal(m.hhmm(late.at), '05:26');
  assert.equal(m.hhmm(late.tappedAt), '05:12');
  assert.equal(overdue(s).length, 1, 'original overdue event kept');
  assert.equal(m.contactView(s).kind, 'late');
  assert.match(m.contactView(s).detail, /6 min after the 05:20 deadline/);
  assert.deepEqual(s.server.events.map(e => e.type), ['started', 'received', 'overdue', 'received']);
});

test('rapid repeated taps create one check-in', () => {
  let s = m.setNetwork(m.createSession('a'), 'offline');
  const first = m.tap(s);
  let again = first;
  for (let i = 0; i < 5; i++) again = m.tap(again);
  assert.equal(again, first, 'same object: repeated taps ignored');
  s = m.setNetwork(again, 'online');
  s = m.deliver(s, 'a', s.device.pending.key);
  s = m.deliver(s, 'a', first.device.pending.key);
  assert.equal(received(s).length, 2);
});

test('a lost reply fails, and retry reuses the key without a duplicate entry', () => {
  let s = m.setLoseNextReply(m.createSession('a'), true);
  s = m.tap(s);
  const key = s.device.pending.key;
  s = m.deliver(s, 'a', key);
  assert.equal(s.device.pending.state, 'failed');
  assert.equal(m.riderView(s).kind, 'failed');
  assert.equal(received(s).length, 2, 'server already has it');
  assert.equal(m.contactView(s).kind, 'ok', 'contact sees what reached the server');
  s = m.advance(s, 3 * 60);
  s = m.tap(s); // a tap on "Try again" retries
  assert.equal(s.device.pending.key, key);
  s = m.deliver(s, 'a', key);
  assert.equal(received(s).length, 2, 'no duplicate');
  assert.equal(m.riderView(s).headline, 'Received 05:10', 'original receipt time');
});

test('retry while offline waits for signal', () => {
  let s = m.setLoseNextReply(m.createSession('a'), true);
  s = m.tap(s);
  s = m.deliver(s, 'a', s.device.pending.key);
  s = m.retry(m.setNetwork(s, 'offline'));
  assert.equal(s.device.pending.state, 'queued');
});

test('going offline mid-send queues the check-in instead of confirming it', () => {
  let s = m.tap(m.createSession('a'));
  const key = s.device.pending.key;
  s = m.setNetwork(s, 'offline');
  assert.equal(s.device.pending.state, 'queued');
  assert.equal(m.deliver(s, 'a', key), s, 'no delivery without a connection');
});

test('reset starts a clean session and ignores stale deliveries', () => {
  let a = m.tap(m.createSession('a'));
  const staleKey = a.device.pending.key;
  const b = m.createSession('b');
  assert.equal(m.deliver(b, 'a', staleKey), b);
  assert.ok(!b.server.receivedKeys.some(k => k.startsWith('a-')));
  assert.equal(received(b).length, 1);
});

test('reloading during a send does not assume it arrived', () => {
  const s = m.tap(m.createSession('a'));
  const restored = m.parse(m.serialize(s));
  assert.equal(restored.device.pending.state, 'failed');
  assert.equal(restored.device.pending.reason, 'interrupted');
  assert.equal(m.parse(m.serialize(s), { resumed: false }).device.pending.state, 'sending');
});

test('persistence keeps only demo fields and rejects foreign data', () => {
  const s = { ...m.createSession('a'), samples: [{ t: 0, x: 1 }], phone: '+91 00000 00000' };
  const stored = JSON.parse(m.serialize(s));
  assert.equal('samples' in stored, false);
  assert.equal('phone' in stored, false);
  assert.equal(m.parse('{"v":99}'), null);
  assert.equal(m.parse('not json'), null);
});

test('the contact view never exposes what is only on the phone', () => {
  let s = m.setNetwork(m.createSession('a'), 'offline');
  s = m.advance(m.tap(m.advance(s, 120)), 12 * 60);
  const text = JSON.stringify(m.contactView(s));
  assert.doesNotMatch(text, /05:12/, 'unsent tap time stays on the phone');
  assert.doesNotMatch(text, /offline|signal/i, 'no claim about the phone connection');
});

test('the public replay drives the same model', () => {
  const script = [{ at: at(5, 11), do: 'offline' }, { at: at(5, 12), do: 'tap' }, { at: at(5, 26), do: 'online' }];
  assert.equal(m.riderView(m.replay(script, at(5, 22))).kind, 'offline');
  assert.equal(m.contactView(m.replay(script, at(5, 22))).kind, 'overdue');
  assert.equal(m.contactView(m.replay(script, at(5, 27))).kind, 'late');
  const good = [{ at: at(5, 12), do: 'tap' }];
  assert.equal(m.contactView(m.replay(good, at(5, 22))).headline, 'Checked in 05:12');
});

test('a late receipt that beats the deadline worker still records the missed deadline once', () => {
  // The deadline passes while the phone is online but no worker has run yet:
  // simulate by moving the clock without advance() and delivering directly.
  let s = m.tap(m.createSession('a'));
  s = { ...s, now: at(5, 24) }; // 4 min past the 05:20 deadline, nothing recorded yet
  assert.equal(overdue(s).length, 0);
  s = m.deliver(s, 'a', s.device.pending.key);
  assert.deepEqual(s.server.events.map(e => e.type), ['started', 'received', 'overdue', 'received']);
  assert.equal(m.hhmm(overdue(s)[0].at), '05:20');
  assert.equal(received(s).at(-1).late, true);
  // The worker arriving afterwards must not add a second overdue event.
  s = m.advance(s, 60);
  assert.equal(overdue(s).length, 1);
});
