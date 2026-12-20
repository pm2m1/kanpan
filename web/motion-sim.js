// Synthetic motion scenes for the evidence lab and tests. SYNTHETIC ONLY:
// every amplitude and frequency here is an engineering guess, not a
// measurement of a person. Real recordings (validation toolkit) replace them.
//
// A scene is a list of segments; each segment adds physics on top of a
// gravity vector that tilts slowly, then the stream is read like a phone
// (≈60 Hz with timing jitter).
(function () {
  'use strict';

  function rng(seed) {
    let a = seed >>> 0;
    return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  }
  function unit(r) { const v = [r() - 0.5, r() - 0.5, r() - 0.5]; const n = Math.hypot(...v) || 1; return v.map(x => x / n); }

  // Segment kinds and their (synthetic) physics.
  const KINDS = {
    still: () => () => [0, 0, 0],
    // narrowband line with slow amplitude modulation and small frequency wobble
    tremor: (r, p) => {
      const f = p.hz || 6 + 4 * r(), a = p.amp || 0.12, dir = unit(r), ph = r() * 6.28;
      // Instantaneous frequency f ± 0.15 Hz (slow wander): the phase is the
      // integral of 2π·f(t), so the line stays within ±0.15 Hz of f.
      return t => { const v = a * (0.8 + 0.2 * Math.sin(2 * Math.PI * 0.13 * t)) * Math.sin(2 * Math.PI * f * t - (0.15 / 0.05) * Math.cos(2 * Math.PI * 0.05 * t) + ph); return dir.map(d => d * v); };
    },
    walking: (r, p) => {
      const f = p.hz || 1.6 + 0.6 * r(), a = p.amp || 1.5 + r(), dir = unit(r), dir2 = unit(r);
      return t => { const s = Math.sin(2 * Math.PI * f * t), h = 0.4 * Math.sin(4 * Math.PI * f * t + 1), heel = Math.max(0, Math.sin(2 * Math.PI * f * t)) ** 12 * 3; return [0, 1, 2].map(i => dir[i] * a * (s + h) + dir2[i] * heel); };
    },
    vehicle: (r, p) => {
      const f = p.hz || 16 + 5 * r(), a = p.amp || 0.8, dir = unit(r), sway = unit(r);
      return t => [0, 1, 2].map(i => dir[i] * a * Math.sin(2 * Math.PI * f * t) + sway[i] * 0.3 * Math.sin(2 * Math.PI * 0.6 * t));
    },
    handling: (r) => {
      const events = []; for (let t = 0.3; t < 60; t += 1 + 3 * r()) events.push({ t, d: 0.3 + 0.5 * r(), a: 3 + 8 * r(), dir: unit(r) });
      return t => { const v = [0, 0, 0]; for (const e of events) { const d = t - e.t; if (d >= 0 && d <= e.d) { const s = e.a * Math.sin(Math.PI * d / e.d) * Math.sin(2 * Math.PI * d / e.d); for (let i = 0; i < 3; i++) v[i] += e.dir[i] * s; } } return v; };
    }
  };

  // segments: [{ kind, seconds, ...params }]
  function scene(segments, { seed = 1, rateHz = 60, jitterMs = 2.5, noise = 0.012, gaps = [] } = {}) {
    const r = rng(seed);
    const g0 = unit(r).map((x, i) => (i === 1 ? 3 + x : x)); const gn = Math.hypot(...g0); const gdir = g0.map(x => 9.81 * x / gn);
    let start = 0;
    const segs = segments.map(s => { const fn = KINDS[s.kind](r, s); const seg = { ...s, from: start, to: start + s.seconds, fn }; start += s.seconds; return seg; });
    const total = start;
    const out = [];
    const gauss = () => { let u = 0; while (!u) u = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r()); };
    for (let i = 0, t = 0; t < total * 1000; i++) {
      const ts = t / 1000;
      const seg = segs.find(s => ts >= s.from && ts < s.to);
      const inGap = gaps.some(([a, b]) => ts >= a && ts < b);
      if (!inGap) {
        const tilt = 0.05 * Math.sin(2 * Math.PI * 0.2 * ts);
        const v = seg.fn(ts - seg.from);
        out.push({ t, x: gdir[0] + tilt + v[0] + noise * gauss(), y: gdir[1] + v[1] + noise * gauss(), z: gdir[2] - tilt + v[2] + noise * gauss(), label: seg.kind });
      }
      t = (i + 1) * 1000 / rateHz + (r() * 2 - 1) * jitterMs;
    }
    return { samples: out, segments: segs.map(({ fn, ...s }) => s), synthetic: true, seconds: total };
  }

  const PRESETS = {
    still: [{ kind: 'still', seconds: 60 }],
    tremorAfterStill: [{ kind: 'still', seconds: 16 }, { kind: 'tremor', seconds: 44, hz: 7, amp: 0.12 }],
    tremorThenStop: [{ kind: 'still', seconds: 16 }, { kind: 'tremor', seconds: 40, hz: 8, amp: 0.12 }, { kind: 'still', seconds: 80 }],
    walking: [{ kind: 'still', seconds: 10 }, { kind: 'walking', seconds: 60 }],
    vehicle: [{ kind: 'still', seconds: 10 }, { kind: 'vehicle', seconds: 60 }],
    handling: [{ kind: 'still', seconds: 10 }, { kind: 'handling', seconds: 60 }]
  };

  const api = { scene, PRESETS, KINDS: Object.keys(KINDS) };
  if (typeof module !== 'undefined') module.exports = api;
  else window.kanpanMotionSim = api;
})();
