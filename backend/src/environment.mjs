// Environment API: zones, zone weather (shared by every worker in a zone),
// experimental exposure estimate, and verified warm waypoints.
// Weather is refreshed by a recurring schedule ({"kind":"weather"}) and on
// demand when a cached reading is old; readings are stored per zone so all
// Lambda instances share them. No worker location is ever needed.

import { createRequire } from 'node:module';
import { HttpError } from './core-errors.mjs';

const require = createRequire(import.meta.url);
const W = require('./shared/weather.cjs');
const Env = require('./shared/environment.cjs');
const Way = require('./shared/waypoints.cjs');

export function createEnvironment({ store, provider, log = () => {}, clock = () => Date.now(), refreshMs = 15 * 60000, staleMs = 90 * 60000 }) {
  const zoneOf = id => { const z = W.zoneById(String(id || '')); if (!z) throw new HttpError(400, 'bad_zone', 'Unknown zone.'); return z; };
  const inflight = new Map();

  async function refresh(zone) {
    if (inflight.has(zone.id)) return inflight.get(zone.id);
    const p = (async () => {
      const prev = await store.get('W#' + zone.id, 'CUR');
      try {
        const reading = await provider.current(zone);
        await store.put('W#' + zone.id, 'CUR', { reading, error: null, at: clock(), ttl: Math.ceil(clock() / 1000) + 7 * 86400 });
        return { reading, error: null };
      } catch (err) {
        log('warn', 'weather_failed', { zone: zone.id, code: err.code || 'error' });
        await store.put('W#' + zone.id, 'CUR', { reading: prev ? prev.reading : null, error: err.code || 'error', at: clock(), ttl: Math.ceil(clock() / 1000) + 7 * 86400 });
        return { reading: prev ? prev.reading : null, error: err.code || 'error' };
      } finally { inflight.delete(zone.id); }
    })();
    inflight.set(zone.id, p);
    return p;
  }

  async function current(zone) {
    let e = await store.get('W#' + zone.id, 'CUR');
    if (!e || clock() - e.at > refreshMs) e = await refresh(zone);
    const r = e.reading;
    if (!r) return { zone: zone.id, status: 'unavailable', reading: null, error: e.error || 'not_fetched' };
    const age = clock() - (r.observedAt || r.fetchedAt);
    return { zone: zone.id, status: age > staleMs ? 'stale' : e.error ? 'stale_refresh_failed' : 'current', ageMin: Math.round(age / 60000), reading: r, error: e.error || null };
  }

  return {
    zones: async () => ({ city: 'Delhi NCR', zones: W.ZONES.map(z => ({ id: z.id, name: z.name })), attribution: provider.name === 'open-meteo' ? W.ATTRIBUTION : null, provider: provider.name }),
    async weather(q = {}) {
      const w = await current(zoneOf(q.zone));
      const wc = w.reading ? Env.windChill(w.reading.temperatureC, w.reading.windMs) : { value: null, reason: 'no_weather' };
      return { ...w, windChillC: wc.value, windChillReason: wc.reason, attribution: w.reading && w.reading.kind === 'live' ? W.ATTRIBUTION : null };
    },
    async exposure(q = {}) {
      const w = await current(zoneOf(q.zone));
      const n = v => (v == null || v === '' ? undefined : Number(v));
      const clothing = Env.CLOTHING[q.clothing] ? q.clothing : 'regular';
      const activity = Env.ACTIVITY[q.activity] ? q.activity : 'riding';
      const cloOverride = n(q.clo), MOverride = n(q.met), relativeAirMs = n(q.air), elapsedMin = n(q.elapsedMin) || 0;
      if (cloOverride != null && !(cloOverride >= 0.3 && cloOverride <= 4.5)) throw new HttpError(400, 'bad_clo', 'clo must be between 0.3 and 4.5.');
      if (MOverride != null && !(MOverride >= 40 && MOverride <= 450)) throw new HttpError(400, 'bad_met', 'met must be 40–450 W/m².');
      if (relativeAirMs != null && !(relativeAirMs >= 0 && relativeAirMs <= 30)) throw new HttpError(400, 'bad_air', 'air must be 0–30 m/s.');
      const est = Env.estimate({ weather: w.reading, clothing, activity, cloOverride, MOverride, relativeAirMs, elapsedMin: Math.min(24 * 60, Math.max(0, elapsedMin)), now: clock() });
      return { ...est, weatherStatus: w.status, disclaimer: 'Experimental estimate from a published cold-stress model. Not a safe time. Your own sense of cold matters more.' };
    },
    async waypoints(q = {}) { return Way.forZone(zoneOf(q.zone).id, { now: clock() }); },
    async pollAll() {
      const out = {};
      for (const z of W.ZONES) out[z.id] = (await refresh(z)).error || 'ok';
      return out;
    },
    validZone: id => !!W.zoneById(id)
  };
}
