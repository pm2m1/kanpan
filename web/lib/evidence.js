// Experimental motion evidence: explainable rules, explicit abstention.
//
// This module does NOT detect shivering. It looks for a persistent, narrow
// spectral line in the 4–12 Hz band of a phone's acceleration and reports
// it as "possible repetitive tremor (experimental)". A phone in a pocket is
// not coupled to a muscle, and hand tremor, engines and handling overlap the
// band (docs/SIGNAL.md §1). The output may *prompt a voluntary check-in*;
// it never certifies safety, never diagnoses, never declares an emergency
// and never sends a check-in.
//
// Thesis under test (from the original plan): repetitive tremor is
// persistent and narrowband; motion artefacts are transient and broadband.
//
// Per window (4 s, hop 2 s) the classifier returns one activity:
//   unknown | stationary | walking | vehicle | handling | candidate_tremor
// and the reasons that decided it. The tracker then applies:
//   * coverage: enough valid windows in the last 30 s, else INSUFFICIENT
//   * persistence: candidate seconds ≥ 20 of the last 30 s (configurable)
//   * context: higher thresholds while walking, in a vehicle or handling
//   * hysteresis: leave POSSIBLE_TREMOR only after 60 s without candidates
//   * a calibrated noise floor (median tremor-band power while stationary);
//     until one exists the tracker abstains (INSUFFICIENT, not_calibrated)
//     and never reports NO_PATTERN
// No probabilities are computed. The "evidence" figure is literally the
// number of candidate seconds in the rolling window.
//
// Shared verbatim with the backend (backend/src/shared/), so the server can
// re-evaluate uploaded feature frames with the same rules.
(function () {
  'use strict';

  const DEFAULTS = Object.freeze({
    hopS: 2,
    rollingS: 30,
    requiredS: 20,          // original hypothesis: 20 of 30 s
    minCoverage: 0.8,       // valid windows must cover 80 % of the rolling window
    deEscalateS: 60,        // hysteresis before leaving POSSIBLE_TREMOR
    stillRms: 0.04,         // m/s²: below this (after detrend) the phone is still
    walkGaitShare: 0.45,
    walkRms: 0.6,
    // Gait is periodic: its cadence makes a sharp line (Q ≥ 2). Aperiodic
    // low-frequency movement (picking up, turning, putting down a phone) has
    // the same band share but a broad bump. Chosen on development seeds 1–30
    // of the simulator (walking Q p10 2.8; handling Q p90 1.75), never on the
    // evaluation self-test seeds. Real gait may be less regular: unverified.
    walkMinQ: 2,
    vehicleShare: 0.35,
    handlingRms: 2.5,
    tremorShare: 0.5,       // P_tremor / P_total
    tremorShareContext: 0.7,
    tremorGait: 3,          // P_tremor / P_gait
    minProminenceDb: 10,
    minQ: 3,
    minQContext: 5,
    maxEntropy: 0.6,
    minSnrDb: 10,           // tremor-band power over the calibrated floor
    floorWindows: 15        // stationary windows remembered for the floor
  });

  const LABELS = {
    UNAVAILABLE: 'Monitoring unavailable',
    INSUFFICIENT: 'Insufficient evidence',
    NO_PATTERN: 'No persistent pattern',
    POSSIBLE_TREMOR: 'Possible repetitive tremor (experimental)'
  };

  // Normalises a DSP result (web/dsp.js analyzeWindow) or a feature frame
  // (kanpan.frame.v2) into the fields the rules read.
  function normalize(input) {
    if (!input) return null;
    if (input.schema === 'kanpan.frame.v2') {
      const i = input.imu || {};
      return {
        t: input.t, ok: !!(input.quality && input.quality.ok) && !!input.imu,
        reasons: (input.quality && input.quality.reasons) || [], artifacts: (input.quality && input.quality.artifacts) || [],
        rms: i.rms, bands: { gait: i.band_gait, tremor: i.band_tremor, vehicle: i.band_vehicle, total: i.band_total },
        tremorTotal: i.ratio_tremor_total, tremorGait: i.ratio_tremor_gait, peakHz: i.peak_hz, q: i.peak_q, prominenceDb: i.prominence_db, entropy: i.entropy
      };
    }
    const f = input.features;
    return {
      t: input.t, ok: input.status === 'ok' && !!f, reasons: input.reasons || [], artifacts: (input.artifacts && input.artifacts.flags) || [],
      rms: f && f.rms, bands: f ? f.bands : {}, tremorTotal: f && f.ratios.tremorTotal, tremorGait: f && f.ratios.tremorGait,
      peakHz: f && f.peakHz, q: f && f.sharpnessQ, prominenceDb: f && f.prominenceDb, entropy: f && f.entropy
    };
  }

  const ratio = (a, b) => (a != null && b != null && b > 1e-12 ? a / b : null);

  // Classifies one window. `ctx` = { floor, context } from the tracker.
  function classify(input, ctx = {}, opts = {}) {
    const o = { ...DEFAULTS, ...opts };
    const w = normalize(input);
    if (!w) return { activity: 'unknown', reasons: ['no_input'] };
    if (!w.ok) return { activity: 'unknown', reasons: ['quality:' + (w.reasons[0] || 'rejected')] };
    const b = w.bands || {};
    const gaitShare = ratio(b.gait, b.total), vehicleShare = ratio(b.vehicle, b.total);
    const reasons = [];
    if (w.artifacts.includes('large_impact') || (w.rms > o.handlingRms && (w.entropy ?? 1) > 0.7)) return { activity: 'handling', reasons: ['broadband_high_rms_or_impact'] };
    if (w.rms < o.stillRms) return { activity: 'stationary', reasons: ['rms_below_' + o.stillRms] };
    if (vehicleShare != null && vehicleShare > o.vehicleShare) return { activity: 'vehicle', reasons: ['vehicle_band_share_' + vehicleShare.toFixed(2)] };
    if (gaitShare != null && gaitShare > o.walkGaitShare && w.rms > o.walkRms) {
      if (w.q != null && w.q >= o.walkMinQ) return { activity: 'walking', reasons: ['gait_band_share_' + gaitShare.toFixed(2), 'periodic_q_' + w.q.toFixed(1)] };
      return { activity: 'handling', reasons: ['aperiodic_low_frequency_motion', 'gait_band_share_' + gaitShare.toFixed(2), 'q_' + (w.q == null ? 'na' : w.q.toFixed(1))] };
    }
    if (w.artifacts.includes('impulsive')) return { activity: 'handling', reasons: ['impulsive'] };
    // Candidate tremor: every criterion must hold; failures are listed.
    // Stricter thresholds whenever the recent context is movement that can
    // leak into 4–12 Hz (gait harmonics, engines, handling).
    const inContext = ctx.context === 'walking' || ctx.context === 'vehicle' || ctx.context === 'handling';
    const share = inContext ? o.tremorShareContext : o.tremorShare;
    const minQ = inContext ? o.minQContext : o.minQ;
    const snrDb = ctx.floor > 0 && b.tremor > 0 ? 10 * Math.log10(b.tremor / ctx.floor) : null;
    const checks = [
      ['tremor_share', w.tremorTotal != null && w.tremorTotal > share],
      ['tremor_over_gait', w.tremorGait == null || w.tremorGait > o.tremorGait],
      ['peak_in_band', w.peakHz >= 4 && w.peakHz <= 12],
      ['prominence', w.prominenceDb > o.minProminenceDb],
      ['sharpness', w.q > minQ],
      ['narrowband', w.entropy != null && w.entropy < o.maxEntropy],
      ['above_floor', snrDb == null ? false : snrDb > o.minSnrDb]
    ];
    const failed = checks.filter(c => !c[1]).map(c => c[0]);
    if (!failed.length) return { activity: 'candidate_tremor', reasons: ['all_criteria' + (inContext ? '_context_' + ctx.context : '')], snrDb };
    reasons.push(...failed.map(f => 'not_' + f));
    if (snrDb == null) reasons.push('no_calibrated_floor');
    return { activity: 'unknown', reasons, snrDb };
  }

  // Rolling tracker with hysteresis. Feed one window result at a time, plus
  // the sensor's running state.
  function createTracker(opts = {}) {
    const o = { ...DEFAULTS, ...opts };
    let windows = []; // { t, activity, valid }
    let floors = [];
    let state = 'UNAVAILABLE', since = null, lastCandidateT = -Infinity;
    const transitions = [];

    function contextOf(now) {
      const recent = windows.filter(w => w.t > now - 10000 && w.valid);
      const counts = {};
      for (const w of recent) counts[w.activity] = (counts[w.activity] || 0) + 1;
      const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
      return top && top[1] >= Math.max(2, recent.length / 2) ? top[0] : 'mixed';
    }
    function floor() {
      if (o.calibratedFloor) return o.calibratedFloor;
      if (floors.length < 3) return null;
      const a = floors.slice().sort((x, y) => x - y);
      return a[Math.floor(a.length / 2)];
    }
    let stateReason = null; // why the tracker is in its state now (updated even without a transition)
    function go(next, t, why) {
      stateReason = why;
      if (next === state) return;
      transitions.push({ t, from: state, to: next, reason: why });
      if (transitions.length > 100) transitions.shift();
      state = next; since = t;
    }

    function push(input, { sensorRunning = true } = {}) {
      const w = normalize(input);
      const t = w ? w.t : (input && input.t) || 0;
      const ctx = { floor: floor(), context: contextOf(t) };
      const c = classify(input, ctx, o);
      const valid = c.activity !== 'unknown' || !(c.reasons[0] || '').startsWith('quality:');
      windows.push({ t, activity: c.activity, valid, reasons: c.reasons });
      windows = windows.filter(x => x.t > t - Math.max(o.rollingS, o.deEscalateS) * 1000 - 1);
      if (c.activity === 'stationary' && w && w.bands && w.bands.tremor > 0) {
        floors.push(Math.max(w.bands.tremor, 1e-9));
        if (floors.length > o.floorWindows) floors.shift();
      }
      if (c.activity === 'candidate_tremor') lastCandidateT = t;
      const inRoll = windows.filter(x => x.t > t - o.rollingS * 1000);
      const validS = inRoll.filter(x => x.valid).length * o.hopS;
      const candidateS = inRoll.filter(x => x.activity === 'candidate_tremor').length * o.hopS;
      const coverage = Math.min(1, validS / o.rollingS);
      if (!sensorRunning) go('UNAVAILABLE', t, 'sensor_not_running');
      else if (state === 'POSSIBLE_TREMOR' && t - lastCandidateT < o.deEscalateS * 1000) { stateReason = 'hysteresis_hold'; }
      else if (candidateS >= o.requiredS && coverage >= o.minCoverage) go('POSSIBLE_TREMOR', t, `candidate_${candidateS}s_of_${o.rollingS}s`);
      else if (coverage < o.minCoverage) go('INSUFFICIENT', t, `coverage_${Math.round(coverage * 100)}pct`);
      // Without a calibrated floor the "above floor" criterion cannot pass,
      // so the detector could never report a pattern: a "no pattern" from it
      // would be a negative finding it was unable to contradict. It abstains.
      else if (ctx.floor == null) go('INSUFFICIENT', t, 'not_calibrated');
      else go('NO_PATTERN', t, state === 'POSSIBLE_TREMOR' ? `no_candidate_for_${o.deEscalateS}s` : 'criteria_not_met');
      return {
        state, label: LABELS[state], since, reason: stateReason,
        abstaining: state === 'INSUFFICIENT' || state === 'UNAVAILABLE',
        calibrated: ctx.floor != null, window: c, context: ctx.context, floor: ctx.floor,
        evidence: { candidateSeconds: candidateS, requiredSeconds: o.requiredS, validSeconds: validS, rollingSeconds: o.rollingS, coverage },
        experimental: true
      };
    }
    // Missing data is not evidence of anything: a stopped sensor makes the
    // state UNAVAILABLE immediately.
    function sensorStopped(t, why = 'sensor_not_running') { go('UNAVAILABLE', t, why); return { state, label: LABELS[state], since, reason: why, abstaining: true }; }

    return { push, sensorStopped, get state() { return state; }, transitions: () => transitions.slice(), options: o };
  }

  const api = { DEFAULTS, LABELS, normalize, classify, createTracker };
  if (typeof module !== 'undefined') module.exports = api;
  else window.kanpanEvidence = api;
})();
