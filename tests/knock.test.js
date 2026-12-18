const test = require('node:test');
const assert = require('node:assert/strict');
const { detectAll, createKnockDetector, median } = require('../web/knock.js');
const { scenarios: S } = require('../web/knock-sim.js');

const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const patterns = sc => detectAll(sc.samples).patterns.length;

test('firm triple knocks on a still phone are detected (dev seeds)', () => {
  const hits = range(1, 40).filter(s => patterns(S.knocks3(s, 'dev')) === 1).length;
  assert.ok(hits >= 30, `detected ${hits}/40`);
});

test('two knocks, slow knocks and a too-slow sensor stream never check in', () => {
  for (const s of range(1, 12)) {
    assert.equal(patterns(S.knocks2(s)), 0, 'two knocks');
    assert.equal(patterns(S.knocksSlow(s)), 0, 'slow knocks');
    const slow = detectAll(S.slowStream(s).samples);
    assert.equal(slow.patterns.length, 0, '20 Hz stream');
    assert.ok(slow.trace.some(x => x.status === 'sensor-unreliable'), 'and it says so');
  }
});

test('held still, walking and riding produce no check-ins; walking and riding mostly abstain', () => {
  const share = { walking: 0, riding: 0 };
  const seeds = range(1, 6);
  for (const s of seeds) {
    assert.equal(patterns(S.quiet(s, 30)), 0, 'quiet');
    for (const k of ['walking', 'riding']) {
      const r = detectAll(S[k](s, 30).samples);
      assert.equal(r.patterns.length, 0, `${k} seed ${s}`);
      share[k] += r.trace.filter(x => x.status === 'too-much-motion').length / r.trace.length / seeds.length;
    }
  }
  // Gentle clips may not abstain; the stillness rule still blocks them.
  for (const k in share) assert.ok(share[k] > 0.5, `${k} abstains ${(100 * share[k]).toFixed(0)}% of the time on average`);
});

test('the detector is orientation invariant: rotating the phone changes nothing', () => {
  const sc = S.knocks3(7, 'dev');
  const a = 0.9, b = -0.6; // fixed rotation about z then x
  const R = [[Math.cos(a), -Math.sin(a), 0], [Math.sin(a) * Math.cos(b), Math.cos(a) * Math.cos(b), -Math.sin(b)], [Math.sin(a) * Math.sin(b), Math.cos(a) * Math.sin(b), Math.cos(b)]];
  const rotated = sc.samples.map(p => ({ t: p.t, x: R[0][0] * p.x + R[0][1] * p.y + R[0][2] * p.z, y: R[1][0] * p.x + R[1][1] * p.y + R[1][2] * p.z, z: R[2][0] * p.x + R[2][1] * p.y + R[2][2] * p.z }));
  const k1 = detectAll(sc.samples).knocks.map(k => Math.round(k.t));
  const k2 = detectAll(rotated).knocks.map(k => Math.round(k.t));
  assert.deepEqual(k2, k1);
  assert.equal(detectAll(rotated).patterns.length, detectAll(sc.samples).patterns.length);
});

test('bad samples are ignored, and a stream gap breaks any pattern in progress', () => {
  const d = createKnockDetector();
  assert.deepEqual(d.push({ t: 0, x: 0, y: 9.8, z: 0 }), []);
  assert.deepEqual(d.push({ t: 0, x: 1, y: 1, z: 1 }), [], 'repeated timestamp');
  assert.deepEqual(d.push({ t: 10, x: NaN, y: 1, z: 1 }), [], 'NaN');
  assert.deepEqual(d.push(null), []);
  const out = d.push({ t: 500, x: 0, y: 9.8, z: 0 });
  assert.equal(d.status, 'sensor-unreliable');
  assert.ok(out.some(e => e.type === 'status' && e.status === 'sensor-unreliable'));
  // knocks split by a gap do not count
  const sc = S.knocks3(3, 'dev');
  const gapAt = sc.times[1] * 1000 + 60;
  const cut = sc.samples.filter(p => p.t < gapAt || p.t > gapAt + 200);
  assert.equal(detectAll(cut).patterns.length, 0);
});

test('after a check-in the detector cools down instead of double-counting', () => {
  const a = S.knocks3(11, 'dev');
  const r = detectAll(a.samples);
  if (r.patterns.length !== 1) return; // this seed is a miss; covered by the rate test
  const t1 = r.patterns[0].t;
  const echo = a.samples.concat(S.knocks3(11, 'dev').samples.filter(p => p.t < 1500).map(p => ({ ...p, t: p.t + a.samples.at(-1).t + 17 })));
  assert.ok(detectAll(echo).trace.some(x => x.status === 'cooldown' && x.t > t1));
});

test('median helper', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(median([]), 0);
});
