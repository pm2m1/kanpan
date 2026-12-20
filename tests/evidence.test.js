// Experimental motion evidence on SYNTHETIC scenes. These tests check the
// rules behave as designed (persistence, abstention, hysteresis, context);
// they say nothing about real people. See docs/VALIDATION.md.
const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../web/dsp.js');
const E = require('../web/lib/evidence.js');
const Sim = require('../web/motion-sim.js');

// Runs a scene through 4 s windows every 2 s and the tracker.
function run(preset, { seed = 1, opts, gaps, stopAt } = {}) {
  const sc = Sim.scene(Sim.PRESETS[preset] || preset, { seed, gaps });
  const tr = E.createTracker(opts);
  const out = [];
  for (let t = 4000; t <= sc.seconds * 1000; t += 2000) {
    const running = stopAt == null || t < stopAt * 1000;
    const r = D.analyzeWindow(sc.samples.filter(s => s.t <= t), { endT: t });
    out.push({ t, ...tr.push(r, { sensorRunning: running }) });
  }
  return { out, tr, sc };
}
const states = r => [...new Set(r.out.map(o => o.state))];
const firstT = (r, st) => { const o = r.out.find(x => x.state === st); return o ? o.t : null; };

test('a still phone never produces a possible-tremor pattern', () => {
  for (const seed of [1, 2, 3]) {
    const r = run('still', { seed });
    assert.ok(!states(r).includes('POSSIBLE_TREMOR'), states(r).join());
    assert.equal(r.out.at(-1).state, 'NO_PATTERN');
    assert.ok(r.out.at(-1).window.activity === 'stationary');
  }
});

test('a persistent narrow 7 Hz line is reported only after 20 s of evidence, labelled experimental', () => {
  const r = run('tremorAfterStill');
  const t = firstT(r, 'POSSIBLE_TREMOR');
  assert.ok(t != null, 'pattern found: ' + states(r));
  assert.ok(t >= (16 + 20) * 1000, `not before 20 s of candidates (at ${t / 1000} s)`);
  const o = r.out.find(x => x.state === 'POSSIBLE_TREMOR');
  assert.equal(o.experimental, true);
  assert.match(o.label, /experimental/);
  assert.ok(o.evidence.candidateSeconds >= 20);
  assert.ok(!('probability' in o) && !('confidence' in o), 'no invented probabilities');
});

test('walking, vehicle vibration and handling never become possible tremor', () => {
  for (const preset of ['walking', 'vehicle', 'handling']) {
    for (const seed of [1, 2, 3, 4]) {
      const r = run(preset, { seed });
      assert.ok(!states(r).includes('POSSIBLE_TREMOR'), `${preset} seed ${seed}: ${states(r)}`);
    }
  }
  const w = run('walking');
  assert.ok(w.out.slice(-5).every(o => o.window.activity === 'walking'), 'walking is recognised as such');
  const v = run('vehicle');
  assert.ok(v.out.slice(-5).every(o => o.window.activity === 'vehicle'));
});

test('hysteresis: the pattern is held for 60 s after the last candidate window, then released once', () => {
  const r = run('tremorThenStop');
  const on = firstT(r, 'POSSIBLE_TREMOR');
  const stopT = (16 + 40) * 1000;
  const offIdx = r.out.findIndex(o => o.t > on && o.state !== 'POSSIBLE_TREMOR');
  assert.ok(offIdx > 0);
  const off = r.out[offIdx].t;
  assert.ok(off >= stopT + 60000 - 4000, `released at ${off / 1000} s, tremor stopped at ${stopT / 1000} s`);
  const flips = r.tr.transitions().filter(x => x.to === 'POSSIBLE_TREMOR').length;
  assert.equal(flips, 1, 'no flapping');
});

test('missing data is never evidence: a stopped sensor is UNAVAILABLE at once, gaps give INSUFFICIENT', () => {
  const stopped = run('tremorAfterStill', { stopAt: 30 });
  assert.ok(stopped.out.filter(o => o.t >= 30000).every(o => o.state === 'UNAVAILABLE'));
  const gappy = run('tremorAfterStill', { gaps: [[20, 23], [26, 29], [32, 35], [38, 41], [44, 47], [50, 53], [56, 59]] });
  assert.ok(!states(gappy).includes('POSSIBLE_TREMOR'), states(gappy).join());
  assert.ok(states(gappy).includes('INSUFFICIENT'));
});

test('without a calibrated noise floor the detector abstains and says why', () => {
  const r = run([{ kind: 'tremor', seconds: 50, hz: 7, amp: 0.12 }]);
  assert.ok(!states(r).includes('POSSIBLE_TREMOR'));
  assert.ok(r.out.at(-1).window.reasons.includes('no_calibrated_floor'));
});

test('classifier explains every rejected criterion', () => {
  const c = E.classify({ status: 'ok', t: 0, reasons: [], features: { rms: 0.2, bands: { gait: 0.01, tremor: 0.01, vehicle: 0, total: 0.05 }, ratios: { tremorTotal: 0.2, tremorGait: 1 }, peakHz: 2.5, sharpnessQ: 1, prominenceDb: 3, entropy: 0.9 } }, { floor: 1e-4 });
  assert.equal(c.activity, 'unknown');
  for (const r of ['not_tremor_share', 'not_tremor_over_gait', 'not_peak_in_band', 'not_prominence', 'not_sharpness', 'not_narrowband']) assert.ok(c.reasons.includes(r), r);
  assert.deepEqual(E.classify({ status: 'rejected', t: 0, reasons: ['gap'] }).reasons, ['quality:gap']);
});

test('the same rules run on uploaded feature frames (server re-evaluation)', () => {
  const sc = Sim.scene(Sim.PRESETS.tremorAfterStill, { seed: 1 });
  const viaFrames = E.createTracker(), direct = E.createTracker();
  for (let t = 4000; t <= sc.seconds * 1000; t += 2000) {
    const r = D.analyzeWindow(sc.samples.filter(s => s.t <= t), { endT: t });
    const a = direct.push(r), b = viaFrames.push(D.featureFrame(r, { shiftId: 's' }));
    assert.equal(a.window.activity, b.window.activity, `t=${t}`);
    assert.equal(a.state, b.state);
  }
});
