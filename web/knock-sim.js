// Synthetic phone-motion generator for testing the knock detector.
// Every clip is labelled synthetic. Parameters are plausible engineering
// guesses, not measurements; real-phone recordings must replace them.
//
// Model: physical acceleration evaluated at 1 kHz, passed through a one-pole
// 40 Hz low-pass (sensor bandwidth), then read the way a browser delivers
// devicemotion: about every 16.7 ms with timing jitter. Gravity is included
// and slowly tilts, as for a hand-held phone.
(function () {
  'use strict';
  const G = 9.81;

  function rng(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const between = (r, lo, hi) => lo + (hi - lo) * r();
  function gauss(r) { let u = 0, v = 0; while (!u) u = r(); while (!v) v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }
  function unit(r) { const v = [gauss(r), gauss(r), gauss(r)]; const n = Math.hypot(...v) || 1; return v.map(x => x / n); }

  // A component returns [ax, ay, az] at time t (seconds).
  function damped(t0, amp, f, tau, dir) {
    return t => {
      const dt = t - t0;
      if (dt < 0 || dt > 8 * tau) return null;
      const a = amp * Math.exp(-dt / tau) * Math.sin(2 * Math.PI * f * dt);
      return [a * dir[0], a * dir[1], a * dir[2]];
    };
  }
  // A knock on the back of a hand-held phone: the hand-and-phone spring
  // (15–25 Hz, ~40 ms) plus a short high-frequency ring the sensor filters out.
  function knock(r, t0, amp) {
    const dir = unit(r).map((x, i) => (i === 2 ? 2.5 + x : x)); // mostly along the screen normal
    const n = Math.hypot(...dir);
    const d = dir.map(x => x / n);
    const body = damped(t0, amp, between(r, 15, 25), between(r, 0.025, 0.05), d);
    const ring = damped(t0, amp * 0.6, between(r, 150, 250), 0.004, d);
    return t => { const a = body(t), b = ring(t); if (!a && !b) return null; return [0, 1, 2].map(i => (a ? a[i] : 0) + (b ? b[i] : 0)); };
  }

  function scene(seed, seconds, build) {
    const r = rng(seed);
    const parts = [];
    const tilt = { f: between(r, 0.1, 0.4), a: between(r, 0.05, 0.25), p: r() * 6.28 };
    const g0 = unit(r).map((x, i) => (i === 1 ? 3 + x : x));
    const gn = Math.hypot(...g0);
    const gdir = g0.map(x => x / gn);
    const noise = 0.02;
    const tremor = { f: between(r, 8, 12), a: between(r, 0.01, 0.06), dir: unit(r) };
    const meta = build({ r, parts, between: (lo, hi) => between(r, lo, hi), unit: () => unit(r), knock: (t0, amp) => parts.push(knock(r, t0, amp)), damped: (...a) => parts.push(damped(...a)), add: fn => parts.push(fn) }) || {};
    // 1 kHz physics, 40 Hz sensor low-pass, ~60 Hz delivery with jitter.
    const fs = 1000;
    const alpha = 1 - Math.exp(-2 * Math.PI * 40 / fs);
    const lp = [0, 0, 0];
    const out = [];
    let nextRead = 0;
    const period = meta.periodMs || 1000 / 60;
    for (let i = 0; i <= seconds * fs; i++) {
      const t = i / fs;
      const ang = tilt.a * Math.sin(2 * Math.PI * tilt.f * t + tilt.p);
      const g = [gdir[0] * Math.cos(ang) - gdir[1] * Math.sin(ang), gdir[0] * Math.sin(ang) + gdir[1] * Math.cos(ang), gdir[2]].map(x => x * G);
      const tr = tremor.a * Math.sin(2 * Math.PI * tremor.f * t);
      const a = [g[0] + tr * tremor.dir[0], g[1] + tr * tremor.dir[1], g[2] + tr * tremor.dir[2]];
      for (const p of parts) { const v = p(t); if (v) { a[0] += v[0]; a[1] += v[1]; a[2] += v[2]; } }
      for (let k = 0; k < 3; k++) lp[k] += alpha * (a[k] - lp[k]);
      const ms = t * 1000;
      if (ms >= nextRead) {
        out.push({ t: ms, x: lp[0] + noise * gauss(r), y: lp[1] + noise * gauss(r), z: lp[2] + noise * gauss(r) });
        nextRead = ms + period + between(r, -2.5, 2.5);
      }
    }
    return { samples: out, ...meta };
  }

  // ---- scenarios ----
  // spread: 'dev' uses the ranges thresholds were tuned on; 'test' uses wider
  // ranges and different seeds, held out from tuning.
  const SC = {
    // positives: quiet hand, then exactly three knocks, then quiet
    knocks3(seed, spread = 'dev') {
      return scene(seed, 6, s => {
        const lo = spread === 'test' ? 4.5 : 7, hi = spread === 'test' ? 22 : 15;
        let t = s.between(2, 2.6);
        const times = [], amps = [];
        for (let i = 0; i < 3; i++) { const a = s.between(lo, hi); s.knock(t, a); times.push(t); amps.push(a); t += s.between(spread === 'test' ? 0.17 : 0.22, spread === 'test' ? 0.62 : 0.5); }
        return { label: 'three knocks', expect: 1, times, amps };
      });
    },
    knocks2(seed) { return scene(seed, 6, s => { let t = 2.2; for (let i = 0; i < 2; i++) { s.knock(t, s.between(7, 15)); t += 0.35; } return { label: 'two knocks', expect: 0 }; }); },
    knocks4(seed) { return scene(seed, 6, s => { let t = 2.2; for (let i = 0; i < 4; i++) { s.knock(t, s.between(7, 15)); t += 0.3; } return { label: 'four knocks', expect: 0 }; }); },
    knocksSlow(seed) { return scene(seed, 8, s => { let t = 2.2; for (let i = 0; i < 3; i++) { s.knock(t, s.between(7, 15)); t += s.between(0.9, 1.4); } return { label: 'three slow knocks', expect: 0 }; }); },
    // interference: should never produce a check-in
    walking(seed, seconds = 60) {
      return scene(seed, seconds, s => {
        const f = s.between(1.5, 2.3), a1 = s.between(1, 3), dir = s.unit(), ph = s.between(0, 6);
        s.add(t => { const v = a1 * Math.sin(2 * Math.PI * f * t + ph) + 0.4 * a1 * Math.sin(4 * Math.PI * f * t); return dir.map(d => d * v); });
        for (let t = s.between(0, 0.5); t < seconds; t += 1 / f * s.between(0.93, 1.07)) s.damped(t, s.between(2, 9), s.between(12, 25), s.between(0.02, 0.05), s.unit());
        return { label: 'walking with phone in hand', expect: 0 };
      });
    },
    scooterIdle(seed, seconds = 60) {
      return scene(seed, seconds, s => {
        const rpm = s.between(1200, 2100), f = rpm / 120, a = s.between(0.4, 2.5), dir = s.unit(), dir2 = s.unit();
        s.add(t => { const v = a * Math.sin(2 * Math.PI * f * t), w = 0.5 * a * Math.sin(4 * Math.PI * f * t + 1); return [0, 1, 2].map(i => dir[i] * v + dir2[i] * w); });
        for (let t = 0; t < seconds; t += s.between(1, 6)) s.damped(t, s.between(1, 4), s.between(8, 15), 0.05, s.unit());
        return { label: 'parked scooter, engine idling, phone on the seat or in hand', expect: 0 };
      });
    },
    riding(seed, seconds = 60) {
      return scene(seed, seconds, s => {
        const f = s.between(3000, 6000) / 120, a = s.between(1, 4), dir = s.unit();
        s.add(t => dir.map(d => d * a * Math.sin(2 * Math.PI * f * t)));
        const sway = s.between(0.5, 1.5), sdir = s.unit();
        s.add(t => sdir.map(d => d * sway * Math.sin(2 * Math.PI * 0.7 * t)));
        for (let t = s.between(0, 1); t < seconds; t += -Math.log(1 - s.r()) / s.between(0.3, 2)) s.damped(t, s.between(3, 15), s.between(6, 14), s.between(0.04, 0.1), s.unit());
        return { label: 'riding (handlebar mount)', expect: 0 };
      });
    },
    screenTaps(seed, seconds = 60) {
      return scene(seed, seconds, s => {
        for (let t = s.between(0, 1); t < seconds; t += s.between(0.15, 1.2)) s.damped(t, s.between(0.5, 3), s.between(20, 35), 0.02, s.unit().map((x, i) => (i === 2 ? 3 : x)));
        return { label: 'typing and tapping on the screen', expect: 0 };
      });
    },
    handling(seed, seconds = 60) {
      return scene(seed, seconds, s => {
        for (let t = s.between(0.5, 2); t < seconds; t += s.between(1.5, 6)) {
          const dir = s.unit(), amp = s.between(3, 12), dur = s.between(0.3, 0.8);
          s.add(tt => { const d = tt - t; if (d < 0 || d > dur) return null; const v = amp * Math.sin(Math.PI * d / dur) * Math.sin(2 * Math.PI * d / dur); return dir.map(x => x * v); });
          if (s.r() < 0.5) s.damped(t + dur, s.between(4, 14), s.between(15, 30), 0.03, s.unit()); // set down on a counter
        }
        return { label: 'picking up and putting down the phone', expect: 0 };
      });
    },
    quiet(seed, seconds = 60) { return scene(seed, seconds, () => ({ label: 'held still', expect: 0 })); },
    slowStream(seed) { return scene(seed, 8, s => { let t = 2.2; for (let i = 0; i < 3; i++) { s.knock(t, 12); t += 0.35; } return { label: 'three knocks, but a 20 Hz sensor stream', expect: 0, periodMs: 50 }; }); }
  };

  const api = { rng, scene, scenarios: SC };
  if (typeof module !== 'undefined') module.exports = api;
  else window.kanpanKnockSim = api;
})();
