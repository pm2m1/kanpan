// Zone-based weather: provider interface, fixture provider, Open-Meteo
// adapter, and a zone cache with freshness. Shared by the browser demo and
// the backend (which polls once per zone and shares the reading with every
// worker in that zone; no worker location is needed).
//
// A reading is always { zone, temperatureC, humidity, windMs, observedAt,
// fetchedAt, source, kind } where kind is 'live' (from a provider) or
// 'fixture' (demonstration values, never presented as a measurement).
//
// Open-Meteo (https://open-meteo.com/): free for non-commercial use, no key,
// under 10 000 calls/day; data CC BY 4.0 and must be attributed. Its
// "current" values are model data (interpolated from hourly forecasts in
// India), not a station observation. Wind is at 10 m.
(function () {
  'use strict';

  // Demonstration city: Delhi NCR. Coordinates are approximate centroids of
  // well-known areas, used only to ask for gridded weather.
  const ZONES = Object.freeze([
    { id: 'dl-central', city: 'Delhi NCR', name: { en: 'Central Delhi (Connaught Place)', hi: 'मध्य दिल्ली (कनॉट प्लेस)' }, lat: 28.632, lon: 77.217 },
    { id: 'dl-old', city: 'Delhi NCR', name: { en: 'Old Delhi (Chandni Chowk)', hi: 'पुरानी दिल्ली (चाँदनी चौक)' }, lat: 28.656, lon: 77.231 },
    { id: 'dl-south', city: 'Delhi NCR', name: { en: 'South Delhi (Saket)', hi: 'दक्षिण दिल्ली (साकेत)' }, lat: 28.524, lon: 77.207 },
    { id: 'dl-east', city: 'Delhi NCR', name: { en: 'East Delhi (Laxmi Nagar)', hi: 'पूर्वी दिल्ली (लक्ष्मी नगर)' }, lat: 28.630, lon: 77.278 },
    { id: 'dl-west', city: 'Delhi NCR', name: { en: 'West Delhi (Rajouri Garden)', hi: 'पश्चिमी दिल्ली (राजौरी गार्डन)' }, lat: 28.649, lon: 77.123 },
    { id: 'ncr-gurugram', city: 'Delhi NCR', name: { en: 'Gurugram', hi: 'गुरुग्राम' }, lat: 28.460, lon: 77.027 },
    { id: 'ncr-noida', city: 'Delhi NCR', name: { en: 'Noida', hi: 'नोएडा' }, lat: 28.536, lon: 77.391 }
  ]);
  const zoneById = id => ZONES.find(z => z.id === id) || null;

  // Nearest zone to an optional one-off location (never stored).
  function nearestZone(lat, lon) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    let best = null, bd = Infinity;
    for (const z of ZONES) { const d = haversineKm(lat, lon, z.lat, z.lon); if (d < bd) { bd = d; best = z; } }
    return bd <= 60 ? { zone: best, km: bd } : null;
  }
  function haversineKm(a, b, c, d) {
    const r = Math.PI / 180, dl = (c - a) * r, dn = (d - b) * r;
    const h = Math.sin(dl / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin(dn / 2) ** 2;
    return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  // Fixture: a cold Delhi morning, deterministic, clearly labelled.
  // Values are illustrative, not observations.
  const FIXTURE = Object.freeze({ temperatureC: 6, humidity: 85, windMs: 2.5 });
  function fixtureProvider({ values = {}, clock = () => Date.now() } = {}) {
    return {
      name: 'fixture',
      async current(zone) {
        const v = { ...FIXTURE, ...(values[zone.id] || {}) };
        const now = clock();
        return { zone: zone.id, ...v, observedAt: now - 10 * 60000, fetchedAt: now, source: 'Kanpan demonstration fixture (not a measurement)', kind: 'fixture' };
      }
    };
  }

  // Open-Meteo adapter. `fetch` is injected (tests never touch the network).
  function openMeteoProvider({ fetch: f = typeof fetch !== 'undefined' ? fetch : null, timeoutMs = 5000, base = 'https://api.open-meteo.com/v1/forecast', clock = () => Date.now() } = {}) {
    if (!f) throw new Error('fetch unavailable');
    return {
      name: 'open-meteo',
      url(zone) {
        return `${base}?latitude=${zone.lat}&longitude=${zone.lon}&current=temperature_2m,relative_humidity_2m,wind_speed_10m&wind_speed_unit=ms&timezone=GMT`;
      },
      async current(zone) {
        const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
        let res;
        try { res = await f(this.url(zone), { signal: ctrl && ctrl.signal, headers: { accept: 'application/json' } }); }
        catch (err) { throw Object.assign(new Error('weather network error'), { code: (err && err.name) === 'AbortError' ? 'timeout' : 'network' }); }
        finally { if (timer) clearTimeout(timer); }
        let body = null;
        try { body = await res.json(); } catch (e) { /* handled below */ }
        if (!res.ok || !body || body.error) throw Object.assign(new Error('weather provider error'), { code: 'provider', status: res.status, reason: body && body.reason });
        return parseOpenMeteo(body, zone, clock());
      }
    };
  }

  // Strict parse: units checked, missing values stay missing.
  function parseOpenMeteo(body, zone, fetchedAt) {
    const c = body && body.current, u = (body && body.current_units) || {};
    if (!c || typeof c.time !== 'string') throw Object.assign(new Error('weather response without current block'), { code: 'parse' });
    if (u.wind_speed_10m && u.wind_speed_10m !== 'm/s') throw Object.assign(new Error('unexpected wind unit ' + u.wind_speed_10m), { code: 'parse' });
    if (u.temperature_2m && u.temperature_2m !== '°C') throw Object.assign(new Error('unexpected temperature unit'), { code: 'parse' });
    const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    // timezone=GMT: "2026-12-20T03:15" is UTC.
    const observedAt = Date.parse(c.time.length === 16 ? c.time + ':00Z' : c.time);
    return {
      zone: zone.id, temperatureC: num(c.temperature_2m), humidity: num(c.relative_humidity_2m), windMs: num(c.wind_speed_10m),
      observedAt: Number.isFinite(observedAt) ? observedAt : null, fetchedAt, intervalS: num(c.interval),
      source: 'Open-Meteo.com (model data, CC BY 4.0)', kind: 'live'
    };
  }

  // Zone cache: one reading per zone shared by everyone in it. A failed
  // refresh keeps the last good reading but marks it stale with the error.
  function createWeatherCache({ provider, refreshMs = 15 * 60000, staleMs = 90 * 60000, clock = () => Date.now() } = {}) {
    const entries = new Map();
    const inflight = new Map();
    async function refresh(zone) {
      if (inflight.has(zone.id)) return inflight.get(zone.id);
      const p = (async () => {
        try {
          const r = await provider.current(zone);
          entries.set(zone.id, { reading: r, error: null, at: clock() });
        } catch (err) {
          const prev = entries.get(zone.id);
          entries.set(zone.id, { reading: prev ? prev.reading : null, error: err.code || 'error', at: clock() });
        } finally { inflight.delete(zone.id); }
        return view(zone.id);
      })();
      inflight.set(zone.id, p);
      return p;
    }
    function view(zoneId) {
      const e = entries.get(zoneId);
      if (!e || !e.reading) return { zone: zoneId, status: 'unavailable', reading: null, error: e ? e.error : 'not_fetched' };
      const age = clock() - (e.reading.observedAt || e.reading.fetchedAt);
      const status = age > staleMs ? 'stale' : e.error ? 'stale_refresh_failed' : 'current';
      return { zone: zoneId, status, reading: e.reading, ageMin: Math.round(age / 60000), error: e.error };
    }
    async function get(zoneId, { force = false } = {}) {
      const zone = zoneById(zoneId);
      if (!zone) return { zone: zoneId, status: 'unknown_zone', reading: null };
      const e = entries.get(zoneId);
      if (force || !e || clock() - e.at > refreshMs) return refresh(zone);
      return view(zoneId);
    }
    return { get, refresh: id => refresh(zoneById(id)), view, put: (id, reading) => entries.set(id, { reading, error: null, at: clock() }), snapshot: () => ZONES.map(z => view(z.id)) };
  }

  const ATTRIBUTION = { text: 'Weather data by Open-Meteo.com', href: 'https://open-meteo.com/', license: 'CC BY 4.0' };

  const api = { ZONES, zoneById, nearestZone, haversineKm, FIXTURE, fixtureProvider, openMeteoProvider, parseOpenMeteo, createWeatherCache, ATTRIBUTION };
  if (typeof module !== 'undefined') module.exports = api;
  else window.kanpanWeather = api;
})();
