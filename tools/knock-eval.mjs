// Evaluates the knock detector on synthetic scenes.
//   node tools/knock-eval.mjs            # dev and held-out test sets
//   node tools/knock-eval.mjs --json     # machine-readable
// Thresholds in web/knock.js were tuned only on the "dev" seeds and ranges.
// The "test" rows use other seeds and wider parameter ranges.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { detectAll } = require('../web/knock.js');
const { scenarios } = require('../web/knock-sim.js');

function abstainShare(trace) {
  const n = trace.filter(x => x.status === 'too-much-motion' || x.status === 'sensor-unreliable').length;
  return n / Math.max(1, trace.length);
}
function run(name, seeds, make) {
  let hits = 0, clips = 0, falsePatterns = 0, seconds = 0, abst = 0, rejected = 0;
  for (const seed of seeds) {
    const sc = make(seed);
    const r = detectAll(sc.samples);
    clips++;
    seconds += sc.samples.at(-1).t / 1000;
    abst += abstainShare(r.trace);
    rejected += r.events.filter(e => e.type === 'rejected').length;
    if (sc.expect) { if (r.patterns.length === 1) hits++; else if (r.patterns.length > 1) falsePatterns += r.patterns.length - 1; }
    else falsePatterns += r.patterns.length;
  }
  return { name, clips, minutes: +(seconds / 60).toFixed(1), detected: hits, falsePatterns, falsePerHour: +(falsePatterns / (seconds / 3600)).toFixed(2), abstainPct: +(100 * abst / clips).toFixed(1), rejectedGroups: rejected };
}
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const S = scenarios;
const rows = [];
for (const [set, seeds, spread, posSeeds] of [['dev', range(1, 30), 'dev', range(1, 100)], ['test', range(1001, 1040), 'test', range(5001, 5200)]]) {
  rows.push({ set, ...run('three knocks (positive)', posSeeds, s => S.knocks3(s, spread)) });
  for (const k of ['knocks2', 'knocks4', 'knocksSlow', 'slowStream']) rows.push({ set, ...run(k, seeds, s => S[k](s)) });
  for (const k of ['quiet', 'screenTaps', 'handling', 'walking', 'scooterIdle', 'riding']) rows.push({ set, ...run(k, seeds, s => S[k](s, 60)) });
}
// Detection by the weakest knock in the triple (held-out test set).
const bins = [[4.5, 6], [6, 8], [8, 12], [12, 22]].map(([lo, hi]) => ({ lo, hi, n: 0, hit: 0 }));
for (const seed of range(5001, 5400)) {
  const sc = S.knocks3(seed, 'test');
  const weakest = Math.min(...sc.amps);
  const b = bins.find(x => weakest >= x.lo && weakest < x.hi);
  b.n++; if (detectAll(sc.samples).patterns.length === 1) b.hit++;
}
if (process.argv.includes('--json')) console.log(JSON.stringify(rows, null, 1));
else {
  console.log('set  | scenario                 | clips | min   | detected | false | false/h | abstain% | rejected groups');
  for (const r of rows) console.log(`${r.set.padEnd(4)} | ${r.name.padEnd(24)} | ${String(r.clips).padStart(5)} | ${String(r.minutes).padStart(5)} | ${r.name.includes('positive') ? String(r.detected + '/' + r.clips).padStart(8) : '       -'} | ${String(r.falsePatterns).padStart(5)} | ${String(r.falsePerHour).padStart(7)} | ${String(r.abstainPct).padStart(8)} | ${r.rejectedGroups}`);
}
if (!process.argv.includes('--json')) {
  console.log('\nHeld-out positives by weakest knock (peak m/s², before the sensor filter):');
  for (const b of bins) console.log(`  ${b.lo}–${b.hi}: ${b.hit}/${b.n} (${b.n ? (100 * b.hit / b.n).toFixed(0) : '-'}%)`);
}
