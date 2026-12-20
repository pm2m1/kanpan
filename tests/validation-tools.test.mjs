// The validation toolkit's evaluator: deterministic, held-out aware, and it
// counts every POSSIBLE_TREMOR episode in non-tremor conditions as false.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { evaluateRecording, summarize } from '../tools/evidence-eval.mjs';
const require = createRequire(import.meta.url);
const M = require('../web/motion-sim.js');
const rec = (id, participant, condition, segs, seed) => ({ schema: 'kanpan.trace.v1', id, participant, condition, evidence: 'synthetic', samples: M.scene(segs, { seed }).samples.map(s => [s.t, s.x, s.y, s.z]) });

test('evaluator: confusion, abstention, latency and false-detection rate', () => {
  const a = evaluateRecording(rec('a', 'S1', 'walking', [{ kind: 'walking', seconds: 40 }], 3));
  assert.ok(a.counts.walking > a.windows / 2);
  assert.equal(a.episodes, 0);
  // A tremor-like synthetic signal inside a "stationary" condition is counted as a false episode.
  const b = evaluateRecording(rec('b', 'S2', 'stationary_person', [{ kind: 'still', seconds: 16 }, { kind: 'tremor', seconds: 44, hz: 7, amp: 0.12 }], 4));
  assert.equal(b.episodes, 1);
  const s = summarize([a, b]);
  assert.equal(s.possibleTremorEpisodes, 1);
  assert.ok(s.falseTremorPerHour > 0);
  assert.ok(s.abstention.insufficientOrUnavailableShare > 0, 'the first seconds are always INSUFFICIENT');
  assert.ok(s.latencyFirstDecisionS.median >= 20);
  assert.deepEqual(Object.keys(s.confusion).sort(), ['stationary_person', 'walking']);
});

test('evaluator: knock recordings are scored with the knock detector', () => {
  const Sim = require('../web/knock-sim.js');
  const sc = Sim.scenarios.knocks3(1, 'dev');
  const r = evaluateRecording({ schema: 'kanpan.trace.v1', id: 'k', participant: 'S1', condition: 'knocks_3', samples: sc.samples.map(s => [s.t, s.x, s.y, s.z]) });
  assert.ok(r.patterns >= 0);
  const s = summarize([r]);
  assert.equal(s.knocks.of, 1);
});
