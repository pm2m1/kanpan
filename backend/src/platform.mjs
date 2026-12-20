// Composes the Kanpan backend from its modules. The core deadline ledger
// (core.mjs) knows nothing about notifications, telemetry, weather or teams;
// those modules attach through hooks. Every module is AWS-free: adapters for
// Scheduler, DynamoDB, SNS, Web Push, Open-Meteo and Bedrock are injected.

import { createService, cleanLabel } from './core.mjs';
import { HttpError } from './core-errors.mjs';
import { createEscalation, createLocalSink } from './escalation.mjs';
import { createTelemetry } from './telemetry.mjs';
import { createTeams, summarizeShift } from './teams.mjs';
import { createEnvironment } from './environment.mjs';
import { createAdvisory } from './advisory.mjs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Env = require('./shared/environment.cjs');
const Wx = require('./shared/weather.cjs');

const CLOTHING = new Set(Object.keys(Env.CLOTHING));
const ACTIVITY = new Set(Object.keys(Env.ACTIVITY));

function validTz(tz) {
  if (typeof tz !== 'string' || tz.length > 40) return false;
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; }
}

// Runs every module's handler for a hook. timelineExtra results are merged;
// onTimer returns the first handler that recognises the kind.
function composeHooks(target, modules) {
  const names = new Set(modules.flatMap(m => Object.keys(m || {})));
  for (const name of names) {
    const fns = modules.map(m => m && m[name]).filter(Boolean);
    if (name === 'onTimer') target[name] = async (...a) => { for (const f of fns) { const r = await f(...a); if (r !== undefined) return r; } return undefined; };
    else if (name === 'timelineExtra') target[name] = async (...a) => Object.assign({}, ...(await Promise.all(fns.map(f => f(...a)))));
    // Pure and synchronous: items committed in the ledger's transaction.
    else if (name === 'outboxItems') target[name] = (...a) => fns.flatMap(f => f(...a) || []);
    // The notification reconcile has one owner and its result matters.
    else if (name === 'onNotify') { if (fns.length !== 1) throw new Error('exactly one onNotify handler'); target[name] = fns[0]; }
    else target[name] = async (...a) => { for (const f of fns) await f(...a); };
  }
}

export async function createPlatform({ store, scheduler, log = () => {}, cfg = {}, mode = 'local', clock = () => Date.now(), sleep, random, channels, weatherProvider, rephrase = null } = {}) {
  const hooks = {};
  const service = createService({ store, scheduler, log, clock, hooks, ...(sleep ? { sleep } : {}), ...(random ? { random } : {}) });

  // Notification channels: the local sink exists only in local mode. Real
  // channels are passed in explicitly by the AWS wiring (or by a developer
  // who sets them up on purpose); nothing is sent by default.
  const sink = mode === 'local' ? createLocalSink({ clock }) : null;
  const ch = { ...(sink ? { local: sink } : {}), ...(channels || {}) };

  const escalation = createEscalation({ service, store, channels: ch, log, clock, ...(sleep ? { sleep } : {}), cfg: cfg.escalation || {} });
  const telemetry = createTelemetry({ service, store, log, clock, cfg: cfg.telemetry || {} });
  const teams = createTeams({ store, service, telemetry, log, clock, ...(random ? { random } : {}) });
  const environment = weatherProvider ? createEnvironment({ store, provider: weatherProvider, log, clock }) : null;
  const advisory = createAdvisory({ service, rephrase, log });

  const startHooks = {
    async validateStart(input) {
      const meta = {}, reply = {};
      if (input.zone != null) {
        // The zone list is static, so it is checked even when no weather
        // provider is configured: the shift still starts, and the weather
        // routes then answer "not configured" instead of inventing a reading.
        if (!Wx.zoneById(input.zone)) throw new HttpError(400, 'bad_zone', 'Unknown zone.');
        meta.zone = input.zone;
      }
      if (input.clothing != null) { if (!CLOTHING.has(input.clothing)) throw new HttpError(400, 'bad_clothing', 'clothing must be light, regular or heavy.'); meta.clothing = input.clothing; }
      if (input.clo != null) { const c = Number(input.clo); if (!(c >= 0.3 && c <= 4.5)) throw new HttpError(400, 'bad_clo', 'clo must be between 0.3 and 4.5.'); meta.clo = c; }
      if (input.activity != null) { if (!ACTIVITY.has(input.activity)) throw new HttpError(400, 'bad_activity', 'Unknown activity.'); meta.activity = input.activity; }
      if (input.lang != null) { if (input.lang !== 'en' && input.lang !== 'hi') throw new HttpError(400, 'bad_lang', 'lang must be en or hi.'); meta.lang = input.lang; }
      if (input.tz != null) { if (!validTz(input.tz)) throw new HttpError(400, 'bad_tz', 'Unknown time zone.'); meta.tz = input.tz; }
      if (input.shareMotion === true) meta.shareMotion = true;
      if (input.team != null) {
        if (input.shareWithTeam !== true) throw new HttpError(400, 'team_consent_required', 'Joining a team needs shareWithTeam: true.');
        const t = await teams.verifyJoin(input.team);
        meta.teamId = t.teamId; reply.team = { id: t.teamId, name: t.name, retentionDays: t.retentionDays };
      }
      if (meta.zone && environment) {
        try { const w = await environment.weather({ zone: meta.zone }); if (w.reading) meta.startTempC = w.reading.temperatureC; } catch { /* weather is optional */ }
      }
      Object.assign(reply, { zone: meta.zone || null, lang: meta.lang || 'en', shareMotion: !!meta.shareMotion });
      return { meta, reply };
    },
    async timelineExtra(meta, role, stored) {
      return meta.endedAt && role === 'rider' ? { summary: summarizeShift(meta, stored) } : {};
    },
    async onTimer(kind) {
      if (kind !== 'weather') return undefined;
      if (!environment) return 'no_weather_provider';
      const r = await environment.pollAll();
      log('info', 'weather_polled', r);
      return 'polled';
    }
  };
  hooks.validateStart = startHooks.validateStart;
  composeHooks(hooks, [escalation.hooks, telemetry.hooks, teams.hooks, { timelineExtra: startHooks.timelineExtra, onTimer: startHooks.onTimer }]);

  return { service, hooks, cfg, mode, escalation, telemetry, teams, environment, advisory, sink };
}

export { cleanLabel };
