// Telemetry: feature frames and heartbeats from the rider's phone.
//
// * Frames are versioned summaries (kanpan.frame.v2, see web/dsp.js), never
//   raw accelerometer samples. The phone batches them (default: one frame
//   every 2 s, uploaded every 10 s). The server keeps the latest frame and
//   running counts in one LIVE item: one write per batch, not per frame.
// * The server re-classifies every uploaded frame with the same shared rules
//   as the phone (shared/evidence.cjs) and keeps its own counts; the phone's
//   reported motion state is stored as "phone-reported".
// * A heartbeat says "this page is open and running". It is NOT a check-in
//   and never moves a deadline. When heartbeats stop for longer than the
//   agreed gap (default 4 min), the server records `heartbeat_missing`:
//   missing data, cause unknown. Phones stop running web pages when the
//   screen locks, so this is expected and is shown, not alarmed on.
//
// Heartbeat timer: at most one pending schedule per session. When it fires
// it either records the gap or re-arms at lastAt + gap.

import { createRequire } from 'node:module';
import { HttpError } from './core-errors.mjs';
import { eventSk } from './core.mjs';

const require = createRequire(import.meta.url);
const Evidence = require('./shared/evidence.cjs');

export const TELEMETRY = Object.freeze({ heartbeatGapMs: 4 * 60000, heartbeatMinGapMs: 15000, maxFramesPerBatch: 15, minBatchIntervalMs: 4000, schema: 'kanpan.frame.v2' });
const MOTION_STATES = new Set(['UNAVAILABLE', 'INSUFFICIENT', 'NO_PATTERN', 'POSSIBLE_TREMOR']);
const SENSOR_STATES = new Set(['idle', 'requesting', 'starting', 'running', 'stalled', 'suspended', 'unsupported', 'insecure', 'denied', 'stopped']);
const num = (v, lo, hi) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : null);

// Validates and normalises one frame. Unknown fields are dropped.
export function cleanFrame(f, sid, now) {
  if (!f || typeof f !== 'object' || f.schema !== TELEMETRY.schema) return null;
  const t = num(f.t, now - 10 * 60000, now + 2 * 60000) ?? null;
  const imu = f.imu && typeof f.imu === 'object' ? {
    band_posture: num(f.imu.band_posture, 0, 1e6), band_gait: num(f.imu.band_gait, 0, 1e6), band_tremor: num(f.imu.band_tremor, 0, 1e6),
    band_vehicle: num(f.imu.band_vehicle, 0, 1e6), band_total: num(f.imu.band_total, 0, 1e6),
    ratio_tremor_total: num(f.imu.ratio_tremor_total, 0, 1), ratio_tremor_gait: num(f.imu.ratio_tremor_gait, 0, 1e9),
    peak_hz: num(f.imu.peak_hz, 0, 50), peak_q: num(f.imu.peak_q, 0, 1e4), prominence_db: num(f.imu.prominence_db, -200, 200),
    entropy: num(f.imu.entropy, 0, 1), rms: num(f.imu.rms, 0, 200)
  } : null;
  const q = f.quality && typeof f.quality === 'object' ? f.quality : {};
  const reasons = Array.isArray(q.reasons) ? q.reasons.filter(r => typeof r === 'string' && /^[a-z_:]{1,40}$/.test(r)).slice(0, 4) : [];
  const artifacts = Array.isArray(q.artifacts) ? q.artifacts.filter(r => typeof r === 'string' && /^[a-z_]{1,30}$/.test(r)).slice(0, 4) : [];
  const timing = f.timing && typeof f.timing === 'object' ? { rate_hz: num(f.timing.rate_hz, 0, 1000), dt_p95_ms: num(f.timing.dt_p95_ms, 0, 1e5), jitter_ms: num(f.timing.jitter_ms, 0, 1e5), gaps: num(f.timing.gaps, 0, 1e5) } : {};
  const motion = typeof f.motion === 'string' && MOTION_STATES.has(f.motion) ? f.motion : null;
  return { schema: TELEMETRY.schema, shift_id: sid, source: f.source === 'replay' || f.source === 'synthetic' ? f.source : 'phone', t, fs_hz: num(f.fs_hz, 1, 400), window_s: num(f.window_s, 1, 30), imu, timing, quality: { ok: q.ok === true && !!imu, reasons, artifacts }, motion };
}

export function createTelemetry({ service, store, log = () => {}, clock = () => Date.now(), cfg = {} }) {
  const C = { ...TELEMETRY, ...cfg };
  const pk = sid => 'L#' + sid;

  async function rider(sid, token) {
    const { meta, role } = await service.loadAuthorized(sid, token);
    if (role !== 'rider') throw new HttpError(403, 'rider_only', 'Only the rider’s phone sends telemetry.');
    if (meta.endedAt) throw new HttpError(409, 'ended', 'This shift has ended.');
    return meta;
  }

  async function frames(sid, token, body = {}) {
    const meta = await rider(sid, token);
    if (!meta.shareMotion) throw new HttpError(403, 'not_consented', 'Motion sharing was not switched on for this shift.');
    const list = Array.isArray(body.frames) ? body.frames : [];
    if (!list.length || list.length > C.maxFramesPerBatch) throw new HttpError(400, 'bad_frames', `Send 1 to ${C.maxFramesPerBatch} frames.`);
    const now = clock();
    const live = (await store.get(pk(sid), 'LIVE')) || { counts: {}, windows: 0, valid: 0, lastBatchAt: 0 };
    if (now - (live.lastBatchAt || 0) < C.minBatchIntervalMs) throw new HttpError(429, 'too_fast', 'Frames are sent at most every few seconds.');
    const clean = list.map(f => cleanFrame(f, sid, now)).filter(Boolean);
    if (!clean.length) throw new HttpError(400, 'bad_frames', 'No valid frames (schema kanpan.frame.v2).');
    const counts = { ...(live.counts || {}) };
    for (const f of clean) {
      const c = Evidence.classify(f, { floor: live.floor || null });
      counts[c.activity] = (counts[c.activity] || 0) + 1;
    }
    const last = clean[clean.length - 1];
    const phoneMotion = clean.map(f => f.motion).filter(Boolean).pop() || live.phoneMotion || null;
    const episodes = (live.episodes || 0) + (phoneMotion === 'POSSIBLE_TREMOR' && live.phoneMotion !== 'POSSIBLE_TREMOR' ? 1 : 0);
    const next = {
      last, counts, windows: (live.windows || 0) + clean.length, valid: (live.valid || 0) + clean.filter(f => f.quality.ok).length,
      phoneMotion, phoneMotionAt: now, episodes, lastBatchAt: now, rejected: list.length - clean.length, ttl: meta.ttl
    };
    await store.put(pk(sid), 'LIVE', next);
    if (episodes > (live.episodes || 0)) {
      await store.putEvent(sid, { sk: eventSk(now, 'H', 'motion-' + episodes), type: 'motion_pattern', at: now, source: 'phone', detail: 'possible_repetitive_tremor_experimental' }, meta.ttl);
    }
    return { accepted: clean.length, rejected: list.length - clean.length, serverNow: now };
  }

  async function armHeartbeat(meta, hb, at) {
    const ver = (hb.timerVer || 0) + 1;
    await store.put(pk(meta.sid), 'HB', { ...hb, timerVer: ver, timerAt: at, ttl: meta.ttl });
    await service.arm('heartbeat', meta, ver, at);
  }

  async function heartbeat(sid, token, body = {}) {
    const meta = await rider(sid, token);
    const now = clock();
    const hb = (await store.get(pk(sid), 'HB')) || {};
    const sensor = typeof body.sensor === 'string' && SENSOR_STATES.has(body.sensor) ? body.sensor : null;
    const visible = body.visible === true;
    const wasMissing = !!hb.missingSince;
    // The app sends one a minute. Anything much faster is not needed and
    // would only cost writes, so it is acknowledged but not stored.
    if (!wasMissing && hb.lastAt && now - hb.lastAt < C.heartbeatMinGapMs && hb.sensor === sensor && hb.visible === visible) {
      return { recorded: false, reason: 'too_soon', serverNow: now, deadline: meta.deadline, isCheckIn: false };
    }
    const next = { ...hb, lastAt: now, sensor, visible, wakeLock: body.wakeLock === true, battery: num(body.battery, 0, 1), missingSince: null, ttl: meta.ttl };
    if (wasMissing) await store.putEvent(sid, { sk: eventSk(now, 'H', 'hb-resumed-' + now), type: 'heartbeat_resumed', at: now, lastAt: hb.lastAt }, meta.ttl);
    // Arm a timer only if none is pending for this heartbeat period.
    if (!hb.timerAt || hb.timerAt < now) await armHeartbeat(meta, next, now + C.heartbeatGapMs);
    else await store.put(pk(sid), 'HB', next);
    // A heartbeat never touches the deadline.
    return { recorded: true, serverNow: now, deadline: meta.deadline, isCheckIn: false };
  }

  async function onTimer(kind, input) {
    if (kind !== 'heartbeat') return undefined;
    const meta = await store.getMeta(input.sessionId);
    if (!meta) return 'gone';
    if (meta.endedAt) return 'ended';
    const hb = await store.get(pk(meta.sid), 'HB');
    if (!hb || hb.timerVer !== input.ver) return 'stale';
    const now = clock();
    if (now - hb.lastAt >= C.heartbeatGapMs) {
      if (hb.missingSince) return 'already_missing';
      await store.put(pk(meta.sid), 'HB', { ...hb, missingSince: now, timerAt: null });
      await store.putEvent(meta.sid, { sk: eventSk(now, 'H', 'hb-missing-' + hb.lastAt), type: 'heartbeat_missing', at: now, lastAt: hb.lastAt, reason: 'no_heartbeat_received' }, meta.ttl);
      log('info', 'heartbeat_missing', { sid: meta.sid, gapMs: now - hb.lastAt });
      return 'missing_recorded';
    }
    await armHeartbeat(meta, hb, hb.lastAt + C.heartbeatGapMs);
    return 'rearmed';
  }

  async function snapshot(meta) {
    const [live, hb] = await Promise.all([store.get(pk(meta.sid), 'LIVE'), store.get(pk(meta.sid), 'HB')]);
    const now = clock();
    return {
      heartbeat: hb && hb.lastAt ? { lastAt: hb.lastAt, missing: !!hb.missingSince || now - hb.lastAt > C.heartbeatGapMs, missingSince: hb.missingSince || null, sensor: hb.sensor, visible: hb.visible, wakeLock: hb.wakeLock } : null,
      motion: live ? { phoneReported: live.phoneMotion, at: live.phoneMotionAt, windows: live.windows, valid: live.valid, counts: live.counts, episodes: live.episodes || 0, last: meta.shareMotion ? live.last : null, experimental: true } : null
    };
  }

  async function state(sid, token) {
    const { meta, role } = await service.loadAuthorized(sid, token);
    const snap = await snapshot(meta);
    if (role !== 'rider' && !meta.shareMotion) snap.motion = null;
    return { role, serverNow: clock(), deadline: meta.deadline, endedAt: meta.endedAt, zone: meta.zone || null, ...snap };
  }

  async function timelineExtra(meta, role) {
    const snap = await snapshot(meta);
    return { telemetry: { heartbeat: snap.heartbeat, motion: role === 'rider' || meta.shareMotion ? snap.motion : null } };
  }

  return { frames, heartbeat, state, snapshot, hooks: { onTimer, timelineExtra } };
}
