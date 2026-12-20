// Sensor engine: lifecycle honesty with injected browser facilities.
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../web/sensor.js');

function fakeBrowser({ secure = true, motion = true, permission = null, wakeLock = true } = {}) {
  const handlers = {}, docHandlers = {};
  let clock = 0;
  const timers = [];
  const win = {
    isSecureContext: secure,
    navigator: wakeLock ? { wakeLock: { request: async () => ({ release() {}, addEventListener() {} }) } } : {},
    addEventListener: (t, f) => { handlers[t] = f; },
    removeEventListener: t => { delete handlers[t]; }
  };
  if (motion) win.DeviceMotionEvent = permission ? { requestPermission: async () => permission } : {};
  const doc = { hidden: false, addEventListener: (t, f) => { docHandlers[t] = f; }, removeEventListener: t => { delete docHandlers[t]; } };
  return {
    deps: { window: win, document: doc, now: () => clock, setInterval: (f) => { timers.push(f); return timers.length; }, clearInterval() {} },
    motion(t, x = 0, y = 9.8, z = 0) { clock = t; handlers.devicemotion && handlers.devicemotion({ timeStamp: t, accelerationIncludingGravity: { x, y, z }, interval: 16 }); },
    advance(ms) { clock += ms; timers.forEach(f => f()); },
    hide(h) { doc.hidden = h; docHandlers.visibilitychange && docHandlers.visibilitychange(); },
    has: t => !!handlers[t]
  };
}

test('ring buffer keeps memory bounded and returns samples oldest first', () => {
  const r = S.createRing(4);
  for (let i = 0; i < 10; i++) r.push({ t: i, x: i, y: 0, z: 0 });
  assert.equal(r.size, 4);
  assert.deepEqual(r.since().map(s => s.t), [6, 7, 8, 9]);
  assert.deepEqual(r.since(7).map(s => s.t), [8, 9]);
});

test('unavailable sensors are reported as such and never replaced by synthetic data', async () => {
  for (const [opts, state] of [[{ secure: false }, 'insecure'], [{ motion: false }, 'unsupported'], [{ permission: 'denied' }, 'denied']]) {
    const b = fakeBrowser(opts);
    const e = S.createSensorEngine({ deps: b.deps });
    assert.equal(await e.start(), false);
    assert.equal(e.state, state);
    assert.equal(e.status().monitoring, false);
    assert.equal(e.samples().length, 0);
  }
  assert.throws(() => S.createSensorEngine({ source: 'phone' }).feed([{ t: 1, x: 0, y: 0, z: 0 }]), /real device/);
});

test('running → stalled when events stop → running again; hidden page is "suspended", not monitoring', async () => {
  const b = fakeBrowser();
  const e = S.createSensorEngine({ deps: b.deps, stallMs: 1500 });
  const seen = [];
  e.on(ev => { if (ev.type === 'state') seen.push(ev.state); });
  await e.start();
  assert.equal(e.state, 'starting');
  for (let t = 0; t < 1000; t += 16) b.motion(t);
  assert.equal(e.state, 'running');
  b.advance(2000);
  assert.equal(e.state, 'stalled');
  assert.equal(e.reason, 'samples_stopped');
  b.motion(3100);
  assert.equal(e.state, 'running');
  b.hide(true);
  assert.equal(e.state, 'suspended');
  assert.equal(e.status().monitoring, false);
  b.hide(false);
  assert.equal(e.state, 'starting');
  b.motion(5000);
  assert.equal(e.state, 'running');
  assert.ok(e.status().interruptions.length >= 2);
  e.stop();
  assert.equal(e.state, 'stopped');
  assert.equal(b.has('devicemotion'), false);
  assert.deepEqual(seen.slice(0, 3), ['requesting', 'starting', 'running']);
});

test('invalid and implausible events are rejected and counted; timing stats are reported', async () => {
  const b = fakeBrowser();
  const e = S.createSensorEngine({ deps: b.deps });
  await e.start();
  for (let t = 0; t < 1000; t += 20) b.motion(t);
  b.motion(1020, NaN);
  b.motion(1040, 500);
  b.motion(1040);
  const st = e.status();
  assert.equal(st.timing.invalid, 2);
  assert.ok(Math.abs(st.timing.rateHz - 50) < 1);
  assert.equal(st.accelKind, 'including_gravity');
  assert.equal(st.wake.held, true);
});

test('detect() never claims background sensing', () => {
  assert.equal(S.detect({ isSecureContext: true, DeviceMotionEvent: {}, navigator: {} }).backgroundSensing, false);
});

test('replay and synthetic engines label their source', () => {
  const e = S.createSensorEngine({ source: 'replay', deps: fakeBrowser().deps });
  e.start();
  e.feed([{ t: 0, x: 0, y: 9.8, z: 0 }, { t: 20, x: 0, y: 9.8, z: 0 }]);
  assert.equal(e.status().source, 'replay');
  assert.equal(e.samples().length, 2);
});
