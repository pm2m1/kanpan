// Environmental model and weather: sourced formula checks, model-consistency
// properties, and honest handling of missing/stale data. No network.
const test = require('node:test');
const assert = require('node:assert/strict');
const Env = require('../web/lib/environment.js');
const W = require('../web/lib/weather.js');

test('wind chill reproduces the Environment Canada wind chill table (rounded °C)', () => {
  // [air °C, wind km/h, value printed in the ECCC table at
  // https://www.canada.ca/en/services/environment/weather/severeweather/wind-chill-index.html
  // (page dated 2025-12-16, read 2026-12-20)]
  const table = [[0, 10, -3], [0, 20, -5], [0, 50, -8], [-10, 20, -18], [-10, 40, -21], [-20, 10, -27], [-20, 30, -33], [-30, 60, -50]];
  for (const [t, kmh, want] of table) {
    const v = Env.windChill(t, kmh / 3.6).value;
    assert.ok(Math.abs(v - want) <= 0.51, `${t} °C, ${kmh} km/h: ${v.toFixed(2)} vs ${want}`);
  }
});

test('wind chill refuses outside its definition instead of returning air temperature', () => {
  assert.deepEqual(Env.windChill(12, 5), { value: null, reason: 'too_warm_for_index' });
  assert.equal(Env.windChill(5, 1).reason, 'wind_too_low_for_index');
  assert.equal(Env.windChill(NaN, 3).reason, 'missing_input');
});

test('IREQ: converges, minimal < neutral, and rises as it gets colder, windier or calmer in activity', () => {
  const base = { ta: 0, rh: 80, v: 2, M: 95, clo: 1.8 };
  const r = Env.ireq(base);
  assert.ok(r.ok && r.minimal.converged && r.neutral.converged);
  assert.ok(r.minimal.ireqClo < r.neutral.ireqClo);
  assert.ok(Env.ireq({ ...base, ta: -10 }).minimal.ireqClo > r.minimal.ireqClo, 'colder needs more');
  assert.ok(Env.ireq({ ...base, v: 6 }).minimal.ireqClo > r.minimal.ireqClo, 'windier needs more');
  assert.ok(Env.ireq({ ...base, M: 165 }).minimal.ireqClo < r.minimal.ireqClo, 'harder work needs less');
});

test('IREQ heat balance closes: the residual at the solution is ~0 W/m²', () => {
  // Re-derive the balance at the reported IREQ using the published equations.
  const ta = -5, rh = 80, v = 1, M = 120, tr = ta;
  const r = Env.ireq({ ta, rh, v, M, clo: 2 });
  const w = 0.0052 * (M - 58), psat = Env.psat;
  const Pa = psat(ta) * rh / 100, Tex = 29 + 0.2 * ta, Pex = psat(Tex);
  const Ia = 0.092 * Math.exp(-0.15 * v - 0.22 * w) - 0.0045;
  const Hres = 1.73e-2 * M * (Pex - Pa) + 1.4e-3 * M * (Tex - ta);
  const tsk = 33.34 - 0.0354 * M, I = r.minimal.ireqM2KW;
  // Search tcl so that the conductive flux through I equals R+C
  let lo = ta, hi = tsk;
  for (let i = 0; i < 100; i++) {
    const tcl = (lo + hi) / 2, fcl = 1 + 1.197 * I;
    const hr = 5.67e-8 * 0.95 * 0.77 * ((273 + tcl) ** 4 - (273 + tr) ** 4) / (tcl - tr), hc = 1 / Ia - hr;
    const out = fcl * hr * (tcl - tr) + fcl * hc * (tcl - ta);
    if ((tsk - tcl) / I > out) lo = tcl; else hi = tcl;
  }
  const tcl = lo, fcl = 1 + 1.197 * I;
  const Rt = (0.06 / 0.38) * (Ia + I), E = 0.06 * (psat(tsk) - Pa) / Rt;
  const hr = 5.67e-8 * 0.95 * 0.77 * ((273 + tcl) ** 4 - (273 + tr) ** 4) / (tcl - tr), hc = 1 / Ia - hr;
  const resid = M - E - Hres - fcl * hr * (tcl - tr) - fcl * hc * (tcl - ta);
  assert.ok(Math.abs(resid) < 1, 'residual ' + resid.toFixed(3) + ' W/m²');
});

test('DLE: more clothing or more activity never shortens the duration-limited exposure', () => {
  const at = o => Env.ireq({ ta: 2, rh: 80, v: 3, M: 95, clo: 1.4, ...o }).dleMinHours;
  assert.ok(at({ clo: 2.2 }) > at({}));
  assert.ok(at({ M: 135 }) > at({}));
  assert.equal(Env.ireq({ ta: 8, v: 1, M: 200, clo: 1 }).dleMinHours, Infinity, 'no storage loss → no limit');
});

test('model refuses above 10 °C and reports every clamp it applied', () => {
  assert.equal(Env.ireq({ ta: 14 }).reason, 'above_model_range');
  const r = Env.ireq({ ta: 0, v: 30, M: 40, clo: 1 });
  assert.deepEqual(r.notes.sort(), ['air_speed_clamped', 'metabolic_rate_clamped']);
});

test('estimate keeps air temperature and wind chill separate, flags stale weather, labels experiments', () => {
  const now = Date.UTC(2026, 11, 20, 2, 0);
  const wx = { temperatureC: 6, humidity: 85, windMs: 2.5, observedAt: now - 20 * 60000, source: 'fixture' };
  const e = Env.estimate({ weather: wx, clothing: 'regular', activity: 'riding', elapsedMin: 30, now });
  assert.equal(e.status, 'current');
  assert.equal(e.temperatureC, 6);
  assert.ok(e.windChillC < 6 && e.windChillC !== e.temperatureC);
  assert.equal(e.experimental, true);
  assert.equal(e.clothing.selfReported, true);
  assert.equal(e.airSpeedUsed.kind, 'weather_wind_10m');
  assert.equal(Env.estimate({ weather: { ...wx, observedAt: now - 3 * 3600000 }, now }).status, 'stale');
  assert.equal(Env.estimate({ weather: null }).status, 'unavailable');
  const edited = Env.estimate({ weather: wx, cloOverride: 2.4, now });
  assert.equal(edited.clothing.clo, 2.4);
  assert.equal(edited.clothing.edited, true);
  assert.doesNotMatch(JSON.stringify(e), /safe/i);
});

test('Open-Meteo adapter: correct request, strict unit-checked parse, errors are typed', async () => {
  const zone = W.zoneById('dl-central');
  let seen = null;
  const body = { current_units: { temperature_2m: '°C', relative_humidity_2m: '%', wind_speed_10m: 'm/s' }, current: { time: '2026-12-20T01:45', interval: 900, temperature_2m: 7.4, relative_humidity_2m: 91, wind_speed_10m: 1.8 } };
  const p = W.openMeteoProvider({ fetch: async (url) => { seen = url; return { ok: true, status: 200, json: async () => body }; }, clock: () => 123 });
  const r = await p.current(zone);
  assert.match(seen, /latitude=28\.632&longitude=77\.217&current=temperature_2m,relative_humidity_2m,wind_speed_10m&wind_speed_unit=ms/);
  assert.deepEqual([r.temperatureC, r.humidity, r.windMs, r.kind, r.observedAt], [7.4, 91, 1.8, 'live', Date.UTC(2026, 11, 20, 1, 45)]);
  await assert.rejects(W.openMeteoProvider({ fetch: async () => ({ ok: false, status: 400, json: async () => ({ error: true, reason: 'bad' }) }) }).current(zone), e => e.code === 'provider');
  await assert.rejects(W.openMeteoProvider({ fetch: async () => { throw new Error('down'); } }).current(zone), e => e.code === 'network');
  assert.throws(() => W.parseOpenMeteo({ current_units: { wind_speed_10m: 'km/h' }, current: { time: '2026-12-20T01:45' } }, zone), /unit/);
  const partial = W.parseOpenMeteo({ current: { time: '2026-12-20T01:45', temperature_2m: 5 } }, zone, 0);
  assert.equal(partial.windMs, null, 'missing stays missing');
});

test('zone cache: shared reading per zone, single in-flight fetch, last good kept but marked on failure', async () => {
  let t = 1e12, calls = 0, fail = false;
  const provider = { async current(z) { calls++; if (fail) throw Object.assign(new Error('x'), { code: 'network' }); return { zone: z.id, temperatureC: 5, humidity: 80, windMs: 2, observedAt: t, fetchedAt: t, kind: 'live' }; } };
  const c = W.createWeatherCache({ provider, clock: () => t, refreshMs: 60000, staleMs: 3600000 });
  const [a, b] = await Promise.all([c.get('dl-east'), c.get('dl-east')]);
  assert.equal(calls, 1);
  assert.equal(a.status, 'current');
  assert.equal(b.reading.temperatureC, 5);
  fail = true; t += 120000;
  const f = await c.get('dl-east');
  assert.equal(f.status, 'stale_refresh_failed');
  assert.equal(f.reading.temperatureC, 5);
  t += 4 * 3600000;
  assert.equal((await c.get('dl-east')).status, 'stale');
  assert.equal((await c.get('nowhere')).status, 'unknown_zone');
  const fresh = W.createWeatherCache({ provider });
  assert.equal(fresh.view('dl-west').status, 'unavailable');
});

test('fixture provider is labelled as not a measurement; nearest zone needs no stored location', async () => {
  const r = await W.fixtureProvider().current(W.zoneById('dl-old'));
  assert.equal(r.kind, 'fixture');
  assert.match(r.source, /not a measurement/);
  assert.equal(W.nearestZone(28.63, 77.22).zone.id, 'dl-central');
  assert.equal(W.nearestZone(19.07, 72.87), null, 'Mumbai is outside the demonstration city');
});

test('waypoints: every entry is sourced, none has invented coordinates or hours, and age makes the list stale', () => {
  const Way = require('../web/lib/waypoints.js');
  assert.equal(Way.WAYPOINTS.length, 20, 'the 20 shelters verified on 20 Dec 2026');
  for (const w of Way.WAYPOINTS) {
    assert.equal(w.fictional, false);
    assert.equal(w.coordinates, null, 'the source publishes no coordinates');
    assert.equal(w.openingHours, null, 'the source publishes no opening hours');
    assert.match(w.code, /\S/);
  }
  assert.match(Way.SOURCE.url, /^https:\/\/www\.delhishelterboard\.in\//);
  const verified = Date.parse(Way.SOURCE.verifiedOn + 'T00:00:00Z');
  assert.equal(Way.forZone('dl-old', { now: verified + 86400000 }).stale, false);
  assert.equal(Way.forZone('dl-old', { now: verified + 60 * 86400000 }).stale, true);
  assert.ok(!/maps\/.*@\d/.test(Way.mapLink(Way.WAYPOINTS[0])), 'map link is a text search, not coordinates');
});
