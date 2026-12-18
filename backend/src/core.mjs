// Kanpan deadline service: the rules, independent of AWS.
//
// One session = one rider sharing receipt times with one contact.
// The server's clock is the only clock that decides anything. The phone's
// tap time is stored as "the phone reported", never trusted for deadlines.
//
// Concurrency: every write that changes the deadline or records an overdue
// event is conditional on the META item's (deadlineVer, overdueVer) pair the
// writer read. Three independent writers can race:
//   1. a check-in (possibly late),
//   2. the scheduled deadline worker,
//   3. read-repair when anyone loads the timeline.
// Whichever commits first wins; the others see a changed version, re-read and
// either do nothing or append only what is still missing. The overdue event key
// is deterministic per deadline version, so it can exist at most once.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const LIMITS = Object.freeze({
  minIntervalMin: 1,
  maxIntervalMin: 120,
  sessionHours: 16,
  maxEvents: 400,
  labelMax: 24,
  clockSkewMs: 2 * 60 * 1000,
  attempts: 4
});

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export class ConflictError extends Error {}
export class DuplicateKeyError extends Error {}

const KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;
const ID_RE = /^[A-Za-z0-9_-]{16,32}$/;

export const hashToken = t => createHash('sha256').update(String(t)).digest('hex');
const b64 = buf => buf.toString('base64url');

function sameHash(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export function cleanLabel(v, fallback) {
  if (v == null || v === '') return fallback;
  if (typeof v !== 'string') throw new HttpError(400, 'bad_label', 'Names must be text.');
  const s = v.replace(/[\u0000-\u001f\u007f-\u009f<>]/g, '').replace(/\s+/g, ' ').trim();
  if (!s) return fallback;
  if ([...s].length > LIMITS.labelMax) throw new HttpError(400, 'bad_label', `Names can be at most ${LIMITS.labelMax} characters.`);
  return s;
}

// Event sort keys order by time, then by kind, so an overdue event recorded
// late still sorts at its deadline.
const pad = n => String(Math.max(0, Math.floor(n))).padStart(14, '0');
const RANK = { S: 1, O: 2, R: 3, X: 4 }; // same millisecond: start, overdue, receipt, end
export const eventSk = (at, kind, id) => `E#${pad(at)}#${RANK[kind]}${kind}#${id}`;

function overdueEvent(meta) {
  return { sk: eventSk(meta.deadline, 'O', 'v' + meta.deadlineVer), type: 'overdue', at: meta.deadline, dueAt: meta.deadline, ver: meta.deadlineVer };
}

export function createService({ store, scheduler, clock = () => Date.now(), random = n => randomBytes(n), log = () => {} }) {
  if (!store) throw new Error('store required');
  const sched = scheduler || { schedule: async () => {}, cancel: async () => {} };

  async function loadAuthorized(sessionId, token) {
    if (typeof sessionId !== 'string' || !ID_RE.test(sessionId)) throw new HttpError(404, 'not_found', 'No such session.');
    const meta = await store.getMeta(sessionId);
    // Unknown session and wrong token look the same, so ids can't be probed.
    if (!meta || typeof token !== 'string' || token.length < 16) throw new HttpError(404, 'not_found', 'No such session.');
    const h = hashToken(token);
    const role = sameHash(h, meta.riderHash) ? 'rider' : sameHash(h, meta.contactHash) ? 'contact' : null;
    if (!role) throw new HttpError(404, 'not_found', 'No such session.');
    if (clock() > meta.expiresAt) throw new HttpError(410, 'expired', 'Access to this shift has expired.');
    return { meta, role };
  }

  async function scheduleDeadline(meta) {
    try {
      await sched.schedule({ sessionId: meta.sid, ver: meta.deadlineVer, at: meta.deadline });
      return true;
    } catch (err) {
      // The receipt is already stored. Read-repair still records the overdue
      // event when anyone opens the timeline, so this is degraded, not lost.
      log('error', 'schedule_failed', { sid: meta.sid, ver: meta.deadlineVer, err: String(err && err.name || err) });
      return false;
    }
  }

  async function startSession(input = {}) {
    const intervalMin = Number(input.intervalMin);
    if (!Number.isInteger(intervalMin) || intervalMin < LIMITS.minIntervalMin || intervalMin > LIMITS.maxIntervalMin) {
      throw new HttpError(400, 'bad_interval', `Interval must be a whole number of minutes from ${LIMITS.minIntervalMin} to ${LIMITS.maxIntervalMin}.`);
    }
    const riderLabel = cleanLabel(input.riderLabel, 'Rider');
    const contactLabel = cleanLabel(input.contactLabel, 'Contact');
    const now = clock();
    const sid = b64(random(12));
    const riderToken = b64(random(24));
    const contactToken = b64(random(24));
    const intervalMs = intervalMin * 60000;
    const expiresAt = now + LIMITS.sessionHours * 3600000;
    const meta = {
      sid, riderHash: hashToken(riderToken), contactHash: hashToken(contactToken),
      riderLabel, contactLabel, intervalMs, createdAt: now, expiresAt,
      deadline: now + intervalMs, deadlineVer: 1, overdueVer: 0,
      lastReceivedAt: null, endedAt: null, eventCount: 1,
      ttl: Math.ceil(expiresAt / 1000) + 24 * 3600
    };
    const started = { sk: eventSk(now, 'S', 'start'), type: 'started', at: now, dueAt: meta.deadline };
    await store.createSession(meta, [started]);
    const scheduled = await scheduleDeadline(meta);
    log('info', 'session_started', { sid, intervalMin, scheduled });
    return { sessionId: sid, riderToken, contactToken, intervalMin, scheduled, deadline: meta.deadline, expiresAt, serverNow: now, riderLabel, contactLabel };
  }

  function sanitizeTappedAt(v, now, meta) {
    if (v == null) return { tappedAt: null, clock: 'missing' };
    const t = Number(v);
    if (!Number.isFinite(t)) throw new HttpError(400, 'bad_tapped_at', 'tappedAt must be a number of milliseconds.');
    if (t > now + LIMITS.clockSkewMs) return { tappedAt: null, clock: 'ahead' };
    if (t < meta.createdAt - LIMITS.clockSkewMs) return { tappedAt: null, clock: 'behind' };
    return { tappedAt: Math.min(t, now), clock: 'ok' };
  }

  async function checkIn(sessionId, token, body = {}) {
    const key = body && body.key;
    if (typeof key !== 'string' || !KEY_RE.test(key)) throw new HttpError(400, 'bad_key', 'Each check-in needs a key of 8 to 64 letters, digits, - or _.');
    for (let attempt = 1; attempt <= LIMITS.attempts; attempt++) {
      const { meta, role } = await loadAuthorized(sessionId, token);
      if (role !== 'rider') throw new HttpError(403, 'rider_only', 'Only the rider can check in.');
      const existing = await store.getKey(sessionId, key);
      if (existing) {
        log('info', 'checkin_duplicate', { sid: sessionId });
        return { status: 'duplicate', receipt: existing, deadline: meta.deadline, serverNow: clock() };
      }
      if (meta.endedAt) throw new HttpError(409, 'ended', 'This shift has ended.');
      if (meta.eventCount >= LIMITS.maxEvents) throw new HttpError(429, 'too_many', 'This shift has reached its check-in limit.');
      const now = clock();
      const missed = now > meta.deadline && meta.overdueVer !== meta.deadlineVer;
      const late = now > meta.deadline;
      const { tappedAt, clock: phoneClock } = sanitizeTappedAt(body.tappedAt, now, meta);
      const events = [];
      if (missed) events.push(overdueEvent(meta));
      const receipt = { key, receivedAt: now, tappedAt, phoneClock, late, dueAt: meta.deadline };
      events.push({ sk: eventSk(now, 'R', key), type: 'received', at: now, key, tappedAt, phoneClock, late, dueAt: meta.deadline });
      const next = {
        deadline: now + meta.intervalMs,
        deadlineVer: meta.deadlineVer + 1,
        overdueVer: missed ? meta.deadlineVer : meta.overdueVer,
        lastReceivedAt: now,
        eventCount: meta.eventCount + events.length
      };
      try {
        await store.commit(sessionId, { deadlineVer: meta.deadlineVer, overdueVer: meta.overdueVer }, next, { key, item: receipt }, events, meta.ttl);
      } catch (err) {
        if (err instanceof ConflictError || err instanceof DuplicateKeyError) {
          log('info', 'checkin_retry', { sid: sessionId, attempt, why: err.constructor.name });
          continue;
        }
        throw err;
      }
      const updated = { ...meta, ...next };
      const scheduled = await scheduleDeadline(updated);
      sched.cancel({ sessionId, ver: meta.deadlineVer }).catch(() => {});
      log('info', late ? 'checkin_late' : 'checkin_recorded', { sid: sessionId, overdueAlsoRecorded: missed, phoneClock });
      return { status: 'recorded', receipt, scheduled, deadline: next.deadline, serverNow: now };
    }
    throw new HttpError(503, 'busy', 'Kanpan is busy. Try again; your check-in will not be counted twice.');
  }

  // Records "no check-in received by <deadline>" exactly once per deadline
  // version. Used by the scheduled worker and by read-repair.
  async function recordOverdue(sessionId, ver, source) {
    for (let attempt = 1; attempt <= LIMITS.attempts; attempt++) {
      const meta = await store.getMeta(sessionId);
      if (!meta) return 'gone';
      if (meta.endedAt) return 'ended';
      if (meta.deadline >= meta.expiresAt) return 'expired';
      if (ver != null && meta.deadlineVer !== ver) return 'stale';
      if (meta.overdueVer === meta.deadlineVer) return 'already';
      const now = clock();
      if (now <= meta.deadline) return 'early';
      try {
        await store.commit(sessionId, { deadlineVer: meta.deadlineVer, overdueVer: meta.overdueVer },
          { overdueVer: meta.deadlineVer, eventCount: meta.eventCount + 1 }, null, [overdueEvent(meta)], meta.ttl);
      } catch (err) {
        if (err instanceof ConflictError || err instanceof DuplicateKeyError) continue;
        throw err;
      }
      log('info', 'overdue_recorded', { sid: sessionId, ver: meta.deadlineVer, source, lagMs: now - meta.deadline });
      return 'recorded';
    }
    return 'contended';
  }

  async function deadlineFired({ sessionId, ver } = {}) {
    if (typeof sessionId !== 'string' || !Number.isInteger(ver)) return 'invalid';
    const result = await recordOverdue(sessionId, ver, 'scheduler');
    if (result === 'early') {
      const meta = await store.getMeta(sessionId);
      if (meta) await scheduleDeadline(meta);
    }
    return result;
  }

  async function timeline(sessionId, token) {
    let { meta, role } = await loadAuthorized(sessionId, token);
    const now = clock();
    let repaired = null;
    if (!meta.endedAt && now > meta.deadline && meta.overdueVer !== meta.deadlineVer) {
      repaired = await recordOverdue(sessionId, meta.deadlineVer, 'read');
      meta = await store.getMeta(sessionId);
    }
    const events = (await store.listEvents(sessionId)).map(e => ({
      type: e.type, at: e.at, dueAt: e.dueAt ?? null, late: !!e.late,
      tappedAt: e.tappedAt ?? null, phoneClock: e.phoneClock ?? null
    }));
    const state = meta.endedAt ? 'ended' : now > meta.deadline ? 'overdue' : 'ok';
    return {
      role, state, serverNow: now, repaired,
      session: {
        riderLabel: meta.riderLabel, contactLabel: meta.contactLabel,
        intervalMin: Math.round(meta.intervalMs / 60000), createdAt: meta.createdAt,
        expiresAt: meta.expiresAt, deadline: meta.deadline, lastReceivedAt: meta.lastReceivedAt, endedAt: meta.endedAt
      },
      events
    };
  }

  async function endSession(sessionId, token) {
    for (let attempt = 1; attempt <= LIMITS.attempts; attempt++) {
      const { meta, role } = await loadAuthorized(sessionId, token);
      if (role !== 'rider') throw new HttpError(403, 'rider_only', 'Only the rider can end the shift.');
      if (meta.endedAt) return { endedAt: meta.endedAt, serverNow: clock() };
      const now = clock();
      // End must close the same race as checkIn: preserve missed deadlines
      // and invalidate every writer still holding the pre-end version.
      const missed = now > meta.deadline && meta.overdueVer !== meta.deadlineVer;
      const events = missed ? [overdueEvent(meta)] : [];
      events.push({ sk: eventSk(now, 'X', 'end'), type: 'ended', at: now });
      const next = {
        endedAt: now, eventCount: meta.eventCount + events.length,
        deadlineVer: meta.deadlineVer + 1,
        overdueVer: missed ? meta.deadlineVer : meta.overdueVer
      };
      try {
        await store.commit(sessionId, { deadlineVer: meta.deadlineVer, overdueVer: meta.overdueVer },
          next, null, events, meta.ttl);
      } catch (err) {
        if (err instanceof ConflictError || err instanceof DuplicateKeyError) continue;
        throw err;
      }
      sched.cancel({ sessionId, ver: meta.deadlineVer }).catch(() => {});
      log('info', 'session_ended', { sid: sessionId });
      return { endedAt: now, serverNow: now };
    }
    throw new HttpError(503, 'busy', 'Kanpan is busy. Try again.');
  }

  return { startSession, checkIn, timeline, endSession, deadlineFired, recordOverdue };
}
