// Kanpan DSP: from irregular phone samples to explainable spectral features.
//
// Pipeline for one analysis window (default 4 s, hop 2 s = 50 % overlap):
//   1. validate timestamps and values; measure rate, jitter, gaps
//   2. choose the analysis grid: 50 Hz when the stream supports it
//   3. linear interpolation onto a 4x finer uniform grid, then a zero-phase
//      windowed-sinc low-pass (Blackman) below the new Nyquist, then
//      decimation by 4. This is the anti-aliasing step: without it, phone
//      content between 25 Hz and the input Nyquist would fold into 0–25 Hz
//      when 60 Hz data are put on a 50 Hz grid. It cannot undo aliasing that
//      already happened inside the phone's own sensor.
//   4. per-axis linear detrend (removes gravity and slow tilt)
//   5. periodic Hann window, radix-2 FFT (zero-padded), one-sided PSD in
//      (m/s²)²/Hz, normalised so that summing PSD·df over 0..fs/2 equals the
//      windowed-power estimate of the signal variance (Parseval, checked in
//      tests)
//   6. P_total(f) = P_x(f) + P_y(f) + P_z(f). The magnitude |a| is never
//      transformed: rectifying before the FFT doubles frequencies (3 Hz → 6 Hz).
//   7. band powers, ratios, peak, prominence, sharpness, entropy, SNR.
//
// Bands are hypotheses to be validated, not physiology:
//   posture 0.1–1 Hz, gait 1–3 Hz, candidate tremor 4–12 Hz,
//   vehicle 15–22 Hz, total 0.5–22 Hz (the 25 Hz Nyquist of a 50 Hz grid,
//   less the anti-aliasing transition band, which is not trusted). The original plan said "total up to 30 Hz" on a 50 Hz
//   grid, which is above Nyquist; corrected here (docs/SIGNAL.md §5).
(function () {
  'use strict';

  const BANDS = Object.freeze({
    posture: [0.1, 1],
    gait: [1, 3],
    tremor: [4, 12],
    vehicle: [15, 22],
    total: [0.5, 22]
  });

  const DEFAULTS = Object.freeze({
    fs: 50,              // analysis grid, Hz
    windowS: 4,
    hopS: 2,
    upsample: 4,         // intermediate grid factor for anti-aliasing
    aaTaps: 241,         // FIR length on the intermediate grid (odd)
    aaCutoffFrac: 0.45,  // -6 dB point as a fraction of the analysis fs (22.5 Hz at 50 Hz):
                         // < 0.2 dB loss to 21 Hz, > 75 dB rejection from 25 Hz
    minRateFrac: 0.94,   // need >= 47 Hz for a 50 Hz grid
    maxGapMs: 100,
    maxP95Ms: 40,
    minCoverage: 0.95,
    peakLo: 0.5,
    peakHi: 20,
    eps: 1e-12
  });

  // ---------- basic helpers ----------
  const isPow2 = n => n > 0 && (n & (n - 1)) === 0;
  const nextPow2 = n => { let p = 1; while (p < n) p <<= 1; return p; };
  function quantile(values, q) {
    if (!values.length) return NaN;
    const a = Float64Array.from(values).sort();
    const pos = (a.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
    return a[lo] + (a[hi] - a[lo]) * (pos - lo);
  }

  // In-place iterative radix-2 Cooley–Tukey FFT.
  function fft(re, im) {
    const n = re.length;
    if (!isPow2(n) || im.length !== n) throw new Error('fft length must be a power of two');
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = -2 * Math.PI / len;
      const wr = Math.cos(ang), wi = Math.sin(ang);
      for (let i = 0; i < n; i += len) {
        let cr = 1, ci = 0;
        for (let k = 0; k < len / 2; k++) {
          const a = i + k, b = a + len / 2;
          const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
          re[b] = re[a] - xr; im[b] = im[a] - xi;
          re[a] += xr; im[a] += xi;
          const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
        }
      }
    }
  }

  // Periodic ("DFT-even") Hann, the right choice for spectral analysis.
  function hann(n) {
    const w = new Float64Array(n);
    for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n);
    return w;
  }

  // Windowed-sinc low-pass, Blackman window, unity DC gain.
  const firCache = new Map();
  function lowpassFir(taps, cutoffHz, fs) {
    const key = taps + ':' + cutoffHz + ':' + fs;
    if (firCache.has(key)) return firCache.get(key);
    const h = new Float64Array(taps);
    const m = (taps - 1) / 2, fc = cutoffHz / fs;
    let sum = 0;
    for (let i = 0; i < taps; i++) {
      const x = i - m;
      const sinc = x === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x);
      const w = 0.42 - 0.5 * Math.cos(2 * Math.PI * i / (taps - 1)) + 0.08 * Math.cos(4 * Math.PI * i / (taps - 1));
      h[i] = sinc * w; sum += h[i];
    }
    for (let i = 0; i < taps; i++) h[i] /= sum;
    firCache.set(key, h);
    return h;
  }
  // Magnitude response of an FIR at f (for tests and the evidence screen).
  function firGain(h, f, fs) {
    let re = 0, im = 0;
    for (let i = 0; i < h.length; i++) { re += h[i] * Math.cos(2 * Math.PI * f * i / fs); im -= h[i] * Math.sin(2 * Math.PI * f * i / fs); }
    return Math.hypot(re, im);
  }

  // ---------- stream statistics ----------
  // samples: [{t (ms), x, y, z}] in m/s². Returns timing quality numbers.
  function streamStats(samples, { maxGapMs = DEFAULTS.maxGapMs } = {}) {
    const n = samples.length;
    let invalid = 0, nonMonotonic = 0;
    const dts = [];
    let prevT = null;
    for (const s of samples) {
      if (!s || !Number.isFinite(s.t) || !Number.isFinite(s.x) || !Number.isFinite(s.y) || !Number.isFinite(s.z)) { invalid++; continue; }
      if (prevT != null) { const dt = s.t - prevT; if (dt <= 0) { nonMonotonic++; continue; } dts.push(dt); }
      prevT = s.t;
    }
    const median = quantile(dts, 0.5);
    const mean = dts.length ? dts.reduce((a, b) => a + b, 0) / dts.length : NaN;
    const sd = dts.length > 1 ? Math.sqrt(dts.reduce((a, b) => a + (b - mean) ** 2, 0) / (dts.length - 1)) : NaN;
    const gaps = dts.filter(d => d > maxGapMs || (Number.isFinite(median) && d > 3 * median));
    const span = dts.reduce((a, b) => a + b, 0);
    // Samples missing relative to the median period (lost events, throttling).
    const expected = Number.isFinite(median) && median > 0 ? Math.round(span / median) : 0;
    return {
      n, valid: dts.length + (prevT != null ? 1 : 0), invalid, nonMonotonic,
      rateHz: Number.isFinite(median) && median > 0 ? 1000 / median : 0,
      meanRateHz: Number.isFinite(mean) && mean > 0 ? 1000 / mean : 0,
      dtMedianMs: median, dtP95Ms: quantile(dts, 0.95), dtMaxMs: dts.length ? Math.max(...dts) : NaN,
      jitterMs: sd, gaps: gaps.length, missing: Math.max(0, expected - dts.length), spanMs: span
    };
  }

  // Histogram of inter-sample intervals, for the jitter chart.
  function dtHistogram(samples, { binMs = 1, maxMs = 60 } = {}) {
    const bins = new Array(Math.ceil(maxMs / binMs) + 1).fill(0);
    for (let i = 1; i < samples.length; i++) {
      const dt = samples[i].t - samples[i - 1].t;
      if (!(dt > 0)) continue;
      bins[Math.min(bins.length - 1, Math.floor(dt / binMs))]++;
    }
    return bins.map((count, i) => ({ fromMs: i * binMs, toMs: (i + 1) * binMs, count, overflow: i === bins.length - 1 }));
  }

  // ---------- resampling ----------
  // Linear interpolation of one axis at uniformly spaced times.
  function interpAxis(samples, axis, t0, dtMs, count) {
    const out = new Float64Array(count);
    let j = 1;
    for (let i = 0; i < count; i++) {
      const t = t0 + i * dtMs;
      while (j < samples.length - 1 && samples[j].t < t) j++;
      const a = samples[j - 1], b = samples[j];
      const span = b.t - a.t;
      const u = span > 0 ? Math.min(1, Math.max(0, (t - a.t) / span)) : 0;
      out[i] = a[axis] + (b[axis] - a[axis]) * u;
    }
    return out;
  }

  // Zero-phase FIR (symmetric kernel, centred), edge-padded with the end values.
  function filtfiltSym(x, h) {
    const m = (h.length - 1) / 2, n = x.length;
    const y = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let acc = 0;
      for (let k = 0; k < h.length; k++) {
        let idx = i + k - m;
        if (idx < 0) idx = 0; else if (idx >= n) idx = n - 1;
        acc += h[k] * x[idx];
      }
      y[i] = acc;
    }
    return y;
  }

  // Resamples the most recent `seconds` of clean samples onto a uniform grid.
  // Returns { fs, t0, x, y, z, antiAliased } or { error }.
  function resample(samples, { fs = DEFAULTS.fs, seconds = DEFAULTS.windowS, endT, antiAlias = true, upsample = DEFAULTS.upsample, aaTaps = DEFAULTS.aaTaps, aaCutoffFrac = DEFAULTS.aaCutoffFrac } = {}) {
    const clean = samples.filter(s => s && [s.t, s.x, s.y, s.z].every(Number.isFinite));
    if (clean.length < 2) return { error: 'too_few_samples' };
    const end = endT ?? clean[clean.length - 1].t;
    const start = end - seconds * 1000;
    if (clean[0].t > start + 1e-6) return { error: 'too_short' };
    const n = Math.round(seconds * fs);
    const dt = 1000 / fs;
    let out;
    if (antiAlias) {
      const fi = fs * upsample, dti = 1000 / fi;
      const h = lowpassFir(aaTaps, aaCutoffFrac * fs, fi);
      const m = (aaTaps - 1) / 2;
      // Extend the fine grid by half a kernel on each side when data exist,
      // so the window's edges are filtered with real neighbours.
      const pre = Math.min(m, Math.floor((start - clean[0].t) / dti));
      const fine0 = start - pre * dti;
      const fineN = pre + n * upsample + m;
      out = ['x', 'y', 'z'].map(axis => {
        const fine = interpAxis(clean, axis, fine0, dti, fineN);
        const f = filtfiltSym(fine, h);
        const o = new Float64Array(n);
        for (let i = 0; i < n; i++) o[i] = f[pre + i * upsample];
        return o;
      });
    } else {
      out = ['x', 'y', 'z'].map(axis => interpAxis(clean, axis, start, dt, n));
    }
    return { fs, t0: start, x: out[0], y: out[1], z: out[2], antiAliased: !!antiAlias };
  }

  // ---------- spectra ----------
  function detrend(x) {
    const n = x.length;
    let st = 0, sx = 0, stt = 0, stx = 0;
    for (let i = 0; i < n; i++) { st += i; sx += x[i]; stt += i * i; stx += i * x[i]; }
    const den = n * stt - st * st;
    const b = den ? (n * stx - st * sx) / den : 0;
    const a = (sx - b * st) / n;
    const y = new Float64Array(n);
    for (let i = 0; i < n; i++) y[i] = x[i] - (a + b * i);
    return y;
  }

  // One-sided PSD of one real channel, (units²)/Hz, Hann window, zero-padded.
  function psd(x, fs, { nfft } = {}) {
    const n = x.length;
    const N = nfft || nextPow2(n);
    const w = hann(n);
    let s2 = 0;
    const re = new Float64Array(N), im = new Float64Array(N);
    for (let i = 0; i < n; i++) { re[i] = x[i] * w[i]; s2 += w[i] * w[i]; }
    fft(re, im);
    const half = N / 2;
    const p = new Float64Array(half + 1);
    const scale = 1 / (fs * s2);
    for (let k = 0; k <= half; k++) {
      const v = (re[k] * re[k] + im[k] * im[k]) * scale;
      p[k] = k === 0 || k === half ? v : 2 * v;
    }
    return { psd: p, df: fs / N, nfft: N, enbwHz: fs * s2 / (w.reduce((a, b) => a + b, 0) ** 2) * n / n };
  }

  function bandPower(p, df, lo, hi) {
    let s = 0;
    const k0 = Math.max(0, Math.ceil(lo / df - 1e-9)), k1 = Math.min(p.length - 1, Math.floor(hi / df + 1e-9));
    for (let k = k0; k <= k1; k++) s += p[k];
    return s * df;
  }

  // Features of one uniform three-axis window.
  function analyzeUniform(win, opts = {}) {
    const o = { ...DEFAULTS, ...opts };
    const fs = win.fs;
    const axes = ['x', 'y', 'z'].map(k => detrend(win[k]));
    const spectra = axes.map(a => psd(a, fs));
    const { df } = spectra[0];
    const total = new Float64Array(spectra[0].psd.length);
    for (const s of spectra) for (let k = 0; k < total.length; k++) total[k] += s.psd[k];
    let variance = 0;
    for (const a of axes) { let v = 0; for (const x of a) v += x * x; variance += v / a.length; }
    const nyq = fs / 2;
    const clip = ([lo, hi]) => [lo, Math.min(hi, nyq - df)];
    const bands = {};
    for (const [name, range] of Object.entries(o.bands || BANDS)) {
      const [lo, hi] = clip(range);
      bands[name] = hi > lo ? bandPower(total, df, lo, hi) : null; // null = not observable at this fs
    }
    const eps = o.eps;
    const ratios = {
      tremorTotal: bands.total > eps ? bands.tremor / bands.total : null,
      tremorGait: bands.gait > eps ? bands.tremor / bands.gait : (bands.tremor > eps ? Infinity : null),
      gaitTotal: bands.total > eps ? bands.gait / bands.total : null,
      vehicleTotal: bands.total > eps && bands.vehicle != null ? bands.vehicle / bands.total : null,
      postureTotal: bands.total > eps && bands.posture != null ? bands.posture / (bands.total + bands.posture) : null
    };
    // Peak in [peakLo, peakHi], refined by parabolic interpolation on log power.
    const k0 = Math.ceil(o.peakLo / df), k1 = Math.min(total.length - 2, Math.floor(Math.min(o.peakHi, nyq) / df));
    let kp = k0;
    for (let k = k0; k <= k1; k++) if (total[k] > total[kp]) kp = k;
    let peakHz = kp * df;
    if (kp > 0 && kp < total.length - 1 && total[kp] > eps) {
      const a = Math.log(total[kp - 1] + eps), b = Math.log(total[kp] + eps), c = Math.log(total[kp + 1] + eps);
      const den = a - 2 * b + c;
      if (den < 0) peakHz = (kp + 0.5 * (a - c) / den) * df;
    }
    const inBand = Array.from(total.slice(k0, k1 + 1));
    const med = quantile(inBand, 0.5);
    const prominenceDb = 10 * Math.log10((total[kp] + eps) / (med + eps));
    // Sharpness Q = f_peak / half-power bandwidth.
    let lo = kp, hi = kp;
    while (lo > k0 && total[lo] > total[kp] / 2) lo--;
    while (hi < k1 && total[hi] > total[kp] / 2) hi++;
    const fwhm = Math.max(df, (hi - lo) * df);
    const sharpnessQ = peakHz / fwhm;
    // Normalised spectral entropy over the peak search band (0 = one line, 1 = flat).
    const sumBand = inBand.reduce((a, b) => a + b, 0);
    let H = 0;
    if (sumBand > eps) for (const v of inBand) { const q = v / sumBand; if (q > 0) H -= q * Math.log(q); }
    const entropy = inBand.length > 1 && sumBand > eps ? H / Math.log(inBand.length) : null;
    return {
      fs, df, nyquist: nyq, spectrum: total, perAxis: spectra.map(s => s.psd),
      rms: Math.sqrt(variance), bands, ratios,
      peakHz, peakPower: total[kp], prominenceDb, sharpnessQ, entropy, fwhmHz: fwhm
    };
  }

  // Quality gates applied before any feature is trusted. Returns the reasons
  // a window must be rejected (empty = accepted).
  function qualityGates(stats, { fs = DEFAULTS.fs, windowS = DEFAULTS.windowS, minRateFrac = DEFAULTS.minRateFrac, maxGapMs = DEFAULTS.maxGapMs, maxP95Ms = DEFAULTS.maxP95Ms, minCoverage = DEFAULTS.minCoverage } = {}) {
    const reasons = [];
    if (stats.valid < 2) reasons.push('no_samples');
    else {
      if (stats.rateHz < fs * minRateFrac) reasons.push('rate_too_low');
      if (stats.dtMaxMs > maxGapMs) reasons.push('gap');
      if (stats.dtP95Ms > maxP95Ms) reasons.push('jitter');
      if (stats.spanMs < windowS * 1000 * minCoverage) reasons.push('too_short');
      if (stats.nonMonotonic > 0) reasons.push('timestamps_not_increasing');
      if (stats.invalid > 0.02 * stats.n) reasons.push('invalid_values');
    }
    return reasons;
  }

  // Chooses the analysis grid the stream can honestly support.
  function chooseFs(rateHz, preferred = DEFAULTS.fs) {
    for (const fs of [preferred, 40, 25, 20]) if (fs <= preferred && rateHz >= fs * DEFAULTS.minRateFrac) return fs;
    return null;
  }

  // Impulsive artifacts (bumps, drops): crest factor and kurtosis of the
  // high-passed signal energy. Flags, never decides.
  function artifactFlags(win) {
    const e = new Float64Array(win.x.length);
    const ax = ['x', 'y', 'z'].map(k => detrend(win[k]));
    for (let i = 0; i < e.length; i++) e[i] = Math.hypot(ax[0][i], ax[1][i], ax[2][i]);
    let s = 0, s2 = 0, s4 = 0, mx = 0;
    for (const v of e) { s += v; s2 += v * v; mx = Math.max(mx, v); }
    const n = e.length, mean = s / n, rms = Math.sqrt(s2 / n);
    for (const v of e) s4 += (v - mean) ** 4;
    const varc = s2 / n - mean * mean;
    const kurt = varc > 1e-12 ? (s4 / n) / (varc * varc) : 0;
    const crest = rms > 1e-9 ? mx / rms : 0;
    const flags = [];
    if (crest > 6) flags.push('impulsive');
    if (mx > 40) flags.push('large_impact');
    return { crest, kurtosis: kurt, peakAbs: mx, flags };
  }

  // The full pipeline for the latest window of a raw stream.
  function analyzeWindow(samples, opts = {}) {
    const o = { ...DEFAULTS, ...opts };
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const end = o.endT ?? (samples.length ? samples[samples.length - 1].t : 0);
    const inWin = samples.filter(s => s && s.t > end - o.windowS * 1000 - 200 && s.t <= end);
    const stats = streamStats(inWin, o);
    const fs = chooseFs(stats.rateHz, o.fs);
    const reasons = fs ? qualityGates(stats, { ...o, fs }) : ['rate_too_low'];
    const base = { t: end, stats, fs, reasons };
    if (reasons.length) return { ...base, status: 'rejected' };
    const win = resample(samples, { fs, seconds: o.windowS, endT: end, antiAlias: o.antiAlias !== false });
    if (win.error) return { ...base, status: 'rejected', reasons: [win.error] };
    const f = analyzeUniform(win, o);
    const art = artifactFlags(win);
    const ms = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    return { ...base, status: 'ok', features: f, artifacts: art, window: win, computeMs: ms };
  }

  // Versioned feature frame (no raw samples, no identifiers beyond shift id).
  const FRAME_SCHEMA = 'kanpan.frame.v2';
  function featureFrame(result, { shiftId = null, source = 'phone', motionState = null } = {}) {
    const f = result.features;
    const r6 = v => (v == null || !Number.isFinite(v) ? null : Math.round(v * 1e6) / 1e6);
    return {
      schema: FRAME_SCHEMA,
      shift_id: shiftId,
      source,
      t: Math.round(result.t),
      fs_hz: result.fs,
      window_s: DEFAULTS.windowS,
      imu: f ? {
        band_posture: r6(f.bands.posture), band_gait: r6(f.bands.gait), band_tremor: r6(f.bands.tremor),
        band_vehicle: r6(f.bands.vehicle), band_total: r6(f.bands.total),
        ratio_tremor_total: r6(f.ratios.tremorTotal), ratio_tremor_gait: f.ratios.tremorGait === Infinity ? null : r6(f.ratios.tremorGait),
        peak_hz: r6(f.peakHz), peak_q: r6(f.sharpnessQ), prominence_db: r6(f.prominenceDb), entropy: r6(f.entropy), rms: r6(f.rms)
      } : null,
      timing: { rate_hz: r6(result.stats.rateHz), dt_median_ms: r6(result.stats.dtMedianMs), dt_p95_ms: r6(result.stats.dtP95Ms), jitter_ms: r6(result.stats.jitterMs), gaps: result.stats.gaps },
      quality: { ok: result.status === 'ok', reasons: result.reasons.slice(0, 4), artifacts: result.artifacts ? result.artifacts.flags : [] },
      motion: motionState
    };
  }

  // Short-time spectrogram rows for display: one row per analysis window.
  function spectrogramRow(result, { maxHz = 24, bins = 48 } = {}) {
    if (result.status !== 'ok') return { t: result.t, values: null, reasons: result.reasons };
    const { spectrum, df } = result.features;
    const values = new Float64Array(bins);
    for (let b = 0; b < bins; b++) {
      const lo = b * maxHz / bins, hi = (b + 1) * maxHz / bins;
      values[b] = bandPower(spectrum, df, lo, hi - df / 2);
    }
    return { t: result.t, values, maxHz };
  }

  // Synthetic signal generator: labelled, deterministic, three axes.
  // components: [{ hz, amp, axis: [ux,uy,uz], phase }], plus gravity and noise.
  function synth({ seconds = 6, rateHz = 60, jitterMs = 0, components = [], gravity = [0, 9.81, 0], noise = 0, seed = 1 } = {}) {
    let a = seed >>> 0;
    const rnd = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const g = () => { let u = 0; while (!u) u = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd()); };
    const out = [];
    const period = 1000 / rateHz;
    for (let i = 0, t = 0; t <= seconds * 1000; i++) {
      const s = { t, x: gravity[0], y: gravity[1], z: gravity[2] };
      for (const c of components) {
        const v = c.amp * Math.sin(2 * Math.PI * c.hz * t / 1000 + (c.phase || 0));
        const u = c.axis || [1, 0, 0];
        s.x += v * u[0]; s.y += v * u[1]; s.z += v * u[2];
      }
      if (noise) { s.x += noise * g(); s.y += noise * g(); s.z += noise * g(); }
      out.push(s);
      t = (i + 1) * period + (jitterMs ? (rnd() * 2 - 1) * jitterMs : 0);
    }
    return out;
  }

  const api = { BANDS, DEFAULTS, FRAME_SCHEMA, fft, hann, lowpassFir, firGain, quantile, streamStats, dtHistogram, resample, detrend, psd, bandPower, analyzeUniform, qualityGates, chooseFs, artifactFlags, analyzeWindow, featureFrame, spectrogramRow, synth, nextPow2 };
  if (typeof module !== 'undefined') module.exports = api;
  else window.kanpanDSP = api;
})();
