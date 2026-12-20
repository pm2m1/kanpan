// Evaluates the experimental motion pipeline on a labelled dataset exported by
// the evidence lab recorder (kanpan.dataset.v1 / kanpan.trace.v1).
//
//   node tools/evidence-eval.mjs dataset.json [--heldout=P04] [--json]
//   node tools/evidence-eval.mjs --synthetic         # tooling self-test on SYNTHETIC data
//
// Reports, per participant and overall:
//   * activity confusion matrix (condition → window class)
//   * POSSIBLE_TREMOR episodes and false detections per hour in conditions
//     where no tremor was produced (every condition in the protocol: Kanpan
//     never asks anyone to get cold or shiver)
//   * abstention: share of windows rejected for quality or left UNKNOWN, and
//     time spent INSUFFICIENT / UNAVAILABLE
//   * latency: time to the tracker's first non-INSUFFICIENT state
//   * knock conditions: patterns per recording from the knock detector
// A held-out participant is reported separately and must not be used to tune
// thresholds. The script never edits thresholds itself.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const D = require('../web/dsp.js');
const E = require('../web/lib/evidence.js');
const K = require('../web/knock.js');
const M = require('../web/motion-sim.js');

const EXPECTED = {
  stationary_phone: 'stationary', stationary_person: 'stationary', pocket: 'unknown_ok',
  walking: 'walking', stairs: 'walking', handling: 'handling', screen_interaction: 'handling',
  parked_vehicle_engine_on: 'vehicle', vehicle_passenger: 'vehicle', connectivity_interruption: 'unknown_ok',
  knocks_2: 'knock_none', knocks_3: 'knock_one', knocks_4: 'knock_none', knocks_light: 'knock_one', knocks_firm: 'knock_one', knocks_gloved: 'knock_one'
};
const CLASSES = ['stationary', 'walking', 'vehicle', 'handling', 'candidate_tremor', 'unknown'];

export function evaluateRecording(rec) {
  const samples = rec.samples.map(([t, x, y, z]) => ({ t, x, y, z }));
  const tracker = E.createTracker();
  const counts = Object.fromEntries(CLASSES.map(c => [c, 0]));
  let windows = 0, rejected = 0, firstDecisionS = null, episodes = 0, prev = null;
  const stateSeconds = { UNAVAILABLE: 0, INSUFFICIENT: 0, NO_PATTERN: 0, POSSIBLE_TREMOR: 0 };
  const t0 = samples.length ? samples[0].t : 0, t1 = samples.length ? samples[samples.length - 1].t : 0;
  for (let end = t0 + 4000; end <= t1; end += 2000) {
    const res = D.analyzeWindow(samples, { endT: end });
    windows++;
    if (res.status !== 'ok') rejected++;
    const ev = tracker.push(res);
    counts[ev.window.activity] = (counts[ev.window.activity] || 0) + 1;
    stateSeconds[ev.state] += 2;
    if (firstDecisionS == null && ev.state !== 'INSUFFICIENT' && ev.state !== 'UNAVAILABLE') firstDecisionS = (end - t0) / 1000;
    if (ev.state === 'POSSIBLE_TREMOR' && prev !== 'POSSIBLE_TREMOR') episodes++;
    prev = ev.state;
  }
  let patterns = null;
  if (/^knocks_/.test(rec.condition)) {
    const det = K.createKnockDetector();
    patterns = 0;
    for (const s of samples) for (const o of det.push(s)) if (o.type === 'pattern') patterns++;
  }
  return { id: rec.id, participant: rec.participant, condition: rec.condition, evidence: rec.evidence || 'unknown', seconds: (t1 - t0) / 1000, windows, rejected, counts, stateSeconds, episodes, firstDecisionS, patterns, rateHz: D.streamStats(samples).rateHz };
}

export function summarize(results) {
  const confusion = {};
  let hours = 0, falseEpisodes = 0, windows = 0, rejected = 0, unknown = 0, insufficientS = 0, totalS = 0;
  const lat = [];
  const knock = { hit: 0, of: 0, falsePatterns: 0, nonTarget: 0 };
  for (const r of results) {
    const row = confusion[r.condition] || (confusion[r.condition] = Object.fromEntries(CLASSES.map(c => [c, 0])));
    for (const c of CLASSES) row[c] += r.counts[c] || 0;
    hours += r.seconds / 3600; falseEpisodes += r.episodes; windows += r.windows; rejected += r.rejected; unknown += r.counts.unknown || 0;
    insufficientS += r.stateSeconds.INSUFFICIENT + r.stateSeconds.UNAVAILABLE; totalS += r.seconds;
    if (r.firstDecisionS != null) lat.push(r.firstDecisionS);
    if (r.patterns != null) {
      if (EXPECTED[r.condition] === 'knock_one') { knock.of++; if (r.patterns >= 1) knock.hit++; }
      else { knock.nonTarget++; knock.falsePatterns += r.patterns; }
    }
  }
  lat.sort((a, b) => a - b);
  return {
    recordings: results.length, hours: +hours.toFixed(3),
    possibleTremorEpisodes: falseEpisodes,
    falseTremorPerHour: hours > 0 ? +(falseEpisodes / hours).toFixed(2) : null,
    abstention: { rejectedWindowShare: windows ? +(rejected / windows).toFixed(3) : null, unknownWindowShare: windows ? +(unknown / windows).toFixed(3) : null, insufficientOrUnavailableShare: totalS ? +(insufficientS / totalS).toFixed(3) : null },
    latencyFirstDecisionS: lat.length ? { median: lat[Math.floor(lat.length / 2)], max: lat[lat.length - 1] } : null,
    knocks: knock, confusion
  };
}

function syntheticDataset() {
  // Tooling self-test only: seeded simulator, three pseudo-participants.
  const conds = { stationary_phone: [{ kind: 'still', seconds: 60 }], walking: [{ kind: 'walking', seconds: 60 }], handling: [{ kind: 'handling', seconds: 60 }], parked_vehicle_engine_on: [{ kind: 'vehicle', seconds: 60 }] };
  const recordings = [];
  let seed = 900;
  for (const p of ['S01', 'S02', 'S03']) for (const [condition, segs] of Object.entries(conds)) {
    const sc = M.scene(segs, { seed: seed++, rateHz: 50 + (seed % 3) * 10 });
    recordings.push({ schema: 'kanpan.trace.v1', id: `${p}-${condition}`, participant: p, condition, evidence: 'synthetic', samples: sc.samples.map(s => [s.t, s.x, s.y, s.z]) });
  }
  return { manifest: { schema: 'kanpan.dataset.v1', evidence: 'synthetic' }, recordings };
}

function table(conf) {
  const head = 'condition'.padEnd(26) + CLASSES.map(c => c.slice(0, 10).padStart(11)).join('');
  return [head, ...Object.entries(conf).map(([k, row]) => k.padEnd(26) + CLASSES.map(c => String(row[c]).padStart(11)).join(''))].join('\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const synthetic = args.includes('--synthetic');
  const file = args.find(a => !a.startsWith('--'));
  if (!synthetic && !file) { console.error('usage: node tools/evidence-eval.mjs dataset.json [--heldout=P04] [--json] | --synthetic'); process.exit(2); }
  const data = synthetic ? syntheticDataset() : JSON.parse(readFileSync(file, 'utf8'));
  const recs = (data.recordings || []).filter(r => r.schema === 'kanpan.trace.v1');
  const heldout = (args.find(a => a.startsWith('--heldout=')) || '').split('=')[1] || null;
  const results = recs.map(evaluateRecording);
  const dev = results.filter(r => r.participant !== heldout), held = results.filter(r => r.participant === heldout);
  const participants = [...new Set(results.map(r => r.participant))];
  const out = {
    evidence: synthetic ? 'SYNTHETIC (tooling self-test, not a measurement of people or phones)' : (data.manifest && data.manifest.evidence) || 'unlabelled',
    development: summarize(dev),
    heldout: heldout ? { participant: heldout, ...summarize(held) } : null,
    perParticipant: Object.fromEntries(participants.map(p => [p, summarize(results.filter(r => r.participant === p))]))
  };
  if (args.includes('--json')) { console.log(JSON.stringify(out, null, 2)); process.exit(0); }
  console.log(`Evidence: ${out.evidence}`);
  for (const [name, s] of [['Development', out.development], ...(out.heldout ? [[`Held-out ${heldout}`, out.heldout]] : [])]) {
    console.log(`\n== ${name}: ${s.recordings} recordings, ${s.hours} h`);
    console.log(`POSSIBLE_TREMOR episodes: ${s.possibleTremorEpisodes} (${s.falseTremorPerHour ?? '—'} per hour; no condition produces tremor, so every episode is a false detection)`);
    console.log(`Abstention: rejected windows ${s.abstention.rejectedWindowShare}, unknown windows ${s.abstention.unknownWindowShare}, time INSUFFICIENT/UNAVAILABLE ${s.abstention.insufficientOrUnavailableShare}`);
    console.log(`Latency to first decision: ${s.latencyFirstDecisionS ? `median ${s.latencyFirstDecisionS.median} s, max ${s.latencyFirstDecisionS.max} s` : '—'}`);
    if (s.knocks.of || s.knocks.nonTarget) console.log(`Knocks: ${s.knocks.hit}/${s.knocks.of} target recordings with a pattern; ${s.knocks.falsePatterns} patterns in ${s.knocks.nonTarget} non-target knock recordings`);
    console.log('Window classes by condition:\n' + table(s.confusion));
  }
  console.log('\nPer participant: ' + Object.entries(out.perParticipant).map(([p, s]) => `${p} ${s.falseTremorPerHour ?? '—'}/h, rejected ${s.abstention.rejectedWindowShare}`).join(' · '));
}
