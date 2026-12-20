// Platform modules: notifications/escalation, Web Push (RFC 8291 vector),
// telemetry and heartbeat, teams/analytics, environment API, advisory with
// mocked model responses, HTTP contracts. All local: the "providers" are
// fakes and the sink records instead of sending.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createPlatform } from '../backend/src/platform.mjs';
import { createMemStore } from '../backend/src/mem-store.mjs';
import { handleHttp } from '../backend/src/http.mjs';
import { encrypt, decrypt, vapidAuthorization, validateSubscription, generateVapidKeys, createWebPushChannel } from '../backend/src/webpush.mjs';
import { createBedrockRephraser, checkRephrase } from '../backend/src/advisory.mjs';
import { createSnsEmailChannel, scheduleName, createAwsScheduler } from '../backend/src/aws.mjs';
import { aggregate, toCsv, isoWeek } from '../backend/src/teams.mjs';
import { createVerify, createPublicKey } from 'node:crypto';

const require = createRequire(import.meta.url);
const Weather = require('../web/lib/weather.js');
const Advisory = require('../web/lib/advisory.js');

const T0 = Date.UTC(2026, 11, 20, 0, 30); // 06:00 IST
const MIN = 60000;

async function setup({ channels, rephrase, weather = true } = {}) {
  let now = T0;
  const timers = [];
  const store = createMemStore();
  // Mirrors production naming: one schedule per (kind, session, version, suffix);
  // creating an existing one is a no-op (ConflictException → existing).
  const scheduler = {
    async schedule(s) { if (!timers.some(t => !t.cancelled && t.kind === s.kind && t.sessionId === s.sessionId && t.ver === s.ver && t.suffix === s.suffix)) timers.push(s); },
    async cancel(s) { for (const t of timers) if (t.kind === (s.kind || 'deadline') && t.sessionId === s.sessionId && t.ver === s.ver) t.cancelled = true; }
  };
  const clock = () => now;
  const p = await createPlatform({ store, scheduler, clock, sleep: async ms => { now += ms; }, mode: 'local', channels, rephrase, weatherProvider: weather ? Weather.fixtureProvider({ clock }) : null });
  const api = async (method, path, { token, body, query } = {}) => {
    const r = await handleHttp({ requestContext: { http: { method } }, rawPath: path, rawQueryString: query || '', headers: token ? { authorization: 'Bearer ' + token } : {}, body: body ? JSON.stringify(body) : undefined }, p);
    return { status: r.statusCode, body: JSON.parse(r.body) };
  };
  const fire = async (kind) => { const due = timers.filter(t => !t.cancelled && t.kind === kind && t.at <= now && !t.fired); for (const t of due) { t.fired = true; t.result = await p.service.timerFired({ kind: t.kind, sessionId: t.sessionId, ver: t.ver }); } return due.map(t => t.result); };
  return { p, store, timers, api, fire, plus: ms => { now += ms; }, now: () => now };
}

async function shift(ctx, extra = {}) {
  const r = await ctx.api('POST', '/v1/sessions', { body: { intervalMin: 5, riderLabel: 'Arjun', contactLabel: 'Meera', contact2Label: 'Ravi', zone: 'dl-central', clothing: 'regular', lang: 'en', ...extra } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
}
const subscribeLocal = (ctx, s, token) => ctx.api('POST', `/v1/sessions/${s.sessionId}/notifications/subscribe`, { token, body: { channel: 'local', consent: true } });

test('escalation: overdue → primary alert once → secondary after 3 min without ack → resolution on late receipt', async () => {
  const ctx = await setup();
  const s = await shift(ctx);
  assert.equal((await subscribeLocal(ctx, s, s.contactToken)).status, 201);
  assert.equal((await subscribeLocal(ctx, s, s.contact2Token)).status, 201);
  ctx.plus(5 * MIN + 2000);
  assert.deepEqual(await ctx.fire('deadline'), ['recorded']);
  // Duplicate Scheduler delivery: no second alert.
  assert.equal(await ctx.p.service.timerFired({ sessionId: s.sessionId, ver: 1 }), 'already');
  let out = ctx.p.sink.outbox;
  assert.equal(out.length, 1);
  assert.equal(out[0].to.role, 'contact');
  assert.match(out[0].message.body, /did not receive Arjun's check-in due at 06:05/);
  assert.doesNotMatch(out[0].message.body, /safe|emergency/i);
  // Secondary after the acknowledgement window.
  ctx.plus(3 * MIN);
  assert.deepEqual(await ctx.fire('escalate'), ['escalated']);
  out = ctx.p.sink.outbox;
  assert.equal(out.length, 2);
  assert.equal(out[1].to.role, 'contact2');
  // Rider comes back: exactly one late receipt; both alerted contacts hear about it.
  const key = 'late-key-0001';
  const c1 = await ctx.api('POST', `/v1/sessions/${s.sessionId}/checkins`, { token: s.riderToken, body: { key } });
  const c2 = await ctx.api('POST', `/v1/sessions/${s.sessionId}/checkins`, { token: s.riderToken, body: { key } });
  assert.equal(c1.status, 201); assert.equal(c2.body.status, 'duplicate');
  assert.equal(ctx.p.sink.outbox.length, 4);
  assert.deepEqual(ctx.p.sink.outbox.slice(2).map(m => m.message.step).sort(), ['resolution', 'resolution']);
  const tl = (await ctx.api('GET', `/v1/sessions/${s.sessionId}`, { token: s.contactToken })).body;
  const types = tl.events.map(e => e.type);
  assert.equal(types.filter(t => t === 'overdue').length, 1, 'earlier overdue stays');
  assert.equal(types.filter(t => t === 'received').length, 1, 'exactly one late receipt');
  assert.equal(tl.events.find(e => e.type === 'overdue').source, 'scheduler');
  assert.ok(tl.notifications.latest.resolvedAt);
  assert.ok(tl.notifications.latest.attempts.every(a => a.status === 'accepted'));
});

test('contact acknowledgement stops the secondary step and is recorded once; the rider cannot acknowledge', async () => {
  const ctx = await setup();
  const s = await shift(ctx);
  await subscribeLocal(ctx, s, s.contactToken);
  await subscribeLocal(ctx, s, s.contact2Token);
  assert.equal((await ctx.api('POST', `/v1/sessions/${s.sessionId}/acknowledge`, { token: s.contactToken })).status, 409, 'nothing to acknowledge yet');
  ctx.plus(5 * MIN + 2000);
  await ctx.fire('deadline');
  assert.equal((await ctx.api('POST', `/v1/sessions/${s.sessionId}/acknowledge`, { token: s.riderToken })).status, 403);
  const a1 = await ctx.api('POST', `/v1/sessions/${s.sessionId}/notifications/acknowledge`, { token: s.contactToken });
  const a2 = await ctx.api('POST', `/v1/sessions/${s.sessionId}/acknowledge`, { token: s.contact2Token });
  assert.equal(a1.status, 200); assert.equal(a2.body.duplicate, true); assert.equal(a2.body.ackRole, 'contact');
  ctx.plus(3 * MIN);
  assert.deepEqual(await ctx.fire('escalate'), ['acknowledged']);
  assert.equal(ctx.p.sink.outbox.filter(m => m.to.role === 'contact2').length, 0);
  const tl = (await ctx.api('GET', `/v1/sessions/${s.sessionId}`, { token: s.riderToken })).body;
  assert.equal(tl.events.filter(e => e.type === 'contact_ack').length, 1);
});

test('no subscription is reported honestly; a late check-in that itself records the overdue alerts nobody', async () => {
  const ctx = await setup();
  const s = await shift(ctx);
  ctx.plus(5 * MIN + 2000);
  await ctx.fire('deadline');
  let tl = (await ctx.api('GET', `/v1/sessions/${s.sessionId}`, { token: s.contactToken })).body;
  assert.ok(tl.events.some(e => e.type === 'notification' && e.outcome === 'no_subscription'));
  const s2 = await shift(ctx);
  await subscribeLocal(ctx, s2, s2.contactToken);
  ctx.plus(5 * MIN + 2000);
  // Rider checks in late before the worker runs: overdue + receipt together.
  await ctx.api('POST', `/v1/sessions/${s2.sessionId}/checkins`, { token: s2.riderToken, body: { key: 'early-late-01' } });
  assert.equal(ctx.p.sink.outbox.filter(m => m.message.sid === s2.sessionId).length, 0);
  tl = (await ctx.api('GET', `/v1/sessions/${s2.sessionId}`, { token: s2.riderToken })).body;
  assert.ok(tl.events.some(e => e.type === 'notification' && e.outcome === 'not_sent' && e.detail === 'rider_checked_in_late'));
});

test('transient provider failures are retried with bounded rounds; permanent "gone" revokes the subscription', async () => {
  let calls = 0, mode = 'transient';
  const flaky = { name: 'webpush', publicKey: 'x', async send() { calls++; if (mode === 'transient') throw Object.assign(new Error('busy'), { transient: true, code: 'http_503' }); if (mode === 'gone') throw Object.assign(new Error('gone'), { gone: true, code: 'gone_410' }); return { status: 'accepted' }; } };
  const ctx = await setup({ channels: { webpush: flaky } });
  const s = await shift(ctx);
  const keys = generateVapidKeys();
  const sub = { endpoint: 'https://push.example.test/abc', keys: { p256dh: keys.publicKey, auth: Buffer.alloc(16, 7).toString('base64url') } };
  assert.equal((await ctx.api('POST', `/v1/sessions/${s.sessionId}/notifications/subscribe`, { token: s.contactToken, body: { channel: 'webpush', subscription: sub, consent: true } })).status, 201);
  ctx.plus(5 * MIN + 2000);
  await ctx.fire('deadline');
  assert.equal(calls, 3, 'three inline tries with backoff');
  ctx.plus(3 * MIN);
  mode = 'ok';
  assert.deepEqual(await ctx.fire('escalate'), ['escalated']);
  assert.equal(calls, 4);
  // A second shift where the endpoint has gone away.
  const s2 = await shift(ctx);
  await ctx.api('POST', `/v1/sessions/${s2.sessionId}/notifications/subscribe`, { token: s2.contactToken, body: { channel: 'webpush', subscription: sub, consent: true } });
  mode = 'gone';
  ctx.plus(5 * MIN + 2000);
  await ctx.fire('deadline');
  const list = (await ctx.api('GET', `/v1/sessions/${s2.sessionId}/notifications`, { token: s2.contactToken })).body;
  assert.equal(list.subscriptions[0].status, 'gone');
});

test('a worker that died after recording the overdue is recovered by the Scheduler retry without double alerts', async () => {
  const ctx = await setup();
  const s = await shift(ctx);
  await subscribeLocal(ctx, s, s.contactToken);
  ctx.plus(5 * MIN + 2000);
  // Simulate the crash: the overdue (and its outbox entry) is committed but
  // the notification work never ran.
  const onNotify = ctx.p.hooks.onNotify;
  ctx.p.hooks.onNotify = async () => { throw Object.assign(new Error('killed'), { name: 'Interrupted' }); };
  assert.equal(await ctx.p.service.recordOverdue(s.sessionId, 1, 'scheduler'), 'recorded_notify_deferred');
  ctx.p.hooks.onNotify = onNotify;
  assert.equal(ctx.p.sink.outbox.length, 0);
  assert.equal(ctx.store._items('SWEEP').filter(e => e.kind === 'notify').length, 1, 'the work is durably owed');
  assert.equal(await ctx.p.service.timerFired({ sessionId: s.sessionId, ver: 1 }), 'already');
  assert.equal(ctx.p.sink.outbox.length, 1, 'retry delivered the alert');
  await ctx.p.service.timerFired({ sessionId: s.sessionId, ver: 1 });
  assert.equal(ctx.p.sink.outbox.length, 1, 'and only once');
});

test('subscription needs explicit consent, a contact role, valid input; revocation and shift end remove it', async () => {
  const ctx = await setup();
  const s = await shift(ctx);
  const sub = p => ctx.api('POST', `/v1/sessions/${s.sessionId}/notifications/subscribe`, p);
  assert.equal((await sub({ token: s.contactToken, body: { channel: 'local' } })).body.error, 'consent_required');
  assert.equal((await sub({ token: s.riderToken, body: { channel: 'local', consent: true } })).status, 403);
  assert.equal((await sub({ token: s.contactToken, body: { channel: 'webpush', consent: true, subscription: { endpoint: 'http://insecure.test/x', keys: {} } } })).body.error, 'channel_unavailable');
  assert.equal((await sub({ token: s.contactToken, body: { channel: 'email', email: 'a@b.co', consent: true } })).body.error, 'channel_unavailable');
  const ok = await sub({ token: s.contact2Token, body: { channel: 'local', consent: true } });
  assert.equal(ok.status, 201);
  await ctx.api('POST', `/v1/sessions/${s.sessionId}/revoke`, { token: s.riderToken, body: { role: 'contact2' } });
  const items = ctx.store._items('N#' + s.sessionId).filter(i => i.sk.startsWith('SUB#'));
  assert.equal(items[0].status, 'revoked');
  assert.equal((await sub({ token: s.contact2Token, body: { channel: 'local', consent: true } })).status, 404, 'revoked link is dead');
  const s2 = await shift(ctx);
  await subscribeLocal(ctx, s2, s2.contactToken);
  await ctx.api('POST', `/v1/sessions/${s2.sessionId}/end`, { token: s2.riderToken });
  assert.ok(ctx.store._items('N#' + s2.sessionId).filter(i => i.sk.startsWith('SUB#')).every(i => i.status === 'revoked' && !i.endpoint));
});

test('Web Push: RFC 8291 Appendix A test vector, round trip, VAPID JWT verifies, subscription validation', async () => {
  const body = encrypt({
    payload: 'When I grow up, I want to be a watermelon',
    p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg',
    salt: Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'), asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'
  });
  assert.equal(body.toString('base64url'), 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
  assert.equal(decrypt({ body, uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94', auth: 'BTBZMqHH6r4Tts7J_aSIgg' }), 'When I grow up, I want to be a watermelon');
  const k = generateVapidKeys();
  const h = vapidAuthorization({ endpoint: 'https://fcm.googleapis.com/fcm/send/xyz', subject: 'mailto:ops@example.invalid', ...k, now: T0 });
  const [, jwt, pub] = /^vapid t=([^,]+), k=(.+)$/.exec(h);
  const [hd, cl, sig] = jwt.split('.');
  const claims = JSON.parse(Buffer.from(cl, 'base64url'));
  assert.equal(claims.aud, 'https://fcm.googleapis.com');
  assert.equal(claims.exp, Math.floor(T0 / 1000) + 12 * 3600);
  const P = Buffer.from(pub, 'base64url');
  const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: P.subarray(1, 33).toString('base64url'), y: P.subarray(33).toString('base64url') }, format: 'jwk' });
  assert.ok(createVerify('sha256').update(`${hd}.${cl}`).verify({ key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')));
  assert.equal(validateSubscription({ endpoint: 'http://x.test/', keys: {} }), 'bad_endpoint');
  assert.equal(validateSubscription({ endpoint: 'https://x.test/', keys: { p256dh: 'AAAA', auth: 'AAAA' } }), 'bad_keys');
  // Channel: correct headers, status mapping (fake fetch, nothing sent).
  let seen;
  const ch = createWebPushChannel({ ...k, subject: 'mailto:ops@example.invalid', fetch: async (url, init) => { seen = { url, init }; return { status: 201, headers: { get: () => 'loc' } }; } });
  const sub = { endpoint: 'https://push.example.test/abc', keys: { p256dh: generateVapidKeys().publicKey, auth: Buffer.alloc(16, 1).toString('base64url') } };
  assert.equal((await ch.send(sub, { title: 't', body: 'b', topic: 'kp-1', urgency: 'high' })).status, 'accepted');
  assert.equal(seen.init.headers['content-encoding'], 'aes128gcm');
  assert.equal(seen.init.headers.urgency, 'high');
  const gone = createWebPushChannel({ ...k, subject: 'mailto:o@example.invalid', fetch: async () => ({ status: 410 }) });
  await assert.rejects(gone.send(sub, { title: 't', body: 'b' }), e => e.gone);
});

test('SNS email adapter: filter policy per shift and role, no tokens in the message, typed failures', async () => {
  const sent = [];
  class Cmd { constructor(i) { this.input = i; this.name = this.constructor.name; } }
  const commands = { SubscribeCommand: class SubscribeCommand extends Cmd {}, PublishCommand: class PublishCommand extends Cmd {}, UnsubscribeCommand: class UnsubscribeCommand extends Cmd {} };
  const client = { async send(c) { sent.push(c); if (c.name === 'SubscribeCommand') return { SubscriptionArn: 'arn:aws:sns:ap-south-1:000000000000:t:1' }; return { MessageId: 'm1' }; } };
  const ch = createSnsEmailChannel({ client, commands, topicArn: 'arn:aws:sns:ap-south-1:000000000000:t' });
  const r = await ch.subscribe({ sid: 'S'.repeat(16), role: 'contact', email: 'a@b.co' });
  assert.deepEqual(JSON.parse(sent[0].input.Attributes.FilterPolicy), { sid: ['S'.repeat(16)], role: ['contact'] });
  assert.equal(r.ref, 'arn:aws:sns:ap-south-1:000000000000:t:1');
  await ch.send({ sid: 'S'.repeat(16), role: 'contact' }, Advisory.message('overdue', { rider: 'Arjun', dueAt: T0 }, 'en'));
  assert.equal(sent[1].input.MessageAttributes.sid.StringValue, 'S'.repeat(16));
  assert.doesNotMatch(sent[1].input.Message, /token|#\/watch/i);
  const bad = createSnsEmailChannel({ client: { async send() { throw Object.assign(new Error('x'), { name: 'ThrottlingException' }); } }, commands, topicArn: 'arn:x' });
  await assert.rejects(bad.send({ sid: 's', role: 'contact' }, { title: 't', body: 'b' }), e => e.transient);
});

test('heartbeat is never a check-in; a gap is recorded once as missing data and cleared when it resumes', async () => {
  const ctx = await setup();
  const s = await shift(ctx);
  const hb = await ctx.api('POST', `/v1/sessions/${s.sessionId}/heartbeat`, { token: s.riderToken, body: { sensor: 'running', visible: true } });
  assert.equal(hb.body.isCheckIn, false);
  assert.equal(hb.body.deadline, s.deadline, 'deadline unchanged');
  assert.equal((await ctx.api('POST', `/v1/sessions/${s.sessionId}/heartbeat`, { token: s.contactToken })).status, 403);
  // Spacing: an identical heartbeat seconds later is not stored; a changed sensor state is.
  ctx.plus(5000);
  assert.equal((await ctx.api('POST', `/v1/sessions/${s.sessionId}/heartbeat`, { token: s.riderToken, body: { sensor: 'running', visible: true } })).body.recorded, false);
  assert.equal((await ctx.api('POST', `/v1/sessions/${s.sessionId}/heartbeat`, { token: s.riderToken, body: { sensor: 'suspended', visible: false } })).body.recorded, true);
  ctx.plus(2 * MIN);
  await ctx.api('POST', `/v1/sessions/${s.sessionId}/heartbeat`, { token: s.riderToken, body: {} });
  assert.equal(ctx.timers.filter(t => t.kind === 'heartbeat').length, 1, 'one pending timer, not one per heartbeat');
  ctx.plus(2 * MIN + 1000);
  assert.deepEqual(await ctx.fire('heartbeat'), ['rearmed']);
  ctx.plus(2 * MIN);
  assert.deepEqual(await ctx.fire('heartbeat'), ['missing_recorded']);
  let tl = (await ctx.api('GET', `/v1/sessions/${s.sessionId}`, { token: s.contactToken })).body;
  const miss = tl.events.filter(e => e.type === 'heartbeat_missing');
  assert.equal(miss.length, 1);
  assert.equal(miss[0].reason, 'no_heartbeat_received');
  assert.ok(tl.telemetry.heartbeat.missing);
  await ctx.api('POST', `/v1/sessions/${s.sessionId}/heartbeat`, { token: s.riderToken, body: {} });
  tl = (await ctx.api('GET', `/v1/sessions/${s.sessionId}`, { token: s.contactToken })).body;
  assert.ok(tl.events.some(e => e.type === 'heartbeat_resumed'));
  assert.equal(tl.events.filter(e => e.type === 'received').length, 0, 'no heartbeat became a receipt');
});

test('feature frames need motion consent, are validated, rate-limited, re-classified, and never hold raw samples', async () => {
  const ctx = await setup();
  const s = await shift(ctx);
  const frame = { schema: 'kanpan.frame.v2', t: T0, fs_hz: 50, window_s: 4, imu: { band_gait: 0.01, band_tremor: 0.2, band_vehicle: 0, band_total: 0.21, ratio_tremor_total: 0.95, ratio_tremor_gait: 20, peak_hz: 7, peak_q: 12, prominence_db: 25, entropy: 0.2, rms: 0.3 }, timing: { rate_hz: 60 }, quality: { ok: true, reasons: [] }, motion: 'NO_PATTERN', samples: [1, 2, 3], x: [1] };
  assert.equal((await ctx.api('POST', `/v1/sessions/${s.sessionId}/frames`, { token: s.riderToken, body: { frames: [frame] } })).body.error, 'not_consented');
  const m = await shift(ctx, { shareMotion: true });
  const r = await ctx.api('POST', `/v1/sessions/${m.sessionId}/frames`, { token: m.riderToken, body: { frames: [frame, { schema: 'v0' }] } });
  assert.equal(r.status, 202);
  assert.deepEqual([r.body.accepted, r.body.rejected], [1, 1]);
  assert.equal((await ctx.api('POST', `/v1/sessions/${m.sessionId}/frames`, { token: m.riderToken, body: { frames: [frame] } })).status, 429);
  const live = ctx.store._items('L#' + m.sessionId).find(i => i.sk === 'LIVE');
  assert.ok(!('samples' in live.last) && !('x' in live.last));
  assert.equal(live.counts.unknown, 1, 'server re-classified (no calibrated floor → abstains)');
  ctx.plus(10000);
  await ctx.api('POST', `/v1/sessions/${m.sessionId}/frames`, { token: m.riderToken, body: { frames: [{ ...frame, t: T0 + 10000, motion: 'POSSIBLE_TREMOR' }] } });
  const tl = (await ctx.api('GET', `/v1/sessions/${m.sessionId}`, { token: m.contactToken })).body;
  assert.ok(tl.events.some(e => e.type === 'motion_pattern' && e.detail === 'possible_repetitive_tremor_experimental'));
  assert.equal(tl.events.filter(e => e.type === 'received').length, 0, 'motion never checks in');
  assert.equal((await ctx.api('POST', `/v1/sessions/${m.sessionId}/frames`, { token: m.riderToken, body: { frames: new Array(16).fill(frame) } })).status, 400);
});

test('teams: join needs code + consent; supervisor sees only joined shifts with the supervisor token; analytics suppress small cells', async () => {
  const ctx = await setup();
  const t = (await ctx.api('POST', '/v1/teams', { body: { name: 'Morning crew', retentionDays: 14 } })).body;
  assert.ok(t.supervisorToken && t.joinCode);
  assert.equal((await ctx.api('POST', '/v1/sessions', { body: { intervalMin: 5, team: { id: t.teamId, code: t.joinCode } } })).body.error, 'team_consent_required');
  assert.equal((await ctx.api('POST', '/v1/sessions', { body: { intervalMin: 5, team: { id: t.teamId, code: 'wrong-code' }, shareWithTeam: true } })).body.error, 'bad_join_code');
  const a = await shift(ctx, { team: { id: t.teamId, code: t.joinCode }, shareWithTeam: true });
  await shift(ctx); // not shared
  assert.equal((await ctx.api('GET', `/v1/teams/${t.teamId}`)).status, 404, 'id alone grants nothing');
  assert.equal((await ctx.api('GET', `/v1/teams/${t.teamId}`, { token: t.joinCode + 'xxxxxxxxxx' })).status, 404);
  const sup = (await ctx.api('GET', `/v1/teams/${t.teamId}`, { token: t.supervisorToken })).body;
  assert.equal(sup.workers.length, 1);
  assert.equal(sup.workers[0].riderLabel, 'Arjun');
  const json = JSON.stringify(sup);
  assert.ok(!json.includes(a.riderToken) && !json.includes(a.contactToken) && !json.includes('Meera'), 'no tokens or contact names');
  assert.equal(sup.workers[0].motion, null, 'motion hidden without motion consent');
  ctx.plus(5 * MIN + 2000);
  await ctx.fire('deadline');
  assert.equal((await ctx.api('GET', '/v1/supervisor', { token: t.supervisorToken, query: 'team=' + t.teamId })).body.counts.overdue, 1);
  await ctx.api('POST', `/v1/sessions/${a.sessionId}/checkins`, { token: a.riderToken, body: { key: 'k-late-001', feel: 'cold' } });
  await ctx.api('POST', `/v1/sessions/${a.sessionId}/end`, { token: a.riderToken });
  const an = (await ctx.api('GET', `/v1/teams/${t.teamId}/analytics`, { token: t.supervisorToken, query: 'format=csv' })).body;
  assert.equal(an.shifts, 1);
  assert.equal(an.rows[0].suppressed, true, 'one rider is below the minimum cell size');
  assert.match(an.csv, /^week,zone,clothing,shifts/);
  const sum = ctx.store._items('T#' + t.teamId).find(i => i.sk.startsWith('SUM#'));
  assert.equal(sum.overdue, 1); assert.equal(sum.feel.cold, 1); assert.equal(sum.late, 1);
  assert.ok(sum.ttl <= Math.ceil(ctx.now() / 1000) + 14 * 86400, 'retention applied');
  const riderTl = (await ctx.api('GET', `/v1/sessions/${a.sessionId}`, { token: a.riderToken })).body;
  assert.equal(riderTl.summary.checkins, 1);
});

test('aggregate: per week/zone/clothing with ≥3 distinct riders; CSV escapes', () => {
  const base = { startedAt: T0, endedAt: T0 + 3600000, durationMin: 60, checkins: 10, late: 1, overdue: 1, monitoringDegraded: 0, heartbeatGaps: 2, notificationsAccepted: 1, notificationsFailed: 0, contactAcks: 1, motionPatterns: 0, feel: { ok: 5, cold: 4, very_cold: 1 }, zone: 'dl-old', clothing: 'light', startTempC: 6 };
  const rows = aggregate([{ ...base, riderKey: 'a' }, { ...base, riderKey: 'b' }, { ...base, riderKey: 'c', startTempC: 4 }]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].riders, 3);
  assert.equal(rows[0].feel_cold, 12);
  assert.equal(rows[0].overdue_per_10h, 10);
  assert.equal(rows[0].median_start_temp_c, 6);
  assert.equal(isoWeek(Date.UTC(2026, 11, 20)), '2026-W51');
  assert.match(toCsv([{ week: 'w', zone: 'a,b' }]), /"a,b"/);
});

test('environment API: zones, labelled fixture weather with wind chill, exposure validation, verified waypoints', async () => {
  const ctx = await setup();
  const z = (await ctx.api('GET', '/v1/zones')).body;
  assert.equal(z.zones.length, 7);
  const w = (await ctx.api('GET', '/v1/weather', { query: 'zone=dl-old' })).body;
  assert.equal(w.reading.kind, 'fixture');
  assert.equal(w.attribution, null, 'no Open-Meteo attribution for fixture data');
  assert.ok(Number.isFinite(w.windChillC));
  assert.equal((await ctx.api('GET', '/v1/weather', { query: 'zone=mumbai' })).status, 400);
  const e = (await ctx.api('GET', '/v1/exposure', { query: 'zone=dl-old&clothing=light&activity=resting&elapsedMin=30' })).body;
  assert.equal(e.experimental, true);
  assert.match(e.disclaimer, /Not a safe time/);
  assert.equal((await ctx.api('GET', '/v1/exposure', { query: 'zone=dl-old&clo=9' })).status, 400);
  const wp = (await ctx.api('GET', '/v1/waypoints', { query: 'zone=dl-old' })).body;
  assert.ok(wp.items.length >= 7);
  assert.ok(wp.items.every(x => x.sourceUrl.startsWith('https://www.delhishelterboard.in/') && x.coordinates === null && x.openingHours === null && !x.fictional));
  assert.equal((await ctx.api('POST', '/v1/sessions', { body: { intervalMin: 5, zone: 'nowhere' } })).body.error, 'bad_zone');
  assert.equal(await ctx.p.service.timerFired({ kind: 'weather' }), 'polled');
});

test('advisory: deterministic text by default; model output accepted only if it keeps facts and avoids forbidden claims', async () => {
  for (const kind of Advisory.KINDS) for (const lang of ['en', 'hi']) {
    const m = Advisory.message(kind, { rider: 'Arjun', contact: 'Meera', dueAt: T0, at: T0, zone: 'Old Delhi', temperatureC: 6, windChillC: 4.2 }, lang);
    assert.ok(!Advisory.FORBIDDEN.some(re => re.test(m.title + m.body)), `${kind}/${lang} is clean`);
  }
  const tpl = { ...Advisory.message('overdue', { rider: 'Arjun', dueAt: T0 }, 'en'), names: ['Arjun'] };
  assert.equal(checkRephrase(tpl, { title: 'Arjun missed 06:00', body: 'No check-in from Arjun by 06:00. Call Arjun.' }), null);
  assert.equal(checkRephrase(tpl, { title: 'Arjun is safe', body: 'Arjun 06:00' }), 'forbidden_claim');
  assert.equal(checkRephrase(tpl, { title: 'Arjun missed 06:10', body: 'x' }), 'facts_changed');
  assert.equal(checkRephrase(tpl, { title: 'Missed 06:00', body: 'Call them.' }), 'name_missing');
  // Mocked Bedrock Converse: never a real endpoint.
  class ConverseCommand { constructor(i) { this.input = i; } }
  const reply = text => ({ async send(cmd) { assert.match(cmd.input.system[0].text, /Never say anyone is safe/); return { output: { message: { content: [{ text }] } } }; } });
  for (const [text, expect] of [
    ['{"title":"Arjun: no check-in by 06:05","body":"Kanpan got no check-in from Arjun due at 06:05. Try calling Arjun."}', 'model_rephrased'],
    ['{"title":"Arjun is fine","body":"06:00"}', 'deterministic'],
    ['not json', 'deterministic']
  ]) {
    const ctx = await setup({ rephrase: createBedrockRephraser({ client: reply(text), ConverseCommand, modelId: 'test-model' }) });
    const s = await shift(ctx);
    const a = (await ctx.api('GET', `/v1/sessions/${s.sessionId}/advisory`, { token: s.riderToken, query: 'kind=overdue' })).body;
    assert.equal(a.source, expect, text);
  }
  const slow = createBedrockRephraser({ client: { send: (c, o) => new Promise((_, rej) => o.abortSignal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })))) }, ConverseCommand, modelId: 'm', timeoutMs: 20 });
  await assert.rejects(slow(tpl), /abort/);
});

test('API contract: every OpenAPI path is routed; unknown routes 404; bodies are bounded', async () => {
  const ctx = await setup();
  const spec = readFileSync(new URL('../docs/openapi.yaml', import.meta.url), 'utf8');
  const paths = [...spec.matchAll(/^  (\/[^:]+):$/gm)].map(m => m[1]);
  assert.ok(paths.length >= 20, 'spec lists the API: ' + paths.length);
  const s = await shift(ctx);
  for (const p of paths) {
    const path = p.replace('{id}', s.sessionId).replace('{teamId}', 'x'.repeat(16));
    const methods = [...spec.split('\n  ' + p + ':')[1].split(/\n  \//)[0].matchAll(/^    (get|post):/gm)].map(m => m[1].toUpperCase());
    for (const m of methods) {
      const r = await ctx.api(m, path, { token: s.riderToken, body: {}, query: 'zone=dl-old&team=' + 'x'.repeat(16) });
      assert.notEqual(r.body.message, 'No such route.', `${m} ${p} is routed`);
    }
  }
  assert.equal((await ctx.api('GET', '/v1/nope')).status, 404);
  const big = await handleHttp({ requestContext: { http: { method: 'POST' } }, rawPath: '/v1/sessions', headers: {}, body: 'x'.repeat(3000) }, ctx.p);
  assert.equal(big.statusCode, 413);
});

test('production Scheduler adapter: early-fire re-arm uses a new name; an existing name is treated as already armed', async () => {
  assert.notEqual(scheduleName('A'.repeat(16), 3, 'deadline', 'rabc'), scheduleName('A'.repeat(16), 3, 'deadline'));
  assert.ok(scheduleName('A'.repeat(16), 1234599, 'escalate', 'r' + (2 ** 40).toString(36)).length <= 64);
  class Cmd { constructor(i) { this.input = i; } }
  const names = new Set();
  const client = { async send(c) { if (names.has(c.input.Name)) throw Object.assign(new Error('exists'), { name: 'ConflictException' }); names.add(c.input.Name); } };
  const sch = createAwsScheduler({ client, commands: { CreateScheduleCommand: Cmd, DeleteScheduleCommand: Cmd }, group: 'g', targetArn: 'arn:t', roleArn: 'arn:r' });
  assert.deepEqual(await sch.schedule({ kind: 'escalate', sessionId: 'A'.repeat(16), ver: 101, at: T0 }), { existing: false });
  assert.deepEqual(await sch.schedule({ kind: 'escalate', sessionId: 'A'.repeat(16), ver: 101, at: T0 }), { existing: true });
});

test('shared modules in the backend are byte-identical to web/lib (run scripts/sync-shared.mjs)', () => {
  for (const f of ['advisory', 'assessment', 'environment', 'evidence', 'weather', 'waypoints']) {
    const web = readFileSync(new URL(`../web/lib/${f}.js`, import.meta.url), 'utf8');
    const be = readFileSync(new URL(`../backend/src/shared/${f}.cjs`, import.meta.url), 'utf8');
    assert.equal(be.replace(/^\/\/ GENERATED[^\n]*\n/, ''), web, f + ' is in sync');
  }
});

test('local dev outbox is served only to loopback callers', async () => {
  const { isLoopback } = await import('../backend/local/server.mjs');
  assert.equal(isLoopback('127.0.0.1'), true);
  assert.equal(isLoopback('::1'), true);
  assert.equal(isLoopback('::ffff:127.0.0.1'), true);
  assert.equal(isLoopback('192.168.1.20'), false);
  assert.equal(isLoopback('::ffff:192.168.1.20'), false);
  assert.equal(isLoopback(undefined), false);
});

test('push endpoints: no IP literals or private names; production only allows browser push services', async () => {
  const { PUSH_SERVICE_HOSTS } = await import('../backend/src/webpush.mjs');
  const { configFromEnv } = await import('../backend/src/aws.mjs');
  const keys = { p256dh: generateVapidKeys().publicKey, auth: Buffer.alloc(16, 1).toString('base64url') };
  const v = (endpoint, o) => validateSubscription({ endpoint, keys }, o);
  for (const bad of ['https://127.0.0.1/x', 'https://169.254.169.254/latest', 'https://[::1]/x', 'https://localhost/x',
    'https://intranet/x', 'https://db.internal/x', 'https://printer.local/x', 'https://u:p@fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x']) {
    assert.equal(v(bad), 'bad_endpoint', bad);
  }
  const prod = { allowedHosts: PUSH_SERVICE_HOSTS };
  assert.equal(v('https://fcm.googleapis.com/fcm/send/abc', prod), null);
  assert.equal(v('https://web.push.apple.com/QAbc', prod), null);
  assert.equal(v('https://updates.push.services.mozilla.com/wpush/v2/x', prod), null);
  assert.equal(v('https://evil.example.com/collect', prod), 'unknown_push_service');
  assert.equal(v('https://fcm.googleapis.com.evil.example/x', prod), 'unknown_push_service');
  // The production adapter turns the allow-list on.
  const cfg = configFromEnv({ TABLE_NAME: 't', SCHEDULE_GROUP: 'g', WORKER_FUNCTION_ARN: 'arn:w', SCHEDULER_ROLE_ARN: 'arn:r' });
  assert.deepEqual(cfg.escalation.pushHosts, PUSH_SERVICE_HOSTS);
});
