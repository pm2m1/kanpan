// Evaluates the knock detector on SYNTHETIC scenes (web/knock-sim.js).
//   node tools/knock-eval.mjs            # all splits, table
//   node tools/knock-eval.mjs --json     # machine-readable
//   node tools/knock-eval.mjs --v1       # the original (v1) thresholds, for comparison
//
// Splits (seeds never overlap):
//   dev-v1      seeds 1–100 / 1–30, narrow ranges. v1 thresholds were tuned here.
//   old-test    seeds 5001–5200 / 1001–1040, wide ranges. Was v1's held-out set
//               (127/200). It was inspected while investigating v1's misses in
//               Phase 8, so it is development data now and is NOT independent.
//   dev-wide    seeds 20001–20200 / 20001–20020, wide ranges. v2 was tuned here.
//   heldout-v2  seeds 70001–70400 / 70001–70040, wide ranges. Run once after v2
//               was frozen; never used for tuning. Report these numbers.
// None of this is real-phone evidence (docs/VALIDATION.md).
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { detectAll } = require('../web/knock.js');
const { scenarios } = require('../web/knock-sim.js');

const V1 = { knockHpHz: 4, eMin: 6 };
const opts = process.argv.includes('--v1') ? V1 : {};

function abstainShare(trace) {
  const n = trace.filter(x => x.status === 'too-much-motion' || x.status === 'sensor-unreliable').length;
  return n / Math.max(1, trace.length);
}
function run(name, seeds, make) {
  let hits = 0, clips = 0, falsePatterns = 0, seconds = 0, abst = 0, rejected = 0;
  const latencies = [];
  for (const seed of seeds) {
    const sc = make(seed);
    const r = detectAll(sc.samples, opts);
    clips++;
    seconds += sc.samples.at(-1).t / 1000;
    abst += abstainShare(r.trace);
    rejected += r.events.filter(e => e.type === 'rejected').length;
    if (sc.expect) {
      if (r.patterns.length === 1) { hits++; latencies.push(r.patterns[0].t - sc.times[2] * 1000); }
      else if (r.patterns.length > 1) falsePatterns += r.patterns.length - 1;
    } else falsePatterns += r.patterns.length;
  }
  latencies.sort((a, b) => a - b);
  return { name, clips, minutes: +(seconds / 60).toFixed(1), detected: hits, falsePatterns, falsePerHour: +(falsePatterns / (seconds / 3600)).toFixed(2), abstainPct: +(100 * abst / clips).toFixed(1), rejectedGroups: rejected, latencyMedianMs: latencies.length ? Math.round(latencies[Math.floor(latencies.length / 2)]) : null };
}
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const S = scenarios;
const SPLITS = [
  ['dev-v1', range(1, 30), 'dev', range(1, 100)],
  ['old-test', range(1001, 1040), 'test', range(5001, 5200)],
  ['dev-wide', range(20001, 20020), 'test', range(20001, 20200)],
  ['heldout-v2', range(70001, 70040), 'test', range(70001, 70400)]
];
const only = process.argv.find(a => a.startsWith('--split='));
const rows = [];
for (const [set, seeds, spread, posSeeds] of SPLITS) {
  if (only && only.slice(8) !== set) continue;
  rows.push({ set, ...run('three knocks (positive)', posSeeds, s => S.knocks3(s, spread)) });
  for (const k of ['knocks2', 'knocks4', 'knocksSlow', 'slowStream']) rows.push({ set, ...run(k, seeds, s => S[k](s)) });
  for (const k of ['quiet', 'screenTaps', 'handling', 'walking', 'scooterIdle', 'riding']) rows.push({ set, ...run(k, seeds, s => S[k](s, 60)) });
}
if (process.argv.includes('--json')) console.log(JSON.stringify({ thresholds: opts === V1 ? 'v1' : 'v2', rows }, null, 1));
else {
  console.log(`thresholds: ${opts === V1 ? 'v1 (eMin 6, knock HP 4 Hz)' : 'v2 (eMin 2.5, knock HP 10 Hz)'}  — SYNTHETIC scenes only`);
  console.log('set        | scenario                 | clips | min   | detected | false | false/h | abstain% | rejected | latency ms');
  for (const r of rows) console.log(`${r.set.padEnd(10)} | ${r.name.padEnd(24)} | ${String(r.clips).padStart(5)} | ${String(r.minutes).padStart(5)} | ${r.name.includes('positive') ? String(r.detected + '/' + r.clips).padStart(8) : '       -'} | ${String(r.falsePatterns).padStart(5)} | ${String(r.falsePerHour).padStart(7)} | ${String(r.abstainPct).padStart(8)} | ${String(r.rejectedGroups).padStart(8)} | ${r.latencyMedianMs ?? '-'}`);
  // Detection by the weakest knock in the triple, held-out v2 only.
  const bins = [[4.5, 6], [6, 8], [8, 12], [12, 22]].map(([lo, hi]) => ({ lo, hi, n: 0, hit: 0 }));
  for (const seed of range(70001, 70400)) {
    const sc = S.knocks3(seed, 'test');
    const b = bins.find(x => Math.min(...sc.amps) >= x.lo && Math.min(...sc.amps) < x.hi);
    b.n++; if (detectAll(sc.samples, opts).patterns.length === 1) b.hit++;
  }
  console.log('\nheldout-v2 positives by weakest knock (peak m/s², before the sensor filter):');
  for (const b of bins) console.log(`  ${b.lo}–${b.hi}: ${b.hit}/${b.n} (${b.n ? (100 * b.hit / b.n).toFixed(0) : '-'}%)`);
}
