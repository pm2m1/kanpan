// Glove mode: three firm knocks on the phone = a check-in REQUEST, which the
// rider then confirms on a full-screen target (never sent automatically).
//
// Why: cold, gloved hands miss touch targets. A knock is a deliberate,
// voluntary act. It says nothing about the rider's body, only "I did this".
//
// Signal chain, per sample (input: devicemotion, m/s², any orientation):
//   1. one-pole high-pass per axis (fc 4 Hz, recomputed per sample from the
//      real timestamp gap, so browser jitter does not shift the cutoff);
//   2. energy e = hx² + hy² + hz². Summing per-axis power after a linear filter
//      is rotation invariant and never rectifies the raw signal (taking |a|
//      first is what turns 3 Hz into 6 Hz in the lab);
//   3. noise floor = median of e over the last 1.5 s (robust to the knocks
//      themselves, which are a few samples out of ~90);
//   4. adaptive threshold T = max(E_MIN, K × floor): a constant-false-alarm
//      style detector, as in radar, instead of one fixed number;
//   5. a knock is a rising crossing of T, then a refractory period;
//   6. a check-in is exactly three knocks, 120–700 ms apart, with quiet before
//      and after. Two, four or slow knocks do nothing.
// It abstains (says so, and detects nothing) when the floor is too high
// (walking, riding, engine vibration) or the sensor stream is too slow or gappy.
(function () {
  'use strict';

  const DEFAULTS = Object.freeze({
    hpHz: 4,          // high-pass for the noise floor and stillness checks
    knockHpHz: 10,    // high-pass for the knock energy itself (v2: separate from hpHz; see docs/SIGNAL.md §8)
    floorWindowMs: 1500,
    warmupMs: 1000,
    k: 30,            // threshold = k × median energy
    eMin: 2.5,        // (m/s²)² of ≥10 Hz motion (v2; v1 was 6 on the 4 Hz energy)
    floorMax: 0.8,    // (m/s²)²: above this, too much motion to listen
    grossLoHz: 1,
    grossHiHz: 4,
    stillFloor: 0.1,  // (m/s²)²: noise floor must stay below this for the whole triple (dev: held still p95 0.012, walking p05 0.11)
    grossMax: 0.6,    // (m/s²)²: median 1–4 Hz power over 1.5 s. Dev data: held still p99 0.42, walking p50 1.13
    minRateHz: 30,
    maxGapMs: 120,
    refractoryMs: 110,
    minGapMs: 120,
    maxGapBetweenMs: 700,
    quietBeforeMs: 500,
    quietAfterMs: 800, // must exceed maxGapBetweenMs, or a slow triple splits
    maxPulseMs: 90,    // a knock is an impulse; handling the phone stays loud for longer
    count: 3,
    cooldownMs: 2000
  });

  function median(values) {
    const a = values.slice().sort((x, y) => x - y);
    const n = a.length;
    if (!n) return 0;
    return n % 2 ? a[(n - 1) >> 1] : 0.5 * (a[n / 2 - 1] + a[n / 2]);
  }

  function createKnockDetector(options) {
    const o = { ...DEFAULTS, ...(options || {}) };
    let gross = 0, lastE = 0;
    let prev, hp, hk, lpA, lpB, startT, rateDt, history, groupFloor, knocks, lastKnockT, lastPatternT, status, above, aboveSince, dirty, lastQuietBreakT, floor, threshold;

    function reset() {
      prev = null; hp = [0, 0, 0]; hk = [0, 0, 0]; lpA = null; lpB = null; startT = null; rateDt = null;
      history = []; knocks = []; groupFloor = 0; lastKnockT = -Infinity; lastPatternT = -Infinity;
      status = 'warming-up'; above = false; aboveSince = 0; dirty = false; lastQuietBreakT = -Infinity; floor = 0; threshold = o.eMin;
    }
    reset();

    function setStatus(next, out, t) {
      if (next !== status) { status = next; out.push({ type: 'status', status, t }); }
    }

    // Returns the events this sample produced.
    function push(sample) {
      const out = [];
      const t = sample && sample.t;
      const v = sample && [sample.x, sample.y, sample.z];
      if (!Number.isFinite(t) || !v.every(Number.isFinite)) return out;
      if (prev && t <= prev.t) return out;
      if (!prev) { prev = { t, v }; startT = t; return out; }
      const dt = t - prev.t;
      if (dt > o.maxGapMs) {
        // A gap breaks the filter and any pattern in progress.
        prev = { t, v }; hp = [0, 0, 0]; hk = [0, 0, 0]; lpA = null; lpB = null; history = []; knocks = []; startT = t; above = false;
        setStatus('sensor-unreliable', out, t);
        return out;
      }
      rateDt = rateDt == null ? dt : rateDt + 0.05 * (dt - rateDt);
      const rc = 1 / (2 * Math.PI * o.hpHz);
      const alpha = rc / (rc + dt / 1000);
      const rck = 1 / (2 * Math.PI * o.knockHpHz);
      const alphaK = rck / (rck + dt / 1000);
      let ef = 0, e = 0;
      for (let i = 0; i < 3; i++) {
        hp[i] = alpha * (hp[i] + v[i] - prev.v[i]);
        hk[i] = alphaK * (hk[i] + v[i] - prev.v[i]);
        ef += hp[i] * hp[i];
        e += hk[i] * hk[i];
      }
      // Gross motion, about 1–4 Hz (walking, swaying): difference of two
      // second-order low-passes (each two one-poles in cascade).
      const bA = 1 - Math.exp(-2 * Math.PI * o.grossHiHz * dt / 1000), bB = 1 - Math.exp(-2 * Math.PI * o.grossLoHz * dt / 1000);
      if (!lpA) { lpA = [v.slice(), v.slice()]; lpB = [v.slice(), v.slice()]; }
      let g = 0;
      for (let i = 0; i < 3; i++) {
        lpA[0][i] += bA * (v[i] - lpA[0][i]); lpA[1][i] += bA * (lpA[0][i] - lpA[1][i]);
        lpB[0][i] += bB * (v[i] - lpB[0][i]); lpB[1][i] += bB * (lpB[0][i] - lpB[1][i]);
        g += (lpA[1][i] - lpB[1][i]) ** 2;
      }
      prev = { t, v };
      lastE = e;
      history.push({ t, e: ef, ek: e, g });
      while (history.length && history[0].t < t - o.floorWindowMs) history.shift();

      if (t - startT < o.warmupMs) { setStatus('warming-up', out, t); return out; }
      if (1000 / rateDt < o.minRateHz) { setStatus('sensor-unreliable', out, t); knocks = []; return out; }
      floor = median(history.map(h => h.e));
      gross = median(history.map(h => h.g));
      threshold = Math.max(o.eMin, o.k * median(history.map(h => h.ek)));
      if (floor > o.floorMax || gross > o.grossMax) {
        // Abstain: too much motion to tell a knock from a bump.
        setStatus('too-much-motion', out, t);
        knocks = []; above = false; dirty = false; lastQuietBreakT = t;
        return out;
      }
      if (t - lastPatternT < o.cooldownMs) { setStatus('cooldown', out, t); above = e > threshold; return out; }

      const isAbove = e > threshold;
      if (isAbove && !above) aboveSince = t;
      if (isAbove && t - aboveSince > o.maxPulseMs) {
        // Too long to be a knock: spoil any group in progress.
        dirty = true; lastQuietBreakT = t;
      }
      if (isAbove && !above && t - lastKnockT >= o.refractoryMs) {
        if (knocks.length && t - lastKnockT > o.maxGapBetweenMs) knocks = [];
        if (!knocks.length && t - lastKnockT < o.quietBeforeMs) {
          // Something happened just before: not a clean start.
          lastQuietBreakT = t;
        }
        if (!knocks.length) groupFloor = 0;
        knocks.push(t);
        lastKnockT = t;
        out.push({ type: 'knock', t, n: knocks.length, energy: e, threshold });
      }
      above = isAbove;
      if (knocks.length) groupFloor = Math.max(groupFloor, floor);
      if (!knocks.length && dirty && !isAbove) dirty = false; // spoilt with no group yet: quiet-before rule covers it

      if (knocks.length && t - lastKnockT >= o.quietAfterMs) {
        const gaps = knocks.slice(1).map((k, i) => k - knocks[i]);
        const cleanStart = knocks[0] - lastQuietBreakT >= o.quietBeforeMs;
        const still = groupFloor <= o.stillFloor;
        const ok = knocks.length === o.count && cleanStart && !dirty && still && gaps.every(g => g >= o.minGapMs && g <= o.maxGapBetweenMs);
        if (ok) { out.push({ type: 'pattern', t, knocks: knocks.slice() }); lastPatternT = t; }
        else out.push({ type: 'rejected', t, knocks: knocks.length, reason: knocks.length !== o.count ? 'count' : dirty ? 'long-pulse' : !still ? 'not-still' : !cleanStart ? 'not-quiet-before' : 'spacing' });
        lastQuietBreakT = Math.max(lastQuietBreakT, knocks[knocks.length - 1]);
        knocks = []; dirty = false;
      }
      setStatus(knocks.length ? 'hearing' : 'listening', out, t);
      return out;
    }

    // The page saw a touch or key press: a screen tap is not a knock. Spoils
    // any group in progress and requires fresh quiet before the next one.
    function touch(t) {
      if (!Number.isFinite(t)) return;
      lastQuietBreakT = Math.max(lastQuietBreakT, t);
      if (knocks.length) dirty = true;
    }

    return {
      push,
      touch,
      reset,
      get status() { return status; },
      get floor() { return floor; },
      get gross() { return gross; },
      get energy() { return lastE; },
      get threshold() { return threshold; },
      get knocks() { return knocks.length; },
      get rateHz() { return rateDt ? 1000 / rateDt : 0; },
      options: o
    };
  }

  // Runs a whole recording through a fresh detector.
  function detectAll(samples, options) {
    const d = createKnockDetector(options);
    const events = [];
    const trace = [];
    for (const s of samples) {
      for (const ev of d.push(s)) events.push(ev);
      trace.push({ t: s.t, e: d.energy, floor: d.floor, threshold: d.threshold, status: d.status });
    }
    return { events, trace, patterns: events.filter(e => e.type === 'pattern'), knocks: events.filter(e => e.type === 'knock') };
  }

  const api = { DEFAULTS, createKnockDetector, detectAll, median };
  if (typeof module !== 'undefined') module.exports = api;
  else window.kanpanKnock = api;
})();
