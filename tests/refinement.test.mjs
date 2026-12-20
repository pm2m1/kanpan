// Regression tests for the pre-deployment refinement pass: weather provider
// configuration, distinct weather states, the rider clock ("never 'now'"),
// contact overdue duration and wording that must not overclaim.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createPlatform } from '../backend/src/platform.mjs';
import { createMemStore } from '../backend/src/mem-store.mjs';
import { handleHttp } from '../backend/src/http.mjs';
import { configFromEnv } from '../backend/src/aws.mjs';

const require = createRequire(import.meta.url);
const Live = require('../web/live-model.js');
const A = require('../web/lib/assessment.js');
const Weather = require('../web/lib/weather.js');

const T0 = Date.UTC(2026, 11, 20, 0, 30);
const MIN = 60000;
const baseEnv = { TABLE_NAME: 't', SCHEDULE_GROUP: 'g', WORKER_FUNCTION_ARN: 'arn:w', SCHEDULER_ROLE_ARN: 'arn:r' };

async function platform({ weather }) {
  let now = T0;
  const p = await createPlatform({ store: createMemStore(), scheduler: { async schedule() {}, async cancel() {} }, clock: () => now, mode: 'local', weatherProvider: weather });
  const api = async (method, path, { token, body, query } = {}) => {
    const r = await handleHttp({ requestContext: { http: { method } }, rawPath: path, rawQueryString: query || '', headers: token ? { authorization: 'Bearer ' + token } : {}, body: body ? JSON.stringify(body) : undefined }, p);
    return { status: r.statusCode, body: JSON.parse(r.body) };
  };
  return { p, api, plus: ms => { now += ms; } };
}

test('weather provider is chosen explicitly; an unknown value means no weather, never live calls', () => {
  assert.equal(configFromEnv({ ...baseEnv }).weatherProvider, 'none');
  assert.equal(configFromEnv({ ...baseEnv, WEATHER_PROVIDER: 'fixture' }).weatherProvider, 'fixture');
  assert.equal(configFromEnv({ ...baseEnv, WEATHER_PROVIDER: 'open-meteo' }).weatherProvider, 'open-meteo');
  assert.equal(configFromEnv({ ...baseEnv, WEATHER_PROVIDER: 'openmeteo-typo' }).weatherProvider, 'none');
  const t = readFileSync(new URL('../backend/template.yaml', import.meta.url), 'utf8');
  assert.match(t, /WeatherProvider:\s*\n\s*Type: String\s*\n\s*Default: fixture\s*\n\s*AllowedValues: \[none, fixture, open-meteo\]/);
  assert.match(t, /WEATHER_PROVIDER: !Ref WeatherProvider/);
  assert.doesNotMatch(t, /WEATHER_PROVIDER: open-meteo/, 'live weather is never hard-coded');
});

test('with no weather provider a shift with a zone still starts, and weather says "not configured" (404)', async () => {
  const ctx = await platform({ weather: null });
  const s = await ctx.api('POST', '/v1/sessions', { body: { intervalMin: 5, riderLabel: 'Arjun', contactLabel: 'Meera', zone: 'dl-old' } });
  assert.equal(s.status, 201, JSON.stringify(s.body));
  assert.equal(s.body.zone, 'dl-old');
  assert.equal((await ctx.api('GET', '/v1/weather', { query: 'zone=dl-old' })).status, 404);
  assert.equal((await ctx.api('POST', '/v1/sessions', { body: { intervalMin: 5, riderLabel: 'A', contactLabel: 'M', zone: 'atlantis' } })).status, 400, 'unknown zones still rejected');
});

test('a live provider that fails yields "unavailable" with no reading — never a guessed one', async () => {
  let calls = 0;
  const provider = Weather.openMeteoProvider({ fetch: async () => { calls++; throw new TypeError('network down'); } });
  const ctx = await platform({ weather: provider });
  const r = await ctx.api('GET', '/v1/weather', { query: 'zone=dl-old' });
  assert.equal(r.status, 200);
  assert.ok(calls >= 1, 'the provider was asked');
  assert.equal(r.body.reading, null);
  assert.match(r.body.status, /unavailable/);
});

test('each missing-weather reason has its own rider text; demo weather is labelled', () => {
  const texts = new Set();
  for (const why of ['no_zone', 'loading', 'offline', 'not_configured', 'provider_unavailable', 'error']) {
    const a = A.assess({ envReason: why, server: null, lang: 'en' }, T0);
    assert.equal(a.dimensions.environment.state, 'UNKNOWN');
    assert.ok(a.dimensions.environment.text && a.dimensions.environment.text !== 'No weather for your zone yet.', why);
    texts.add(a.dimensions.environment.text);
    assert.ok(A.assess({ envReason: why, lang: 'hi' }, T0).dimensions.environment.text, 'hindi ' + why);
  }
  assert.equal(texts.size, 6, 'six distinct sentences');
  const demo = A.assess({ env: { status: 'current', demo: true, progress: { fraction: 0.1 }, model: { ok: true } }, lang: 'en' }, T0);
  if (demo.dimensions.environment.state === 'MONITORING') assert.match(demo.dimensions.environment.text, /Demonstration weather, not a measurement/);
});

test('escalation "none" is scoped to the current deadline (an earlier alert may exist)', () => {
  assert.equal(A.TEXT.escalation.NONE.en, 'No alert about the current deadline.');
});

test('clock formatting never says "now" and counts overdue time to the second', () => {
  assert.equal(Live.duration(0), '0:00');
  assert.equal(Live.duration(42000), '0:42');
  assert.equal(Live.duration(12 * MIN + 5000), '12:05');
  assert.equal(Live.duration(3600000 + 4 * MIN + 9000), '1:04:09');
  assert.equal(Live.duration(-5000), '0:00', 'never negative');
  assert.equal(Live.spanWords(40000), '40 s');
  assert.equal(Live.spanWords(4 * MIN), '4 min');
  assert.equal(Live.spanWords(65 * MIN), '1 h 05 min');
  const ui = readFileSync(new URL('../web/live-ui.js', import.meta.url), 'utf8');
  assert.doesNotMatch(ui, /'now' : `\$\{-mins\} min ago`/, 'the old "now" countdown is gone');
  assert.match(ui, /clockOverdue/);
});

test('contact view: overdue carries its duration; a late receipt keeps the missed deadline in the history', () => {
  const tl = { serverNow: T0, session: { riderLabel: 'Arjun', contactLabel: 'Meera', deadline: T0 + 5 * MIN, endedAt: null, deadlineVer: 1 }, events: [{ type: 'started', at: T0 }] };
  const od = Live.contactLiveView(tl, { fetchedAt: T0 + 9 * MIN, clientNow: T0 + 9 * MIN });
  assert.equal(od.kind, 'overdue');
  assert.equal(od.overdueMs, 4 * MIN);
  const late = { ...tl, session: { ...tl.session, deadline: T0 + 15 * MIN }, events: [...tl.events, { type: 'overdue', at: T0 + 5 * MIN, dueAt: T0 + 5 * MIN }, { type: 'received', at: T0 + 10 * MIN, dueAt: T0 + 5 * MIN, late: true }] };
  const v = Live.contactLiveView(late, { fetchedAt: T0 + 10 * MIN, clientNow: T0 + 10 * MIN });
  assert.equal(v.kind, 'late');
  assert.match(v.detail, /missed deadline stays in the history/);
  assert.ok(v.events.some(e => e.type === 'overdue'));
});

test('contact UI never counts a pending email as "on" and explains a switched-off link without guessing', () => {
  const su = readFileSync(new URL('../web/shift-ui.js', import.meta.url), 'utf8');
  assert.doesNotMatch(su, /s\.status === 'active' \|\| s\.status === 'pending_confirmation'/, 'pending is not grouped with active');
  assert.match(su, /const on = contact\.subs\.filter\(s => s\.status === 'active'\)/);
  assert.doesNotMatch(su, /device\(s\)\/address\(es\)/, 'the imprecise count is gone');
  assert.match(su, /Nobody has alerts switched on, so Kanpan cannot alert anyone automatically/);
  const ui = readFileSync(new URL('../web/live-ui.js', import.meta.url), 'utf8');
  assert.match(ui, /may be mistyped, the rider may have switched it off, or the shift was deleted/);
  assert.match(ui, /ttlMs: 4000/, 'copy confirmations clear themselves');
});

test('the rider page lays the shift out in two columns and keeps every existing hook', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const session = html.slice(html.indexOf('data-l-when="session"'), html.indexOf('data-s-summary'));
  assert.ok(session.indexOf('rgrid__main') < session.indexOf('data-l-act="tap"') && session.indexOf('data-l-act="tap"') < session.indexOf('rgrid__side'), 'check-in button is in the primary column');
  for (const hook of ['data-l-in', 'data-l-due', 'data-l-last', 'data-l-net', 'data-s-elapsed', 'data-s-env', 'data-s-contacts', 'data-s-recent', 'data-s-way', 'data-s-dims', 'data-glove', 'data-l-sharebox', 'data-s-sensor-toggle', 'data-s-pocket', 'data-l-act="end"']) assert.ok(session.includes(hook), hook);
  const css = readFileSync(new URL('../web/styles/app.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /grid-template-columns: minmax\(0, 520px\)/, 'the narrow 520 px column is gone');
  assert.match(css, /\.rgrid \{ grid-template-columns: minmax\(0, 1fr\) minmax\(0, 1fr\)/);
});

test('PWA: the service worker cache version is a fingerprint of the shell, so every shell change invalidates old caches', async () => {
  const { shellFingerprint, currentVersion } = await import('../scripts/sw-version.mjs');
  assert.equal(currentVersion(), shellFingerprint(), 'run: node scripts/sw-version.mjs');
  const sw = readFileSync(new URL('../web/sw.js', import.meta.url), 'utf8');
  assert.match(sw, /k\.startsWith\('kanpan-shell-'\) && k !== VERSION/, 'old shell caches are deleted on activate');
});

// ---------- evidence: abstention and handling vs walking ----------
const D = require('../web/dsp.js');
const E = require('../web/lib/evidence.js');
const Sim = require('../web/motion-sim.js');
function track(segments, seed) {
  const sc = Sim.scene(segments, { seed });
  const tr = E.createTracker();
  const out = [];
  for (let t = 4000; t <= sc.seconds * 1000; t += 2000) out.push(tr.push(D.analyzeWindow(sc.samples.filter(s => s.t <= t), { endT: t }), { endT: t }));
  return out;
}

test('an uncalibrated detector abstains: it never reports "no persistent pattern"', () => {
  for (const kind of ['walking', 'vehicle', 'handling']) {
    const out = track([{ kind, seconds: 50 }], 41);
    assert.ok(out.every(o => o.state !== 'NO_PATTERN' && o.state !== 'POSSIBLE_TREMOR'), kind + ': ' + [...new Set(out.map(o => o.state))]);
    const last = out.at(-1);
    assert.equal(last.state, 'INSUFFICIENT');
    assert.equal(last.reason, 'not_calibrated');
    assert.equal(last.abstaining, true);
    assert.equal(last.calibrated, false);
  }
  const still = track([{ kind: 'still', seconds: 40 }], 41).at(-1);
  assert.equal(still.state, 'NO_PATTERN', 'once calibrated, a negative is a real negative');
  assert.equal(still.calibrated, true);
  assert.equal(still.abstaining, false);
  const a = A.assess({ motion: { state: 'INSUFFICIENT', reason: 'not_calibrated', evidence: { candidateSeconds: 0, validSeconds: 30 } }, lang: 'en' }, T0);
  assert.match(a.dimensions.motion.text, /not calibrated yet, so it cannot say anything/);
  assert.doesNotMatch(a.dimensions.motion.text, /No persistent/);
});

test('aperiodic low-frequency handling is not called walking; periodic gait still is (development seeds, not the eval self-test)', () => {
  const count = (kind, seeds) => {
    const c = {};
    for (const seed of seeds) {
      const sc = Sim.scene([{ kind, seconds: 40 }], { seed });
      for (let t = 4000; t <= 40000; t += 2000) { const k = E.classify(D.analyzeWindow(sc.samples.filter(s => s.t <= t), { endT: t }), { floor: null }).activity; c[k] = (c[k] || 0) + 1; }
    }
    return c;
  };
  const seeds = [31, 32, 33, 34, 35];
  const w = count('walking', seeds), h = count('handling', seeds);
  const tot = o => Object.values(o).reduce((x, y) => x + y, 0);
  assert.ok((w.walking || 0) / tot(w) > 0.9, 'walking ' + JSON.stringify(w));
  assert.ok((h.handling || 0) / tot(h) > 0.7, 'handling ' + JSON.stringify(h));
  assert.ok((h.walking || 0) / tot(h) < 0.2, 'handling mistaken for walking ' + JSON.stringify(h));
  // Handling context uses the stricter tremor thresholds.
  const win = { status: 'ok', t: 0, reasons: [], features: { rms: 0.3, bands: { gait: 0.001, tremor: 0.6, vehicle: 0, total: 1 }, ratios: { tremorTotal: 0.6, tremorGait: 50 }, peakHz: 7, sharpnessQ: 4, prominenceDb: 20, entropy: 0.3 } };
  assert.equal(E.classify(win, { floor: 1e-4, context: 'mixed' }).activity, 'candidate_tremor');
  assert.equal(E.classify(win, { floor: 1e-4, context: 'handling' }).activity, 'unknown', 'share 0.6 < 0.7 and Q 4 < 5 while handling');
});

test('IAM: both functions get only the DynamoDB item actions the store uses, on this table only', async () => {
  const src = readFileSync(new URL('../backend/src/ddb-store.mjs', import.meta.url), 'utf8');
  const used = new Set([...src.matchAll(/new (\w+)Command\(/g)].map(m => m[1]));
  assert.deepEqual([...used].sort(), ['Delete', 'Get', 'Put', 'Query', 'TransactWrite', 'Update']);
  const t = readFileSync(new URL('../backend/template.yaml', import.meta.url), 'utf8');
  assert.doesNotMatch(t, /DynamoDBCrudPolicy|dynamodb:\*|dynamodb:Scan|dynamodb:Batch/);
  assert.equal((t.match(/Action: \[dynamodb:GetItem, dynamodb:PutItem, dynamodb:UpdateItem, dynamodb:DeleteItem, dynamodb:Query, dynamodb:ConditionCheckItem\]\n\s+Resource: !GetAtt Table\.Arn/g) || []).length, 2);
});

test('a contact can switch off only their own alerts; the rider can switch off anyone’s; acknowledgement is contact-only', async () => {
  const ctx = await platform({ weather: null });
  const s = (await ctx.api('POST', '/v1/sessions', { body: { intervalMin: 5, riderLabel: 'Arjun', contactLabel: 'Meera', contact2Label: 'Ravi' } })).body;
  const sub = async token => (await ctx.api('POST', `/v1/sessions/${s.sessionId}/notifications/subscribe`, { token, body: { channel: 'local', consent: true } })).body.subId;
  const ravis = await sub(s.contact2Token);
  const unsub = (token, subId) => ctx.api('POST', `/v1/sessions/${s.sessionId}/notifications/unsubscribe`, { token, body: { subId } });
  assert.equal((await unsub(s.contactToken, ravis)).status, 404, 'Meera cannot remove Ravi’s alerts');
  assert.equal((await unsub(s.contact2Token, ravis)).status, 200);
  const again = await sub(s.contact2Token);
  assert.equal((await unsub(s.riderToken, again)).status, 200, 'the rider can');
  assert.equal((await ctx.api('POST', `/v1/sessions/${s.sessionId}/acknowledge`, { token: s.riderToken })).status, 403);
});

test('every CloudWatch alarm can notify the operator; the page may never ask for location', () => {
  const t = readFileSync(new URL('../backend/template.yaml', import.meta.url), 'utf8');
  const alarms = (t.match(/Type: AWS::CloudWatch::Alarm/g) || []).length;
  assert.ok(alarms >= 4);
  assert.equal((t.match(/AlarmActions: !If \[AlarmTopicOn, \[!Ref OperatorAlarmTopicArn\], !Ref AWS::NoValue\]/g) || []).length, alarms);
  const srv = readFileSync(new URL('../backend/local/server.mjs', import.meta.url), 'utf8');
  assert.match(srv, /'permissions-policy': 'geolocation=\(\),/);
  // Only the backend calls the weather provider; the page may connect to its own origin only.
  assert.match(srv, /connect-src 'self';/);
  for (const f of ['live-ui.js', 'shift-ui.js', 'app.js', 'lab.js', 'evidence-ui.js']) assert.doesNotMatch(readFileSync(new URL('../web/' + f, import.meta.url), 'utf8'), /openMeteoProvider\(/, f);
  for (const f of ['live-ui.js', 'shift-ui.js', 'app.js', 'lib/waypoints.js', 'lib/weather.js']) assert.doesNotMatch(readFileSync(new URL('../web/' + f, import.meta.url), 'utf8'), /navigator\.geolocation/, f);
});
