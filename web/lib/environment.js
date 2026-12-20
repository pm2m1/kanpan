// Environmental estimates. EXPERIMENTAL: information, not a safe-time.
//
// 1. Wind chill (Environment Canada / US NWS 2001 index):
//      T_wc = 13.12 + 0.6215 T − 11.37 V^0.16 + 0.3965 T V^0.16
//    T in °C (air), V in km/h (10 m wind). Defined only for T ≤ 10 °C and
//    V > 4.8 km/h; outside that range we return null with a reason, never
//    the air temperature dressed up as a wind chill.
//
// 2. Required clothing insulation (IREQ) and duration-limited exposure (DLE)
//    after the heat-balance model of ISO/TR 11079:1993 (eqs 1–13, read from
//    the freely published sample pages) with sub-model coefficients as in
//    Holmér's published IREQ program, as ported in the R package `comf`
//    (calcIREQ). This is an independent implementation; it is NOT a
//    certified ISO 11079:2007 calculation, has not been checked against
//    official reference outputs (none were available), and two published
//    implementations differ in details (docs/ENVIRONMENT_MODEL.md §4).
//    Results are rounded and always shown with their assumptions.
//
// Nothing here converts vehicle speed into wind: riding at 30 km/h does
// increase convective loss, but the relative airflow over a moving rider's
// body is not the 10 m meteorological wind, and the index is not defined
// for it. We offer an explicit, labelled "relative air speed" input only to
// the IREQ model (which is defined in terms of air velocity at the body),
// capped at its 18 m/s validity limit.
(function () {
  'use strict';

  const CLO = 0.155; // m²·°C/W per clo (ISO/TR 11079 §3)

  // Clothing presets: basic insulation in clo. Visible and editable in the
  // UI. Values are typical ensemble figures of the kind tabulated in
  // ISO 9920; they are assumptions, not measurements of any garment.
  const CLOTHING = Object.freeze({
    light: { clo: 1.0, label: { en: 'Light (shirt, sweater, trousers)', hi: 'हल्के कपड़े (कमीज़, स्वेटर, पैंट)' } },
    regular: { clo: 1.8, label: { en: 'Regular winter (jacket, sweater, warm trousers)', hi: 'सामान्य सर्दी (जैकेट, स्वेटर, गर्म पैंट)' } },
    heavy: { clo: 2.6, label: { en: 'Heavy winter (padded jacket, layers, thermals)', hi: 'भारी सर्दी (गद्देदार जैकेट, परतें, थर्मल)' } }
  });

  // Metabolic rate presets in W/m² (ranges of the kind given in ISO 8996
  // Table A.1; again assumptions).
  const ACTIVITY = Object.freeze({
    resting: { M: 70, label: { en: 'Waiting / sitting', hi: 'इंतज़ार / बैठे' } },
    riding: { M: 95, label: { en: 'Riding a two-wheeler', hi: 'दोपहिया चलाना' } },
    walking: { M: 135, label: { en: 'Walking with a load', hi: 'सामान के साथ चलना' } },
    heavy: { M: 200, label: { en: 'Carrying / climbing stairs', hi: 'सामान उठाना / सीढ़ियाँ' } }
  });

  function windChill(tC, windMs) {
    if (!Number.isFinite(tC) || !Number.isFinite(windMs)) return { value: null, reason: 'missing_input' };
    const v = windMs * 3.6;
    if (tC > 10) return { value: null, reason: 'too_warm_for_index' };
    if (v <= 4.8) return { value: null, reason: 'wind_too_low_for_index' };
    const p = Math.pow(v, 0.16);
    return { value: 13.12 + 0.6215 * tC - 11.37 * p + 0.3965 * tC * p, reason: null, windKmh: v };
  }

  // Saturated vapour pressure, kPa (as used by the published program).
  const psat = t => 0.1333 * Math.exp(18.6686 - 4030.183 / (t + 235));

  // Validity limits of the model (inputs are clamped, and the clamps reported).
  const LIMITS = { M: [58, 400], ta: [-50, 10], v: [0.4, 18], rh: [0, 100] };

  // Returns IREQ (min, neutral) in clo, DLE (min, neutral) in hours given the
  // worn insulation, and every assumption used.
  function ireq({ ta, rh = 80, v = 1, tr, M = 95, W = 0, clo = 1.8, p = 8 } = {}) {
    const notes = [];
    if (![ta, rh, v, M, clo].every(Number.isFinite)) return { ok: false, reason: 'missing_input' };
    if (tr == null) tr = ta;
    const clamp = (name, x, [lo, hi]) => { if (x < lo || x > hi) { notes.push(`${name}_clamped`); return Math.min(hi, Math.max(lo, x)); } return x; };
    if (ta > 10) return { ok: false, reason: 'above_model_range', note: 'The cold-stress model applies at 10 °C and below.' };
    M = clamp('metabolic_rate', M, LIMITS.M);
    v = clamp('air_speed', v, LIMITS.v);
    ta = clamp('air_temperature', ta, LIMITS.ta);
    rh = clamp('humidity', rh, LIMITS.rh);
    // Walking speed from metabolic rate (as in the published program), capped.
    const w = Math.min(1.2, Math.max(0, 0.0052 * (M - 58)));
    const Pa = psat(ta) * rh / 100;
    const Tex = 29 + 0.2 * ta, Pex = psat(Tex);
    const Ia = 0.092 * Math.exp(-0.15 * v - 0.22 * w) - 0.0045;
    const Hres = 1.73e-2 * M * (Pex - Pa) + 1.4e-3 * M * (Tex - ta); // respiratory loss, W/m²
    // Correction factor for wind / walking on the clothing (published program).
    const corr = 0.54 * Math.exp(-0.15 * v - 0.22 * w) * Math.pow(p, 0.075) - 0.06 * Math.log(p) + 0.5;
    const radiative = (tcl) => 5.67e-8 * 0.95 * 0.77 * (Math.pow(273 + tcl, 4) - Math.pow(273 + tr, 4)) / ((tcl - tr) || 1e-9);

    const cases = {
      minimal: { tsk: 33.34 - 0.0354 * M, wet: 0.06 },   // high strain (body cooling)
      neutral: { tsk: 35.7 - 0.0285 * M, wet: 0.001 * M } // thermal neutrality
    };
    const out = {};
    for (const [name, { tsk, wet }] of Object.entries(cases)) {
      // IREQ: bisection on clothing insulation until the heat balance closes.
      let I = 0.5, step = 0.5, bal = 1, tcl = tsk, hr = 3, hc = 3, fcl = 1, iter = 0;
      while (Math.abs(bal) > 0.01 && iter++ < 200) {
        fcl = 1 + 1.197 * I;
        const Rt = (0.06 / 0.38) * (Ia + I);
        const E = wet * (psat(tsk) - Pa) / Rt;
        tcl = tsk - I * (M - W - E - Hres);
        hr = radiative(tcl);
        hc = 1 / Ia - hr;
        const R = fcl * hr * (tcl - tr), C = fcl * hc * (tcl - ta);
        bal = M - W - E - Hres - R - C;
        if (bal > 0) { I -= step; step /= 2; } else I += step;
      }
      const Rn = fcl * hr * (tcl - tr), Cn = fcl * hc * (tcl - ta);
      const IREQ = Math.max(0, (tsk - tcl) / (Rn + Cn)); // m²·°C/W
      // Basic clothing insulation that delivers IREQ under these conditions.
      const iclReq = ((IREQ + Ia / fcl) / corr - 0.085 / fcl) / CLO;

      // DLE for the worn clothing: find heat storage S (W/m², negative = losing)
      // that balances, then time to lose Qlim = 40 Wh/m² (144 kJ/m²).
      const fclW = 1 + 1.197 * clo * CLO;
      const Iclr = (clo * CLO + 0.085 / fclW) * corr - (0.092 * Math.exp(-0.15 * v - 0.22 * w) - 0.0045) / fclW;
      let S = -40, sstep = 500, sbal = 1, it2 = 0;
      while (Math.abs(sbal) > 0.01 && it2++ < 300) {
        const Rt = (0.06 / 0.38) * (Ia + Iclr);
        const E = wet * (psat(tsk) - Pa) / Rt;
        const tclw = tsk - Iclr * (M - W - E - Hres - S);
        const hrw = radiative(tclw);
        const hcw = 1 / Ia - hrw;
        const R = fclW * hrw * (tclw - tr), C = fclW * hcw * (tclw - ta);
        sbal = M - W - E - Hres - R - C - S;
        if (sbal > 0) { S += sstep; sstep /= 2; } else S -= sstep;
      }
      const dle = S >= 0 ? Infinity : 40 / -S;
      out[name] = { ireqClo: Math.max(0, iclReq), ireqM2KW: IREQ, storageWm2: S, dleHours: dle, converged: iter < 200 && it2 < 300 };
    }
    const worn = clo;
    const verdict = worn < out.minimal.ireqClo ? 'insufficient' : worn < out.neutral.ireqClo ? 'sufficient_minimal' : 'neutral_or_warmer';
    return {
      ok: true,
      inputs: { ta, rh, v, tr, M, clo: worn, p, walkingSpeed: w },
      minimal: out.minimal, neutral: out.neutral,
      // Hours before a body-heat loss of 40 Wh/m² at minimal-strain skin
      // conditions; capped for display at 8 h as in the published program.
      dleMinHours: out.minimal.dleHours, verdict, notes,
      model: 'experimental-ireq-tr11079-1993', experimental: true
    };
  }

  // Exposure progression: fraction of the duration-limited exposure used,
  // used only to schedule an environmental *reminder* (never "safe time").
  function exposureProgress({ dleHours, elapsedMin }) {
    if (!Number.isFinite(dleHours) || dleHours <= 0) return { fraction: null, reason: dleHours === Infinity ? 'no_limit_in_model' : 'unavailable' };
    return { fraction: Math.max(0, elapsedMin / 60 / dleHours), reason: null };
  }

  // A complete environmental estimate for display: separate numbers, plain
  // words, assumptions and limits. Never phrased as permission to continue.
  function estimate({ weather, clothing = 'regular', cloOverride, activity = 'riding', MOverride, relativeAirMs, elapsedMin = 0, now = Date.now(), staleAfterMin = 90 }) {
    if (!weather || !Number.isFinite(weather.temperatureC)) return { status: 'unavailable', reason: 'no_weather' };
    const ageMin = weather.observedAt ? (now - weather.observedAt) / 60000 : null;
    const stale = ageMin == null || ageMin > staleAfterMin;
    const clo = Number.isFinite(cloOverride) ? cloOverride : (CLOTHING[clothing] || CLOTHING.regular).clo;
    const M = Number.isFinite(MOverride) ? MOverride : (ACTIVITY[activity] || ACTIVITY.riding).M;
    const wc = windChill(weather.temperatureC, weather.windMs);
    const air = Number.isFinite(relativeAirMs) ? relativeAirMs : weather.windMs;
    const model = ireq({ ta: weather.temperatureC, rh: Number.isFinite(weather.humidity) ? weather.humidity : 80, v: Number.isFinite(air) ? air : 1, M, clo });
    const progress = model.ok ? exposureProgress({ dleHours: model.dleMinHours, elapsedMin }) : { fraction: null, reason: model.reason };
    return {
      status: stale ? 'stale' : 'current',
      ageMin, temperatureC: weather.temperatureC, windChillC: wc.value, windChillReason: wc.reason,
      humidity: weather.humidity, windMs: weather.windMs, source: weather.source, observedAt: weather.observedAt,
      clothing: { preset: clothing, clo, edited: Number.isFinite(cloOverride), selfReported: true },
      activity: { preset: activity, M, edited: Number.isFinite(MOverride), selfReported: true },
      airSpeedUsed: { ms: air, kind: Number.isFinite(relativeAirMs) ? 'user_entered_relative_air_speed' : 'weather_wind_10m' },
      model, progress, experimental: true
    };
  }

  const api = { CLO, CLOTHING, ACTIVITY, LIMITS, windChill, ireq, exposureProgress, estimate, psat };
  if (typeof module !== 'undefined') module.exports = api;
  else window.kanpanEnvironment = api;
})();
