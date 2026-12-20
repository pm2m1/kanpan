// Kanpan deadline service: the rules, independent of AWS.
//
// One session = one rider sharing receipt times with one contact (and,
// optionally, a secondary contact and a team supervisor).
// The server's clock is the only clock that decides anything. The phone's
// tap time is stored as "the phone reported", never trusted for deadlines.
//
// Concurrency: every write that changes the deadline or records an overdue
// event is conditional on the META item's (deadlineVer, overdueVer) pair the
// writer read. Four independent writers can race:
//   1. a check-in (possibly late),
//   2. the scheduled deadline worker,
//   3. the sweeper, for deadlines whose schedule could not be created,
//   4. read-repair when anyone loads the timeline.
// Whichever commits first wins; the others see a changed version, re-read and
// either do nothing or append only what is still missing. The overdue event key
// is deterministic per deadline version, so it can exist at most once.
//
// Timers: every durable timer (deadline, escalation step, heartbeat check) is
// a one-time schedule created through `scheduler`. If creating it fails, the
// timer is written to the SWEEP partition and a "monitoring degraded" event is
// appended to the timeline, so the failure is durable and visible. The
// sweeper (a recurring schedule) fires those timers late instead of never.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpError, ConflictError, DuplicateKeyError } from './core-errors.mjs';

export { HttpError, ConflictError, DuplicateKeyError };

export const LIMITS = Object.freeze({
  minIntervalMin: 1,
  maxIntervalMin: 120,
  sessionHours: 16,
  maxEvents: 400,
  labelMax: 24,
  clockSkewMs: 2 * 60 * 1000,
  attempts: 4,
  earlyInlineWaitMs: 8000, // a deadline worker fired up to 8 s early waits instead of rescheduling
  sweepBatch: 25,
  sweepLeadMs: 30000, // the sweeper re-creates a schedule only if the timer is at least this far away
  outboxLeaseMs: 30000, // notification work not finished inline is picked up by the sweeper after this
  outboxMaxTries: 60 // ≈ one hour of sweeper retries before the work is reported as given up
});

const KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;
const ID_RE = /^[A-Za-z0-9_-]{16,32}$/;
const TIMER_KINDS = new Set(['deadline', 'escalate', 'heartbeat', 'weather']);
const FEELINGS = new Set(['ok', 'cold', 'very_cold']);

export const hashToken = t => createHash('sha256').update(String(t)).digest('hex');
const b64 = buf => buf.toString('base64url');
const sleepReal = ms => new Promise(r => setTimeout(r, ms));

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
export const pad = n => String(Math.max(0, Math.floor(n))).padStart(14, '0');
const RANK = { S: 1, O: 2, R: 3, X: 4, M: 5, N: 6, A: 7, H: 8 }; // same millisecond: start, overdue, receipt, end, monitoring, notification, ack, heartbeat
export const eventSk = (at, kind, id) => `E#${pad(at)}#${RANK[kind]}${kind}#${id}`;

function overdueEvent(meta) {
  return { sk: eventSk(meta.deadline, 'O', 'v' + meta.deadlineVer), type: 'overdue', at: meta.deadline, dueAt: meta.deadline, ver: meta.deadlineVer };
}

// Public projection of a stored event. Only whitelisted fields leave the server.
const EVENT_FIELDS = ['type', 'at', 'dueAt', 'late', 'tappedAt', 'phoneClock', 'ver', 'timer', 'source', 'channel', 'role', 'outcome', 'step', 'detail', 'feel', 'lastAt', 'reason'];
export function publicEvent(e) {
  const out = {};
  for (const k of EVENT_FIELDS) if (e[k] !== undefined) out[k] = e[k];
  out.dueAt = e.dueAt ?? null;
  out.late = !!e.late;
  out.tappedAt = e.tappedAt ?? null;
  out.phoneClock = e.phoneClock ?? null;
  return out;
}

// Monitoring status of the current deadline, derived from durable events.
export function monitoringOf(meta, events) {
  if (meta.endedAt) return { deadline: 'ended' };
  let state = 'scheduled', since = null;
  for (const e of events) {
    if (e.timer !== 'deadline' || e.ver !== meta.deadlineVer) continue;
    if (e.type === 'monitoring_degraded') { state = 'degraded'; since = e.at; }
    if (e.type === 'monitoring_restored') { state = 'scheduled'; since = null; }
  }
  return { deadline: state, since };
}

export function createService({ store, scheduler, clock = () => Date.now(), random = n => randomBytes(n), log = () => {}, sleep = sleepReal, hooks = {} }) {
  if (!store) throw new Error('store required');
  const sched = scheduler || { schedule: async () => {}, cancel: async () => {} };
  const hook = async (name, ...args) => {
    const fn = hooks[name];
    if (!fn) return undefined;
    try { return await fn(...args); }
    catch (err) { log('error', 'hook_failed', { hook: name, err: String(err && err.name || err) }); return undefined; }
  };

  // ---------- notification outbox ----------
  // Whenever a commit creates follow-up notification work (an overdue to
  // alert, a late receipt or the end of a shift to reconcile), the same
  // transaction writes a SWEEP entry of kind `notify` (due after a lease) and
  // any items the notification module needs (its escalation record). The
  // work is then done inline; only when it completes is the entry deleted.
  // If the process dies, the database blips or a provider fails, the entry
  // is still there and the sweeper runs the same idempotent reconcile.
  const notifySk = (at, sid, ver, tag) => `${pad(at)}#notify#${sid}#${ver}#${tag}`;
  function outbox(meta, ver, work, now, tag) {
    if (!hooks.onNotify) return { puts: [], sk: null };
    const at = now + LIMITS.outboxLeaseMs;
    const sk = notifySk(at, meta.sid, ver, tag);
    const puts = [{ pk: 'SWEEP', sk, item: { kind: 'notify', sid: meta.sid, ver, at, work, createdAt: now, tries: 0, ttl: meta.ttl } }];
    if (hooks.outboxItems) puts.push(...(hooks.outboxItems(meta, ver, work, now) || []));
    return { puts, sk };
  }
  // Runs the notification reconcile now. Returns 'done', 'pending' (work
  // remains, e.g. a send in flight elsewhere) or 'deferred' (it failed; the
  // outbox entry stays for the sweeper). Never throws.
  async function runNotify(sid, ver, work, sk) {
    if (!hooks.onNotify) return 'none';
    let r;
    try { r = await hooks.onNotify(sid, ver, work); }
    catch (err) {
      log('error', 'notify_deferred', { sid, ver, reason: work.reason, source: work.source, err: String(err && err.name || err) });
      return 'deferred';
    }
    if (r && r.done === false) { log('info', 'notify_pending', { sid, ver, reason: work.reason, why: r.why }); return 'pending'; }
    if (sk) await store.del('SWEEP', sk).catch(err => log('warn', 'outbox_delete_failed', { sid, ver, err: String(err && err.name || err) }));
    return 'done';
  }

  async function loadAuthorized(sessionId, token) {
    if (typeof sessionId !== 'string' || !ID_RE.test(sessionId)) throw new HttpError(404, 'not_found', 'No such session.');
    const meta = await store.getMeta(sessionId);
    // Unknown session and wrong token look the same, so ids can't be probed.
    if (!meta || typeof token !== 'string' || token.length < 16) throw new HttpError(404, 'not_found', 'No such session.');
    const h = hashToken(token);
    let role = sameHash(h, meta.riderHash) ? 'rider' : sameHash(h, meta.contactHash) ? 'contact' : meta.contact2Hash && sameHash(h, meta.contact2Hash) ? 'contact2' : null;
    if (role && role !== 'rider' && meta.revoked && meta.revoked[role]) role = null; // the rider revoked this link
    if (!role) throw new HttpError(404, 'not_found', 'No such session.');
    if (clock() > meta.expiresAt) throw new HttpError(410, 'expired', 'Access to this shift has expired.');
    return { meta, role };
  }

  // ---------- durable timers ----------
  const sweepSk = (at, kind, sid, ver) => `${pad(at)}#${kind}#${sid}#${ver}`;

  // Creates a one-time schedule. On failure the timer goes to the sweep
  // partition and a durable "monitoring degraded" event is appended.
  async function arm(kind, meta, ver, at, { fromSweep = false, suffix } = {}) {
    const sid = meta.sid;
    try {
      await sched.schedule({ kind, sessionId: sid, ver, at, ...(suffix ? { suffix } : {}) });
      return true;
    } catch (err) {
      log('error', 'schedule_failed', { sid, kind, ver, err: String(err && err.name || err) });
      if (fromSweep) return false; // the sweep entry already exists
      try {
        await store.put('SWEEP', sweepSk(at, kind, sid, ver), { kind, sid, ver, at, failedAt: clock(), ttl: meta.ttl });
      } catch (e2) {
        log('error', 'sweep_write_failed', { sid, kind, ver, err: String(e2 && e2.name || e2) });
      }
      try {
        await store.putEvent(sid, { sk: eventSk(clock(), 'M', `deg-${kind}-${ver}`), type: 'monitoring_degraded', at: clock(), timer: kind, ver }, meta.ttl);
      } catch (e3) {
        log('error', 'degraded_event_failed', { sid, kind, ver, err: String(e3 && e3.name || e3) });
      }
      return false;
    }
  }

  async function scheduleDeadline(meta) {
    return arm('deadline', meta, meta.deadlineVer, meta.deadline);
  }

  async function startSession(input = {}) {
    const intervalMin = Number(input.intervalMin);
    if (!Number.isInteger(intervalMin) || intervalMin < LIMITS.minIntervalMin || intervalMin > LIMITS.maxIntervalMin) {
      throw new HttpError(400, 'bad_interval', `Interval must be a whole number of minutes from ${LIMITS.minIntervalMin} to ${LIMITS.maxIntervalMin}.`);
    }
    const riderLabel = cleanLabel(input.riderLabel, 'Rider');
    const contactLabel = cleanLabel(input.contactLabel, 'Contact');
    const contact2Label = input.contact2Label ? cleanLabel(input.contact2Label, null) : null;
    // Validation errors must reach the caller, so this hook is not wrapped.
    const extra = (hooks.validateStart ? await hooks.validateStart(input) : null) || {};
    const now = clock();
    const sid = b64(random(12));
    const riderToken = b64(random(24));
    const contactToken = b64(random(24));
    const contact2Token = contact2Label ? b64(random(24)) : null;
    const intervalMs = intervalMin * 60000;
    const expiresAt = now + LIMITS.sessionHours * 3600000;
    const meta = {
      sid, riderHash: hashToken(riderToken), contactHash: hashToken(contactToken),
      ...(contact2Token ? { contact2Hash: hashToken(contact2Token), contact2Label } : {}),
      riderLabel, contactLabel, intervalMs, createdAt: now, expiresAt,
      deadline: now + intervalMs, deadlineVer: 1, overdueVer: 0,
      lastReceivedAt: null, endedAt: null, eventCount: 1,
      ttl: Math.ceil(expiresAt / 1000) + 24 * 3600,
      ...extra.meta
    };
    const started = { sk: eventSk(now, 'S', 'start'), type: 'started', at: now, dueAt: meta.deadline };
    await store.createSession(meta, [started]);
    const scheduled = await scheduleDeadline(meta);
    await hook('onStart', meta, { riderToken, input });
    log('info', 'session_started', { sid, intervalMin, scheduled });
    return {
      sessionId: sid, riderToken, contactToken, ...(contact2Token ? { contact2Token, contact2Label } : {}),
      intervalMin, scheduled, monitoring: { deadline: scheduled ? 'scheduled' : 'degraded' },
      deadline: meta.deadline, expiresAt, serverNow: now, riderLabel, contactLabel, ...(extra.reply || {})
    };
  }

  function sanitizeTappedAt(v, now, meta) {
    if (v == null) return { tappedAt: null, clock: 'missing' };
    const t = Number(v);
    if (!Number.isFinite(t)) throw new HttpError(400, 'bad_tapped_at', 'tappedAt must be a number of milliseconds.');
    if (t > now + LIMITS.clockSkewMs) return { tappedAt: null, clock: 'ahead' };
    if (t < meta.createdAt - LIMITS.clockSkewMs) return { tappedAt: null, clock: 'behind' };
    return { tappedAt: Math.min(t, now), clock: 'ok' };
  }

  async function currentMonitoring(meta) {
    return monitoringOf(meta, await store.listEvents(meta.sid));
  }

  async function checkIn(sessionId, token, body = {}) {
    const key = body && body.key;
    if (typeof key !== 'string' || !KEY_RE.test(key)) throw new HttpError(400, 'bad_key', 'Each check-in needs a key of 8 to 64 letters, digits, - or _.');
    if (body.feel != null && !FEELINGS.has(body.feel)) throw new HttpError(400, 'bad_feel', 'feel must be ok, cold or very_cold.');
    for (let attempt = 1; attempt <= LIMITS.attempts; attempt++) {
      const { meta, role } = await loadAuthorized(sessionId, token);
      if (role !== 'rider') throw new HttpError(403, 'rider_only', 'Only the rider can check in.');
      const existing = await store.getKey(sessionId, key);
      if (existing) {
        // A retry of a receipt we already have. Report the *current* tracking
        // state, never a reset or unknown one: the phone must not start
        // warning that tracking failed just because its reply was lost.
        log('info', 'checkin_duplicate', { sid: sessionId });
        const monitoring = await currentMonitoring(meta);
        return { status: 'duplicate', receipt: existing, deadline: meta.deadline, scheduled: monitoring.deadline === 'scheduled', monitoring, serverNow: clock() };
      }
      if (meta.endedAt) throw new HttpError(409, 'ended', 'This shift has ended.');
      if (meta.eventCount >= LIMITS.maxEvents) throw new HttpError(429, 'too_many', 'This shift has reached its check-in limit.');
      const now = clock();
      const missed = now > meta.deadline && meta.overdueVer !== meta.deadlineVer;
      const late = now > meta.deadline;
      const { tappedAt, clock: phoneClock } = sanitizeTappedAt(body.tappedAt, now, meta);
      const events = [];
      if (missed) events.push(overdueEvent(meta));
      const feel = body.feel || null;
      const receipt = { key, receivedAt: now, tappedAt, phoneClock, late, dueAt: meta.deadline, ...(feel ? { feel } : {}) };
      events.push({ sk: eventSk(now, 'R', key), type: 'received', at: now, key, tappedAt, phoneClock, late, dueAt: meta.deadline, ...(feel ? { feel } : {}) });
      const next = {
        deadline: now + meta.intervalMs,
        deadlineVer: meta.deadlineVer + 1,
        overdueVer: missed ? meta.deadlineVer : meta.overdueVer,
        lastReceivedAt: now,
        eventCount: meta.eventCount + events.length
      };
      // A late receipt for a deadline whose overdue was already recorded
      // closes that alert: the reconcile work is committed with the receipt.
      // If this receipt itself records the overdue, the rider is evidently
      // active and the escalation record is created already closed.
      const resolves = !missed && late && meta.overdueVer === meta.deadlineVer;
      const work = missed ? { reason: 'overdue', source: 'checkin', at: now } : resolves ? { reason: 'receipt', at: now } : null;
      const ob = work ? outbox(meta, meta.deadlineVer, work, now, 'r' + key.slice(0, 16)) : { puts: [], sk: null };
      try {
        await store.commit(sessionId, { deadlineVer: meta.deadlineVer, overdueVer: meta.overdueVer }, next, { key, item: receipt }, events, meta.ttl, [], ob.puts);
      } catch (err) {
        if (err instanceof ConflictError || err instanceof DuplicateKeyError) {
          log('info', 'checkin_retry', { sid: sessionId, attempt, why: err.constructor.name });
          continue;
        }
        throw err;
      }
      const updated = { ...meta, ...next };
      const scheduled = await scheduleDeadline(updated);
      sched.cancel({ kind: 'deadline', sessionId, ver: meta.deadlineVer }).catch(() => {});
      log('info', late ? 'checkin_late' : 'checkin_recorded', { sid: sessionId, overdueAlsoRecorded: missed, phoneClock });
      if (missed) await hook('onOverdue', meta, meta.deadlineVer, 'checkin');
      await hook('onReceipt', updated, receipt, { previousVer: meta.deadlineVer });
      if (work) await runNotify(sessionId, meta.deadlineVer, work, ob.sk);
      return { status: 'recorded', receipt, scheduled, monitoring: { deadline: scheduled ? 'scheduled' : 'degraded' }, deadline: next.deadline, serverNow: now };
    }
    throw new HttpError(503, 'busy', 'Kanpan is busy. Try again; your check-in will not be counted twice.');
  }

  // Records "no check-in received by <deadline>" exactly once per deadline
  // version. Used by the scheduled worker, the sweeper and read-repair.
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
      // The overdue event and the pending alert work commit together.
      const work = { reason: 'overdue', source, at: now };
      const ob = outbox(meta, meta.deadlineVer, work, now, 'o');
      try {
        await store.commit(sessionId, { deadlineVer: meta.deadlineVer, overdueVer: meta.overdueVer },
          { overdueVer: meta.deadlineVer, eventCount: meta.eventCount + 1 }, null, [{ ...overdueEvent(meta), source }], meta.ttl, [], ob.puts);
      } catch (err) {
        if (err instanceof ConflictError || err instanceof DuplicateKeyError) continue;
        throw err;
      }
      // `source` distinguishes the independent scheduler from the sweeper and
      // from read-repair. Only source=scheduler proves EventBridge fired.
      log('info', 'overdue_recorded', { sid: sessionId, ver: meta.deadlineVer, source, lagMs: now - meta.deadline });
      await hook('onOverdue', meta, meta.deadlineVer, source);
      const notify = await runNotify(sessionId, meta.deadlineVer, work, ob.sk);
      // The overdue itself is durable either way; a deferred alert is still
      // owed and will be sent by the sweeper from the outbox entry.
      return notify === 'deferred' ? 'recorded_notify_deferred' : 'recorded';
    }
    return 'contended';
  }

  async function deadlineFired({ sessionId, ver, source = 'scheduler' } = {}) {
    if (typeof sessionId !== 'string' || !Number.isInteger(ver)) return 'invalid';
    let result = await recordOverdue(sessionId, ver, source);
    if (result === 'already' && source === 'scheduler') {
      // A retried delivery (the first invocation may have died after
      // recording the overdue but before alerting anyone). Follow-up work is
      // idempotent, so it is safe to run again.
      const meta = await store.getMeta(sessionId);
      if (meta && meta.deadlineVer === ver && !meta.endedAt) {
        await hook('onOverdueRetry', meta, ver);
        await runNotify(sessionId, ver, { reason: 'overdue', source: 'scheduler_retry', at: clock() }, null);
      }
    }
    if (result === 'early') {
      // EventBridge Scheduler may run a little before the requested second.
      // Small gaps: wait inside this invocation and try once more. Large
      // gaps (clock problems, misconfiguration): create a fresh schedule.
      const meta = await store.getMeta(sessionId);
      if (!meta) return 'gone';
      const wait = meta.deadline - clock() + 1;
      if (wait <= LIMITS.earlyInlineWaitMs) {
        await sleep(Math.max(0, wait));
        result = await recordOverdue(sessionId, ver, source);
        if (result !== 'early') return result === 'recorded' ? 'recorded_after_wait' : result;
      }
      // A new name: the schedule that is running now still exists until
      // this invocation completes, so re-using its name would conflict.
      const ok = await arm('deadline', meta, meta.deadlineVer, meta.deadline, { suffix: 'r' + clock().toString(36) });
      return ok ? 'early_rescheduled' : 'early_degraded';
    }
    return result;
  }

  // Dispatch for the worker Lambda. The legacy payload {sessionId, ver}
  // (no kind) is a deadline.
  async function timerFired(input = {}) {
    const kind = input.kind || 'deadline';
    if (kind === 'sweep') return sweep();
    if (!TIMER_KINDS.has(kind)) return 'invalid';
    if (kind === 'deadline') return deadlineFired(input);
    // Not wrapped in hook(): a failure must fail the invocation, so that
    // EventBridge Scheduler retries it (and, after its retries, the DLQ alarm
    // fires) instead of reporting success for work that did not happen.
    const r = hooks.onTimer ? await hooks.onTimer(kind, input) : undefined;
    return r === undefined ? 'unhandled' : r;
  }

  // Fires timers whose schedule could not be created. Runs every minute from a
  // recurring schedule. Bounded batch, idempotent per entry.
  async function sweep() {
    const now = clock();
    const due = await store.query('SWEEP', { upTo: pad(now + 24 * 3600000) + '~', limit: LIMITS.sweepBatch });
    const results = [];
    for (const entry of due) {
      const { kind, sid, ver, at } = entry;
      if (kind === 'notify') { results.push(await sweepNotify(entry, now)); continue; }
      let r;
      try {
        const meta = await store.getMeta(sid);
        if (!meta || meta.endedAt || now > meta.expiresAt) r = 'dropped';
        else if (at - now >= LIMITS.sweepLeadMs) {
          // Still in the future: try to create the real schedule again.
          r = (await arm(kind, meta, ver, at, { fromSweep: true })) ? 'rescheduled' : 'still_failing';
        } else if (now < at) r = 'waiting';
        else if (kind === 'deadline') r = await recordOverdue(sid, ver, 'sweeper');
        // Unwrapped: an error keeps the entry for the next sweep.
        else r = hooks.onTimer ? await hooks.onTimer(kind, { kind, sessionId: sid, ver, source: 'sweeper' }) : 'unhandled';
        if (r !== 'waiting' && r !== 'still_failing') {
          await store.del('SWEEP', entry.sk);
          if (meta && r !== 'dropped') await store.putEvent(sid, { sk: eventSk(now, 'M', `res-${kind}-${ver}`), type: 'monitoring_restored', at: now, timer: kind, ver, source: 'sweeper', outcome: r }, meta.ttl);
        }
      } catch (err) {
        r = 'error';
        log('error', 'sweep_entry_failed', { sid, kind, err: String(err && err.name || err) });
      }
      results.push(r);
    }
    if (due.length) log('info', 'sweep', { n: due.length, results });
    return { swept: due.length, results };
  }

  // One outbox entry: run the reconcile again once its lease has passed.
  // Failures keep the entry (with a try count) so it is retried next minute;
  // after outboxMaxTries the failure is made visible and the entry removed.
  async function sweepNotify(entry, now) {
    const { sid, ver, at } = entry;
    if (now < at) return 'waiting';
    try {
      const meta = await store.getMeta(sid);
      if (!meta) { await store.del('SWEEP', entry.sk); return 'dropped'; }
      const r = await runNotify(sid, ver, { ...(entry.work || { reason: 'overdue' }), recovered: true, sweptFrom: (entry.work && entry.work.source) || null }, entry.sk);
      if (r === 'done') {
        log('info', 'outbox_recovered', { sid, ver, reason: entry.work && entry.work.reason, ageMs: now - (entry.createdAt || at) });
        return 'notify_recovered';
      }
      const tries = (entry.tries || 0) + 1;
      if (tries >= LIMITS.outboxMaxTries) {
        await store.del('SWEEP', entry.sk);
        await store.putEvent(sid, { sk: eventSk(now, 'N', `outbox-gaveup-${ver}`), type: 'notification', at: now, ver, outcome: 'gave_up', detail: 'notification_work_failed_repeatedly' }, meta.ttl);
        log('error', 'outbox_exhausted', { sid, ver, tries });
        return 'notify_gave_up';
      }
      await store.update('SWEEP', entry.sk, { tries, lastTryAt: now });
      return r === 'pending' ? 'notify_pending' : 'notify_failed';
    } catch (err) {
      log('error', 'sweep_entry_failed', { sid, kind: 'notify', err: String(err && err.name || err) });
      return 'error';
    }
  }

  async function timeline(sessionId, token) {
    let { meta, role } = await loadAuthorized(sessionId, token);
    const now = clock();
    let repaired = null;
    if (!meta.endedAt && now > meta.deadline && meta.overdueVer !== meta.deadlineVer) {
      // Read-repair. Recorded with source=read so it can never be mistaken
      // for evidence that the scheduler fired.
      repaired = await recordOverdue(sessionId, meta.deadlineVer, 'read');
      meta = await store.getMeta(sessionId);
    }
    const stored = await store.listEvents(sessionId);
    const events = stored.map(publicEvent);
    const state = meta.endedAt ? 'ended' : now > meta.deadline ? 'overdue' : 'ok';
    const extra = (await hook('timelineExtra', meta, role, stored)) || {};
    return {
      role, state, serverNow: now, repaired, monitoring: monitoringOf(meta, stored),
      session: {
        riderLabel: meta.riderLabel, contactLabel: meta.contactLabel, contact2Label: meta.contact2Label || null,
        intervalMin: Math.round(meta.intervalMs / 60000), createdAt: meta.createdAt,
        expiresAt: meta.expiresAt, deadline: meta.deadline, lastReceivedAt: meta.lastReceivedAt, endedAt: meta.endedAt,
        deadlineVer: meta.deadlineVer
      },
      events,
      ...extra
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
      // Ending always leaves notification work: close any open alert (and
      // tell anyone who was alerted), then remove the contacts' subscriptions.
      const work = { reason: 'end', source: missed ? 'end' : null, overdue: missed, at: now };
      const ob = outbox(meta, meta.deadlineVer, work, now, 'x');
      try {
        await store.commit(sessionId, { deadlineVer: meta.deadlineVer, overdueVer: meta.overdueVer },
          next, null, events, meta.ttl, [], ob.puts);
      } catch (err) {
        if (err instanceof ConflictError || err instanceof DuplicateKeyError) continue;
        throw err;
      }
      sched.cancel({ kind: 'deadline', sessionId, ver: meta.deadlineVer }).catch(() => {});
      log('info', 'session_ended', { sid: sessionId });
      if (missed) await hook('onOverdue', meta, meta.deadlineVer, 'end');
      await runNotify(sessionId, meta.deadlineVer, work, ob.sk);
      await hook('onEnd', { ...meta, ...next });
      return { endedAt: now, serverNow: now };
    }
    throw new HttpError(503, 'busy', 'Kanpan is busy. Try again.');
  }

  // The rider can revoke a contact link at any time. The contact then gets
  // the same 404 as for a wrong token.
  async function revokeLink(sessionId, token, body = {}) {
    const { meta, role } = await loadAuthorized(sessionId, token);
    if (role !== 'rider') throw new HttpError(403, 'rider_only', 'Only the rider can revoke a link.');
    const which = body.role;
    if (which !== 'contact' && which !== 'contact2') throw new HttpError(400, 'bad_role', 'role must be contact or contact2.');
    const revoked = { ...(meta.revoked || {}), [which]: clock() };
    await store.updateMeta(sessionId, { revoked });
    await store.putEvent(sessionId, { sk: eventSk(clock(), 'M', 'revoke-' + which), type: 'link_revoked', at: clock(), role: which }, meta.ttl);
    await hook('onRevoke', meta, which);
    log('info', 'link_revoked', { sid: sessionId, role: which });
    return { revoked: which, serverNow: clock() };
  }

  return { startSession, checkIn, timeline, endSession, revokeLink, deadlineFired, timerFired, sweep, recordOverdue, loadAuthorized, arm, publicEvent, ctx: { store, clock, log, sched, arm } };
}
