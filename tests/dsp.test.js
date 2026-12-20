// DSP correctness on synthetic signals. Every number here is synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../web/dsp.js');

const db = r => 10 * Math.log10(r);

test('FFT matches a direct DFT', () => {
  const n = 64;
  const x = Array.from({ length: n }, (_, i) => Math.sin(i * 0.7) + 0.3 * Math.cos(i * 2.1) + (i % 5) * 0.1);
  const re = Float64Array.from(x), im = new Float64Array(n);
  D.fft(re, im);
  for (const k of [0, 1, 5, 17, 32, 50]) {
    let r = 0, m = 0;
    for (let i = 0; i < n; i++) { r += x[i] * Math.cos(2 * Math.PI * k * i / n); m -= x[i] * Math.sin(2 * Math.PI * k * i / n); }
    assert.ok(Math.abs(re[k] - r) < 1e-9 && Math.abs(im[k] - m) < 1e-9, `bin ${k}`);
  }
  assert.throws(() => D.fft(new Float64Array(6), new Float64Array(6)));
});

test('PSD is normalised: a sine of amplitude A carries A²/2 of power (Parseval), in (m/s²)²', () => {
  for (const [hz, amp] of [[3, 1], [8, 0.2], [17.3, 2]]) {
    const fs = 50, n = 200;
    const x = Float64Array.from({ length: n }, (_, i) => amp * Math.sin(2 * Math.PI * hz * i / fs));
    const { psd, df } = D.psd(x, fs);
    const total = D.bandPower(psd, df, 0, fs / 2);
    assert.ok(Math.abs(total / (amp * amp / 2) - 1) < 0.03, `${hz} Hz: ${total}`);
  }
});

test('3 Hz stays 3 Hz through the whole pipeline, while the magnitude would read 6 Hz', () => {
  const s = D.synth({ seconds: 5, rateHz: 50, components: [{ hz: 3, amp: 1, axis: [1, 0, 0] }], gravity: [0, 0, 0] });
  const r = D.analyzeWindow(s);
  assert.equal(r.status, 'ok');
  assert.ok(Math.abs(r.features.peakHz - 3) < 0.05, String(r.features.peakHz));
  const mag = s.map(p => ({ t: p.t, x: Math.hypot(p.x, p.y, p.z), y: 0, z: 0 }));
  const m = D.analyzeWindow(mag);
  assert.ok(Math.abs(m.features.peakHz - 6) < 0.05, 'rectification doubles the frequency: ' + m.features.peakHz);
});

test('P_total = P_x + P_y + P_z is invariant to a fixed rotation and to gravity', () => {
  const a = D.synth({ seconds: 5, rateHz: 50, components: [{ hz: 8, amp: 0.5, axis: [1, 0, 0] }, { hz: 2, amp: 1, axis: [0, 1, 0] }], gravity: [0, 9.81, 0] });
  // Rotate every sample by a fixed rotation matrix (Rz(40°)·Rx(25°)).
  const c1 = Math.cos(0.698), s1 = Math.sin(0.698), c2 = Math.cos(0.436), s2 = Math.sin(0.436);
  const rot = p => { const y = c2 * p.y - s2 * p.z, z = s2 * p.y + c2 * p.z; return { t: p.t, x: c1 * p.x - s1 * y, y: s1 * p.x + c1 * y, z }; };
  const r1 = D.analyzeWindow(a).features, r2 = D.analyzeWindow(a.map(rot)).features;
  for (const b of ['gait', 'tremor', 'total']) assert.ok(Math.abs(r1.bands[b] / r2.bands[b] - 1) < 1e-6, b);
  assert.ok(Math.abs(r1.peakHz - r2.peakHz) < 1e-9);
});

test('jittered 60 Hz input is resampled onto 50 Hz without moving or losing an 8 Hz tone', () => {
  const s = D.synth({ seconds: 6, rateHz: 60, jitterMs: 3, components: [{ hz: 8, amp: 1, axis: [0, 0, 1] }], seed: 7 });
  const r = D.analyzeWindow(s);
  assert.equal(r.status, 'ok', r.reasons.join());
  assert.equal(r.fs, 50);
  assert.ok(Math.abs(r.features.peakHz - 8) < 0.1, String(r.features.peakHz));
  const p = r.features.bands.tremor;
  assert.ok(Math.abs(db(p / 0.5)) < 1.5, `power ${p} vs 0.5 (${db(p / 0.5).toFixed(2)} dB, linear-interpolation loss included)`);
  assert.ok(r.stats.jitterMs > 1 && r.stats.dtP95Ms < 22);
});

test('anti-aliasing: a 28 Hz vibration in a 60 Hz stream would fold to 22 Hz on a 50 Hz grid; the filter suppresses it', () => {
  const s = D.synth({ seconds: 6, rateHz: 60, components: [{ hz: 28, amp: 1, axis: [1, 0, 0] }] });
  const filtered = D.analyzeWindow(s).features.bands.vehicle;
  const naive = D.analyzeUniform(D.resample(s, { antiAlias: false })).bands.vehicle;
  assert.ok(naive > 0.1, 'without the filter, a false 22 Hz line appears: ' + naive);
  assert.ok(db(filtered / naive) < -20, `suppressed by ${db(filtered / naive).toFixed(1)} dB`);
});

test('anti-alias FIR: flat passband through the tremor band, strong stopband from Nyquist', () => {
  const h = D.lowpassFir(D.DEFAULTS.aaTaps, D.DEFAULTS.aaCutoffFrac * 50, 200);
  for (const f of [0, 4, 8, 12, 15, 20, 21]) assert.ok(Math.abs(20 * Math.log10(D.firGain(h, f, 200))) < 0.2, `${f} Hz passband`);
  for (const f of [25, 30, 40, 60]) assert.ok(20 * Math.log10(D.firGain(h, f, 200)) < -40, `${f} Hz stopband`);
});

test('Nyquist is respected: a 30 Hz stream is analysed on a 25 Hz grid with the vehicle band marked unobservable', () => {
  const s = D.synth({ seconds: 6, rateHz: 30, components: [{ hz: 6, amp: 1, axis: [1, 0, 0] }] });
  const r = D.analyzeWindow(s);
  assert.equal(r.status, 'ok');
  assert.equal(r.fs, 25);
  assert.equal(r.features.bands.vehicle, null, 'cannot measure 15–22 Hz below 30 Hz sampling');
  assert.ok(r.features.bands.total > 0);
  assert.ok(D.BANDS.total[1] < 25, 'total band stops below the 25 Hz Nyquist of the default grid');
});

test('quality gates reject slow, gappy, short, non-monotonic and invalid streams with explicit reasons', () => {
  const base = D.synth({ seconds: 6, rateHz: 60, components: [{ hz: 5, amp: 1 }] });
  const reasons = s => D.analyzeWindow(s).reasons;
  assert.deepEqual(reasons(D.synth({ seconds: 6, rateHz: 10 })), ['rate_too_low']);
  assert.ok(reasons(base.filter((p, i) => i < 150 || i > 165)).includes('gap'));
  assert.ok(reasons(base.slice(-120)).includes('too_short'));
  const bad = base.slice(); bad[300] = { ...bad[300], t: bad[299].t - 5 };
  assert.ok(reasons(bad).includes('timestamps_not_increasing'));
  const nan = base.map((p, i) => (i % 20 === 0 ? { ...p, x: NaN } : p));
  assert.ok(reasons(nan).includes('invalid_values'));
  assert.equal(D.analyzeWindow([]).status, 'rejected');
});

test('features separate a narrow tremor-band line from broadband noise and from gait', () => {
  const tone = D.analyzeWindow(D.synth({ seconds: 6, rateHz: 60, components: [{ hz: 7, amp: 0.3, axis: [0.6, 0.8, 0] }], noise: 0.01 })).features;
  const noise = D.analyzeWindow(D.synth({ seconds: 6, rateHz: 60, noise: 0.3, seed: 3 })).features;
  const gait = D.analyzeWindow(D.synth({ seconds: 6, rateHz: 60, components: [{ hz: 1.8, amp: 2, axis: [0, 1, 0] }, { hz: 3.6, amp: 0.6, axis: [0, 1, 0] }], noise: 0.02 })).features;
  assert.ok(tone.ratios.tremorTotal > 0.9 && tone.entropy < 0.3 && tone.sharpnessQ > 10 && tone.prominenceDb > 20);
  assert.ok(noise.entropy > 0.85 && noise.prominenceDb < 15, `noise entropy ${noise.entropy}`);
  assert.ok(gait.ratios.gaitTotal > 0.8 && gait.ratios.tremorGait < 0.05);
  assert.ok(Math.abs(tone.rms - 0.3 / Math.SQRT2) < 0.02);
});

test('feature frame: versioned, no raw samples, no identifiers except the shift id', () => {
  const r = D.analyzeWindow(D.synth({ seconds: 6, rateHz: 60, components: [{ hz: 7, amp: 0.3 }] }));
  const f = D.featureFrame(r, { shiftId: 'sh_test' });
  assert.equal(f.schema, 'kanpan.frame.v2');
  assert.equal(f.fs_hz, 50);
  assert.equal(f.quality.ok, true);
  const json = JSON.stringify(f);
  assert.ok(json.length < 900, 'compact: ' + json.length);
  assert.ok(!/"x"|"samples"|"window"/.test(json));
  for (const k of ['band_gait', 'band_tremor', 'band_vehicle', 'band_total', 'ratio_tremor_total', 'ratio_tremor_gait', 'peak_hz', 'peak_q', 'rms']) assert.ok(k in f.imu, k);
  const rej = D.featureFrame(D.analyzeWindow(D.synth({ seconds: 6, rateHz: 10 })), { shiftId: 's' });
  assert.equal(rej.quality.ok, false);
  assert.equal(rej.imu, null);
});

test('timing stats and jitter histogram describe the stream honestly', () => {
  const s = D.synth({ seconds: 3, rateHz: 60, jitterMs: 2, seed: 4 });
  const st = D.streamStats(s);
  assert.ok(Math.abs(st.rateHz - 60) < 2);
  assert.ok(st.dtP95Ms >= st.dtMedianMs);
  const h = D.dtHistogram(s);
  assert.equal(h.reduce((a, b) => a + b.count, 0), s.length - 1);
  const gappy = s.filter((p, i) => i < 50 || i > 60);
  const g = D.streamStats(gappy);
  assert.equal(g.gaps, 1);
  assert.ok(g.missing >= 9);
});

test('artifact flags mark impulsive bumps without deciding anything', () => {
  const s = D.synth({ seconds: 5, rateHz: 50, noise: 0.05 });
  s[150] = { ...s[150], x: s[150].x + 30 };
  const r = D.analyzeWindow(s);
  assert.ok(r.artifacts.flags.includes('impulsive'));
  assert.ok(Number.isFinite(r.computeMs));
});

test('spectrogram rows cover 0–24 Hz and are null for rejected windows', () => {
  const ok = D.spectrogramRow(D.analyzeWindow(D.synth({ seconds: 5, rateHz: 50, components: [{ hz: 8, amp: 1 }] })));
  assert.equal(ok.values.length, 48);
  const k = ok.values.indexOf(Math.max(...ok.values));
  assert.equal(k, 16, '8 Hz lands in the 8.0–8.5 Hz row');
  assert.equal(D.spectrogramRow(D.analyzeWindow([])).values, null);
});
