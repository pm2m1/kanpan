// Notifications and escalation, attached to the core ledger through hooks.
//
// Durability (transactional outbox). When the core ledger commits an overdue
// event, a late receipt that closes one, or the end of a shift, the SAME
// DynamoDB transaction writes
//   * a SWEEP entry of kind `notify` (the outbox; due after a 30 s lease), and
//   * for a new overdue, this module's escalation record N#<sid> / ESC#<ver>
//     (from `outboxItems`, a pure function).
// The core then calls `onNotify` (below) inline and deletes the outbox entry
// only when it reports the work done. If the process dies, a write fails or a
// provider is down, the entry stays and the sweeper calls `onNotify` again.
// `onNotify` is idempotent: it reconciles the notification state against the
// authoritative ledger (META version, receipt and end events) every time.
//
// Workflow for one missed deadline (deadline version `ver`):
//   1. overdue recorded (scheduler, sweeper or read-repair)
//      → notify the primary contact's confirmed subscriptions  step=primary
//      → arm an `escalate` timer at overdue + ackWindow (3 min)
//   2. escalate timer fires
//      → closed by a later check-in or the end of the shift?  stop, reconcile
//      → contact acknowledged?  no secondary
//      → otherwise notify the second contact, if there is one, whose link is
//        not revoked and who has a confirmed subscription      step=secondary
//      → transient failures are retried by further rounds (bounded: 4 rounds,
//        backoff 1, 2, 4 min); exhaustion is recorded on the timeline
//   3. the alert is closed (late check-in or end of shift)
//      → every role that may have received an alert gets a follow-up
//                                                                step=resolution
//      → alerts not yet sent are suppressed (recorded as not_sent)
//   4. a contact acknowledges → recorded once, with who and when
//
// If the overdue was recorded together with a late check-in or with the end
// of the shift, the rider is evidently active: nobody is alerted, and the
// timeline says so.
//
// Stale-alert race. A late check-in can commit while an alert is being sent.
// Both sides write before they read: the sender claims its attempt item and
// then re-reads META/ESC just before sending (suppressing the send if the
// alert is closed); the closer marks ESC closed and then reads the attempts.
// So either the sender sees the closure, or the closer sees the attempt. A
// closer that sees an attempt still in flight leaves its outbox entry in
// place (done:false) and finishes once the attempt is settled; a stale
// in-flight attempt (process died mid-send) is treated as possibly delivered.
//
// Every send is deduplicated by a conditional write of an attempt item
// N#<sid> / A#<ver>#<step>#<target>. An attempt left in `sending` is retried
// after 60 s, so delivery to the provider is at-least-once, with duplicates
// possible only in that crash window.
//
// Delivery vocabulary (never merged):
//   accepted      the provider (push service / SNS) accepted the message
//   failed        the provider refused, or could not be reached after retries
//   gone          the subscription no longer exists (push 404/410, SNS gone)
//   not_sent      Kanpan decided not to send (closed, acknowledged, revoked)
//   viewed        the contact opened Kanpan from the notification (if reported)
//   acknowledged  the contact pressed "I've seen this"
// "Delivered to the device" and "read" are not observable for Web Push or
// email, so Kanpan never claims them.

import { createRequire } from 'node:module';
import { HttpError, ConflictError } from './core-errors.mjs';
import { eventSk, pad } from './core.mjs';
import { validateSubscription } from './webpush.mjs';

const require = createRequire(import.meta.url);
const Advisory = require('./shared/advisory.cjs');

export const ESCALATION = Object.freeze({ ackWindowMs: 3 * 60000, maxRounds: 4, retryBaseMs: 60000, staleSendingMs: 60000, inlineTries: 3, maxSubsPerRole: 3, confirmCheckMs: 60000 });
const CONSENT_VERSION = 'contact-alerts-v1';
const EMAIL_RE = /^[^\s@<>()"',;:]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;
const ALERT_STEPS = new Set(['primary', 'secondary']);
const LIVE = new Set(['active', 'pending_confirmation']);

const timerVer = (ver, round) => ver * 100 + round;
const fromTimerVer = v => ({ ver: Math.floor(v / 100), round: v % 100 });
const ignoreConflict = err => { if (!(err instanceof ConflictError)) throw err; };

export function createEscalation({ service, store, channels = {}, log = () => {}, clock = () => Date.now(), sleep = ms => new Promise(r => setTimeout(r, ms)), cfg = {} }) {
  const C = { ...ESCALATION, ...cfg };
  const pk = sid => 'N#' + sid;
  const escSk = ver => `ESC#${pad(ver)}`;
  const lang = meta => (meta.lang === 'hi' ? 'hi' : 'en');
  const targetOf = s => (s.channel === 'email' ? 'email-' + s.role : s.subId);
  const msgData = (meta, extra = {}) => ({ rider: meta.riderLabel, contact: meta.contactLabel, tz: meta.tz || 'Asia/Kolkata', ...extra });

  async function event(meta, ev) {
    try { return await store.putEvent(meta.sid, { sk: eventSk(ev.at, 'N', ev.id), ...ev }, meta.ttl); }
    catch (err) { log('error', 'notify_event_failed', { sid: meta.sid, err: String(err && err.name || err) }); return false; }
  }
  // An event that must appear once however often the reconcile runs: its
  // time and id are fixed by the caller, so the put-if-absent dedups it.
  // Failures propagate, so the outbox entry is kept and the event retried.
  const onceEvent = (meta, at, id, ev) => store.putEvent(meta.sid, { sk: eventSk(at, 'N', id), at, ...ev }, meta.ttl);

  // ---------- subscription state ----------
  // Email subscriptions start as pending_confirmation and receive nothing
  // until the recipient confirms with the provider. Their status is checked
  // with the provider (at most once a minute per subscription, or always
  // before a send); only `active` subscriptions are ever sent to or counted.
  async function refreshEmail(meta, s, { force = false } = {}) {
    if (s.channel !== 'email' || !channels.email || typeof channels.email.status !== 'function' || !s.providerRef) return s;
    if (!force && s.checkedAt && clock() - s.checkedAt < C.confirmCheckMs) return s;
    let st;
    try { st = await channels.email.status(s.providerRef, { sid: meta.sid, role: s.role }); }
    catch (err) { log('warn', 'email_status_failed', { sid: meta.sid, err: String(err && err.name || err) }); return s; }
    const now = clock();
    const set = st === 'confirmed' ? { status: 'active', confirmedAt: s.confirmedAt || now, checkedAt: now }
      : st === 'pending' ? { status: 'pending_confirmation', checkedAt: now }
        : st === 'gone' ? { status: 'gone', goneAt: now, checkedAt: now }
          : st === 'misconfigured' ? { status: 'failed', detail: 'filter_policy_missing', checkedAt: now }
            : { checkedAt: now };
    try {
      const next = await store.update(pk(meta.sid), 'SUB#' + s.subId, set, { expect: { status: s.status } });
      if (set.status && set.status !== s.status) {
        await event(meta, { id: `sub-${s.subId}-${set.status}`, type: 'notification_subscription', at: now, role: s.role, channel: 'email', outcome: set.status === 'active' ? 'confirmed' : set.status, detail: set.detail || null });
        if (set.status === 'failed' && channels.email.unsubscribe) await channels.email.unsubscribe(s.providerRef).catch(() => {});
      }
      return next || { ...s, ...set };
    } catch (err) { ignoreConflict(err); return (await store.get(pk(meta.sid), 'SUB#' + s.subId)) || s; }
  }

  // Subscriptions that may receive messages for these roles right now.
  async function subsFor(meta, roles, { sending = false } = {}) {
    const all = await store.query(pk(meta.sid), { prefix: 'SUB#' });
    const active = [], pending = [];
    for (let s of all) {
      if (!roles.includes(s.role) || !LIVE.has(s.status)) continue;
      if (meta.revoked && meta.revoked[s.role]) continue; // defence in depth: onRevoke also revokes them
      s = await refreshEmail(meta, s, { force: sending && s.channel === 'email' });
      if (s.status === 'active') active.push(s);
      else if (s.status === 'pending_confirmation') pending.push(s);
    }
    return { active, pending };
  }

  // Re-read just before a send, after the attempt is claimed: is this message
  // still wanted? Returns a reason to suppress it, or null.
  async function stillWanted(meta, ver, step, sub) {
    // Sequential consistent reads, each after the attempt claim, so anything
    // committed before this check began is seen. (A check-in, acknowledgement
    // or revocation committed after these reads races a send already in
    // flight; the closing side handles that, see the header.)
    const m = await store.getMeta(meta.sid);
    const esc = ver ? await store.get(pk(meta.sid), escSk(ver)) : null;
    const s = await store.get(pk(meta.sid), 'SUB#' + sub.subId);
    if (ALERT_STEPS.has(step)) {
      if (!m || m.endedAt || (esc && esc.closedBy === 'end')) return 'shift_ended';
      if (m.deadlineVer !== ver || (esc && esc.closedBy)) return 'rider_checked_in';
      if (step === 'secondary' && esc && esc.ackAt) return 'acknowledged';
    }
    if (m && m.revoked && m.revoked[sub.role]) return 'link_revoked';
    if (!s || s.status !== 'active') return 'subscription_removed';
    return null;
  }

  // Sends one message to one subscription target with dedup, a last-moment
  // check and bounded inline retry.
  async function sendOnce(meta, ver, step, sub, msg) {
    const sid = meta.sid, target = targetOf(sub), sk = `A#${pad(ver)}#${step}#${target}`;
    const now = clock();
    const created = await store.put(pk(sid), sk, { status: 'sending', tries: 1, startedAt: now, channel: sub.channel, role: sub.role, step, ver, ttl: meta.ttl }, { ifAbsent: true });
    if (!created) {
      const cur = await store.get(pk(sid), sk);
      if (!cur) return 'duplicate';
      const retryable = cur.status === 'failed_transient' || (cur.status === 'sending' && now - cur.startedAt > C.staleSendingMs);
      if (!retryable) return 'duplicate';
      try { await store.update(pk(sid), sk, { status: 'sending', tries: (cur.tries || 1) + 1, startedAt: now }, { expect: { status: cur.status, tries: cur.tries ?? null } }); }
      catch (err) { ignoreConflict(err); return 'duplicate'; }
    }
    const why = await stillWanted(meta, ver, step, sub);
    if (why) {
      await store.update(pk(sid), sk, { status: 'not_sent', at: clock(), detail: why });
      await event(meta, { id: `${ver}-${step}-${target}-ns`, type: 'notification', at: clock(), ver, step, channel: sub.channel, role: sub.role, outcome: 'not_sent', detail: why });
      log('info', 'notification', { sid, ver, step, channel: sub.channel, role: sub.role, outcome: 'not_sent', detail: why });
      return 'not_sent';
    }
    const channel = channels[sub.channel];
    let outcome, detail = null, providerId = null;
    if (!channel) { outcome = 'failed'; detail = 'channel_unavailable'; }
    else {
      for (let i = 0; i < C.inlineTries; i++) {
        try {
          const r = sub.channel === 'email' ? await channel.send({ sid, role: sub.role }, msg) : await channel.send(sub, msg);
          outcome = 'accepted'; providerId = r && r.providerId ? String(r.providerId).slice(0, 120) : null; break;
        } catch (err) {
          detail = String(err && err.code || 'error').slice(0, 40);
          if (err && err.gone) { outcome = 'gone'; break; }
          if (!(err && err.transient)) { outcome = 'failed'; break; }
          outcome = 'failed_transient';
          if (i < C.inlineTries - 1) await sleep(200 * 4 ** i);
        }
      }
    }
    // If this write fails the attempt stays `sending`: it becomes stale after
    // 60 s and is then treated as possibly delivered and retried.
    await store.update(pk(sid), sk, { status: outcome, at: clock(), detail, providerId });
    if (outcome === 'gone') await store.update(pk(sid), 'SUB#' + sub.subId, { status: 'gone', goneAt: clock() }).catch(() => {});
    await event(meta, { id: `${ver}-${step}-${target}-${clock()}`, type: 'notification', at: clock(), ver, step, channel: sub.channel, role: sub.role, outcome: outcome === 'failed_transient' ? 'failed' : outcome, detail: outcome === 'failed_transient' ? 'will_retry' : detail });
    log(outcome === 'accepted' ? 'info' : 'warn', 'notification', { sid, ver, step, channel: sub.channel, role: sub.role, outcome, detail });
    return outcome;
  }

  async function notifyRoles(meta, ver, step, subs, kind, data) {
    const emailSeen = new Set();
    const results = [];
    for (const s of subs) {
      // One SNS publish reaches every confirmed address of that shift and role.
      if (s.channel === 'email') { if (emailSeen.has(s.role)) continue; emailSeen.add(s.role); }
      const m = Advisory.message(kind, data, s.lang || lang(meta));
      const payload = { ...m, sid: meta.sid, ver, step, tag: `kanpan-${meta.sid}-${ver}`, topic: `kp${meta.sid.slice(0, 8)}${step[0]}`, urgency: 'high', ttlS: 3600 };
      results.push(await sendOnce(meta, ver, step, s, payload));
    }
    return { subs: subs.length, results };
  }

  const escState = (sid, ver) => store.get(pk(sid), escSk(ver));

  // What closed this alert, from the authoritative ledger. null = still open.
  async function closureOf(meta, esc) {
    if (esc.closedBy) return { by: esc.closedBy, at: esc.closedAt ?? esc.resolvedAt };
    if (meta.deadlineVer === esc.ver && !meta.endedAt) return null;
    const events = await store.listEvents(meta.sid);
    const rec = events.find(e => e.type === 'received' && e.at > esc.dueAt);
    if (rec) return { by: 'receipt', at: rec.at };
    const end = events.find(e => e.type === 'ended');
    return { by: 'end', at: end ? end.at : meta.endedAt || clock() };
  }

  // Closes an alert: suppresses what was not sent and tells everyone who may
  // have been alerted. Returns { done:false } while a send is still in flight.
  async function close(meta, esc, closure) {
    const sid = meta.sid, ver = esc.ver;
    if (!esc.closedBy) {
      try {
        esc = await store.update(pk(sid), escSk(ver), { closedBy: closure.by, closedAt: closure.at, ...(closure.by === 'receipt' ? { resolvedAt: closure.at } : {}) }, { expect: { closedBy: null } });
      } catch (err) {
        ignoreConflict(err);
        esc = await escState(sid, ver);
        closure = { by: esc.closedBy, at: esc.closedAt };
      }
    }
    if (esc.quiet) {
      await onceEvent(meta, esc.overdueAt, `${ver}-skip`, { type: 'notification', ver, step: 'primary', outcome: 'not_sent', detail: closure.by === 'receipt' ? 'rider_checked_in_late' : 'shift_ended' });
      return { done: true };
    }
    const atts = (await store.query(pk(sid), { prefix: `A#${pad(ver)}#` })).filter(a => ALERT_STEPS.has(a.step));
    // Retries that are now pointless.
    for (const a of atts) {
      if (a.status !== 'failed_transient') continue;
      await store.update(pk(sid), a.sk, { status: 'not_sent', detail: closure.by === 'receipt' ? 'rider_checked_in' : 'shift_ended' }, { expect: { status: 'failed_transient' } }).catch(ignoreConflict);
    }
    if (!esc.primaryAt && !atts.length) {
      await onceEvent(meta, closure.at, `${ver}-suppressed`, { type: 'notification', ver, step: 'primary', outcome: 'not_sent', detail: closure.by === 'receipt' ? 'checked_in_before_alert_was_sent' : 'shift_ended_before_alert_was_sent' });
    }
    const now = clock();
    const inFlight = atts.filter(a => a.status === 'sending' && now - a.startedAt <= C.staleSendingMs);
    const reached = [...new Set(atts.filter(a => a.status === 'accepted' || (a.status === 'sending' && now - a.startedAt > C.staleSendingMs)).map(a => a.role))];
    let results = [];
    if (reached.length) {
      const { active } = await subsFor(meta, reached, { sending: true });
      const r = await notifyRoles(meta, ver, 'resolution', active, closure.by === 'end' ? 'ended' : 'resolved', msgData(meta, { at: closure.at, dueAt: esc.dueAt }));
      results = r.results;
      const missing = reached.filter(role => !active.some(s => s.role === role));
      for (const role of missing) await onceEvent(meta, closure.at, `${ver}-res-${role}-none`, { type: 'notification', ver, step: 'resolution', role, outcome: 'not_sent', detail: 'no_active_subscription' });
    }
    if (inFlight.length) return { done: false, why: 'send_in_flight' };
    if (results.includes('failed_transient')) return { done: false, why: 'resolution_retry' };
    return { done: true };
  }

  async function revokeAll(meta, why) {
    for (const s of await store.query(pk(meta.sid), { prefix: 'SUB#' })) if (LIVE.has(s.status)) await revokeSub(meta, s, why);
  }

  async function alertPrimary(meta, esc) {
    const { active, pending } = await subsFor(meta, ['contact'], { sending: true });
    const r = await notifyRoles(meta, esc.ver, 'primary', active, 'overdue', msgData(meta, { dueAt: esc.dueAt }));
    if (!active.length) {
      await onceEvent(meta, esc.overdueAt, `${esc.ver}-nosubs`, { type: 'notification', ver: esc.ver, step: 'primary', role: 'contact', outcome: 'no_subscription', detail: meta.revoked && meta.revoked.contact ? 'contact_link_revoked' : pending.length ? 'contact_email_not_confirmed' : 'contact_has_not_enabled_alerts' });
    }
    return r;
  }

  // Secondary eligibility, checked every time (links can be revoked).
  function secondaryBlocked(meta) {
    if (!meta.contact2Hash) return 'no_second_contact';
    if (meta.revoked && meta.revoked.contact2) return 'second_contact_link_revoked';
    return null;
  }

  // ---------- hooks ----------
  // Items committed atomically with the ledger write (pure, no I/O).
  function outboxItems(meta, ver, work, now) {
    if (work.reason !== 'overdue' && !(work.reason === 'end' && work.overdue)) return [];
    const quiet = work.source === 'checkin' || work.source === 'end';
    const closedBy = quiet ? (work.source === 'checkin' ? 'receipt' : 'end') : null;
    return [{
      pk: pk(meta.sid), sk: escSk(ver),
      item: { ver, dueAt: meta.deadline, overdueAt: now, source: work.source, quiet, ackAt: null, ackRole: null, closedBy, closedAt: quiet ? now : null, resolvedAt: closedBy === 'receipt' ? now : null, primaryAt: null, escalateArmedAt: null, secondaryAt: null, rounds: 0, exhaustedAt: null, ttl: meta.ttl }
    }];
  }

  // The reconcile. Idempotent; safe to run any number of times, concurrently.
  async function onNotify(sid, ver) {
    const meta = await store.getMeta(sid);
    if (!meta) return { done: true, why: 'gone' };
    let esc = await escState(sid, ver);
    if (!esc && meta.overdueVer === ver) {
      // An overdue recorded before the outbox existed: rebuild its record.
      const [it] = outboxItems({ ...meta, deadline: meta.deadline }, ver, { reason: 'overdue', source: 'recovered' }, clock());
      if (meta.deadlineVer === ver) { await store.put(it.pk, it.sk, it.item, { ifAbsent: true }); esc = await escState(sid, ver); }
    }
    if (!esc) {
      if (meta.endedAt) await revokeAll(meta, 'shift_ended');
      return { done: true, why: 'no_overdue' };
    }
    let closure = await closureOf(meta, esc);
    if (!closure) {
      await alertPrimary(meta, esc); // idempotent: only unsent or retryable attempts go out
      if (!esc.primaryAt) await store.update(pk(sid), escSk(ver), { primaryAt: clock() }, { expect: { primaryAt: null } }).catch(ignoreConflict);
      if (!esc.escalateArmedAt) {
        await service.arm('escalate', meta, timerVer(ver, 1), Math.max(esc.overdueAt + C.ackWindowMs, clock() + 5000));
        await store.update(pk(sid), escSk(ver), { escalateArmedAt: clock() }, { expect: { escalateArmedAt: null } }).catch(ignoreConflict);
      }
      // A check-in (or the end) may have committed while we were sending.
      const m2 = await store.getMeta(sid);
      esc = await escState(sid, ver);
      closure = m2 ? await closureOf(m2, esc) : null;
      if (!closure) return { done: true };
      return finishClose(m2, esc, closure);
    }
    return finishClose(meta, esc, closure);
  }

  async function finishClose(meta, esc, closure) {
    const r = await close(meta, esc, closure);
    if (meta.endedAt && r.done) await revokeAll(meta, 'shift_ended');
    return r;
  }

  async function onTimer(kind, input) {
    if (kind !== 'escalate') return undefined;
    const { sessionId, ver: tv } = input;
    if (typeof sessionId !== 'string' || !Number.isInteger(tv)) return 'invalid';
    const { ver, round } = fromTimerVer(tv);
    const meta = await store.getMeta(sessionId);
    if (!meta) return 'gone';
    const esc = await escState(sessionId, ver);
    if (!esc) return 'no_overdue';
    const closure = await closureOf(meta, esc);
    if (closure) { await finishClose(meta, esc, closure); return closure.by === 'end' ? 'ended' : 'resolved'; }
    // Retry transient primary failures first.
    const primary = await alertPrimary(meta, esc);
    let secondary = { results: [] };
    if (!esc.ackAt) {
      const blocked = secondaryBlocked(meta);
      const at = esc.overdueAt + C.ackWindowMs;
      if (blocked) {
        await onceEvent(meta, at, `${ver}-nosecondary`, { type: 'notification', ver, step: 'secondary', role: 'contact2', outcome: 'not_sent', detail: blocked });
      } else {
        const { active, pending } = await subsFor(meta, ['contact2'], { sending: true });
        if (!active.length) await onceEvent(meta, at, `${ver}-nosubs2`, { type: 'notification', ver, step: 'secondary', role: 'contact2', outcome: 'no_subscription', detail: pending.length ? 'second_contact_email_not_confirmed' : 'second_contact_has_not_enabled_alerts' });
        secondary = await notifyRoles(meta, ver, 'secondary', active, 'secondary', msgData(meta, { dueAt: esc.dueAt }));
        if (!esc.secondaryAt && secondary.results.includes('accepted')) await store.update(pk(sessionId), escSk(ver), { secondaryAt: clock() }, { expect: { secondaryAt: null } }).catch(ignoreConflict);
      }
    }
    const transient = [...primary.results, ...secondary.results].includes('failed_transient');
    await store.update(pk(sessionId), escSk(ver), { rounds: round });
    if (transient && round < C.maxRounds) {
      await service.arm('escalate', meta, timerVer(ver, round + 1), clock() + C.retryBaseMs * 2 ** (round - 1));
      return 'retry_scheduled';
    }
    if (transient) {
      // Retry budget spent: say so, durably and loudly.
      const now = clock();
      await onceEvent(meta, now, `${ver}-exhausted`, { type: 'notification', ver, outcome: 'exhausted', detail: 'provider_kept_failing' });
      await store.update(pk(sessionId), escSk(ver), { exhaustedAt: now }, { expect: { exhaustedAt: null } }).catch(ignoreConflict);
      log('error', 'notify_exhausted', { sid: sessionId, ver, rounds: round });
    }
    // A check-in may have arrived while the round was running.
    const m2 = await store.getMeta(sessionId);
    if (m2 && (m2.deadlineVer !== ver || m2.endedAt)) {
      const e2 = await escState(sessionId, ver);
      await finishClose(m2, e2, await closureOf(m2, e2));
      return 'resolved';
    }
    const e3 = await escState(sessionId, ver);
    return transient ? 'exhausted' : e3 && e3.ackAt ? 'acknowledged' : 'escalated';
  }

  async function onRevoke(meta, role) {
    for (const s of await store.query(pk(meta.sid), { prefix: 'SUB#' })) {
      if (s.role !== role || !LIVE.has(s.status)) continue;
      await revokeSub(meta, s, 'link_revoked');
    }
  }

  async function revokeSub(meta, s, why) {
    if (s.channel === 'email' && s.providerRef && channels.email && channels.email.unsubscribe) {
      await channels.email.unsubscribe(s.providerRef).catch(err => log('warn', 'email_unsubscribe_failed', { err: String(err && err.name || err) }));
    }
    await store.update(pk(meta.sid), 'SUB#' + s.subId, { status: 'revoked', revokedAt: clock(), why }, { remove: ['endpoint', 'keys', 'email'] });
    await event(meta, { id: 'unsub-' + s.subId, type: 'notification_unsubscribed', at: clock(), role: s.role, channel: s.channel, detail: why });
  }

  function roleState(meta, subs, role) {
    const mine = subs.filter(s => s.role === role);
    return {
      exists: role === 'contact' || !!meta.contact2Hash,
      revoked: !!(meta.revoked && meta.revoked[role]),
      active: mine.filter(s => s.status === 'active').map(s => ({ channel: s.channel, since: s.confirmedAt || s.createdAt })),
      pending: mine.filter(s => s.status === 'pending_confirmation').map(s => ({ channel: s.channel, since: s.createdAt })),
      failed: mine.filter(s => s.status === 'gone' || s.status === 'failed').map(s => ({ channel: s.channel, status: s.status }))
    };
  }

  async function timelineExtra(meta, role) {
    const items = await store.query(pk(meta.sid));
    const subs = items.filter(i => i.sk.startsWith('SUB#'));
    const escs = items.filter(i => i.sk.startsWith('ESC#') && !i.quiet);
    const latest = escs[escs.length - 1] || null;
    const atts = latest ? items.filter(i => i.sk.startsWith(`A#${pad(latest.ver)}#`)) : [];
    const roles = { contact: roleState(meta, subs, 'contact'), contact2: roleState(meta, subs, 'contact2') };
    const channelsOn = { webPush: !!channels.webpush, email: !!channels.email, local: !!channels.local };
    return {
      notifications: {
        // Only confirmed, usable subscriptions are listed here.
        subscriptions: { contact: roles.contact.active, contact2: roles.contact2.active },
        readiness: roles,
        channels: channelsOn,
        latest: latest ? {
          ver: latest.ver, dueAt: latest.dueAt, overdueAt: latest.overdueAt, ackAt: latest.ackAt, ackRole: latest.ackRole || null,
          resolvedAt: latest.resolvedAt || null, closedBy: latest.closedBy || null, closedAt: latest.closedAt || null,
          secondaryAt: latest.secondaryAt, escalateAt: latest.overdueAt + C.ackWindowMs, exhaustedAt: latest.exhaustedAt || null,
          secondaryBlocked: secondaryBlocked(meta),
          attempts: atts.map(a => ({ step: a.step, role: a.role, channel: a.channel, status: a.status === 'failed_transient' ? 'retrying' : a.status, detail: a.detail || null, at: a.at || a.startedAt }))
        } : null,
        ackWindowMin: Math.round(C.ackWindowMs / 60000),
        mine: role === 'rider' ? null : roles[role].active
      }
    };
  }

  // ---------- routes ----------
  async function subscribe(sid, token, body = {}) {
    const { meta, role } = await service.loadAuthorized(sid, token);
    if (role === 'rider') throw new HttpError(403, 'contact_only', 'Only a contact can subscribe to alerts.');
    if (meta.endedAt) throw new HttpError(409, 'ended', 'This shift has ended.');
    if (body.consent !== true) throw new HttpError(400, 'consent_required', 'Alerts need your explicit consent.');
    const channel = body.channel;
    const existing = (await store.query(pk(sid), { prefix: 'SUB#' })).filter(s => s.role === role && LIVE.has(s.status));
    if (existing.length >= C.maxSubsPerRole) throw new HttpError(429, 'too_many', 'This contact already has the maximum number of alert subscriptions.');
    const lng = body.lang === 'hi' ? 'hi' : 'en';
    const subId = 's' + clock().toString(36) + Math.random().toString(36).slice(2, 8);
    let item;
    if (channel === 'webpush') {
      if (!channels.webpush) throw new HttpError(400, 'channel_unavailable', 'Push alerts are not configured on this server.');
      const bad = validateSubscription(body.subscription, { allowedHosts: C.pushHosts || null });
      if (bad) throw new HttpError(400, 'bad_subscription', 'That push subscription is not valid (' + bad + ').');
      const dup = existing.find(s => s.endpoint === body.subscription.endpoint);
      if (dup) return { subId: dup.subId, status: dup.status, duplicate: true };
      item = { channel, endpoint: body.subscription.endpoint, keys: { p256dh: body.subscription.keys.p256dh, auth: body.subscription.keys.auth }, status: 'active' };
    } else if (channel === 'email') {
      if (!channels.email) throw new HttpError(400, 'channel_unavailable', 'Email alerts are not configured on this server.');
      const email = String(body.email || '').trim();
      if (!EMAIL_RE.test(email) || email.length > 254) throw new HttpError(400, 'bad_email', 'That email address does not look valid.');
      const r = await channels.email.subscribe({ sid, role, email });
      // The provider sends its own confirmation email; until it is
      // confirmed nothing is delivered and the address is not counted.
      item = { channel, email, providerRef: r && r.ref, status: 'pending_confirmation' };
    } else if (channel === 'local') {
      if (!channels.local) throw new HttpError(400, 'channel_unavailable', 'The local notification sink exists only on the development server.');
      item = { channel, status: 'active' };
    } else throw new HttpError(400, 'bad_channel', 'channel must be webpush, email or local.');
    await store.put(pk(sid), 'SUB#' + subId, { subId, role, lang: lng, createdAt: clock(), consentAt: clock(), consentVersion: CONSENT_VERSION, ttl: meta.ttl, ...item });
    await event(meta, { id: 'sub-' + subId, type: 'notification_subscribed', at: clock(), role, channel, outcome: item.status });
    let test = null;
    if (body.test === true) {
      // A test to an unconfirmed address would reach nobody: not attempted.
      test = item.status === 'active'
        ? await sendOnce(meta, 0, 'test', { subId, role, ...item }, { ...Advisory.message('test', msgData(meta), lng), sid, ver: 0, step: 'test', tag: 'kanpan-test' })
        : 'not_sent_until_confirmed';
    }
    return { subId, status: item.status, channel, ...(test ? { test } : {}) };
  }

  async function unsubscribe(sid, token, body = {}) {
    const { meta, role } = await service.loadAuthorized(sid, token);
    const s = await store.get(pk(sid), 'SUB#' + String(body.subId || ''));
    if (!s || (role !== 'rider' && s.role !== role)) throw new HttpError(404, 'not_found', 'No such subscription.');
    if (s.status !== 'revoked') await revokeSub(meta, s, role === 'rider' ? 'rider_removed' : 'contact_unsubscribed');
    return { subId: s.subId, status: 'revoked' };
  }

  async function acknowledge(sid, token, body = {}) {
    const { meta, role } = await service.loadAuthorized(sid, token);
    if (role === 'rider') throw new HttpError(403, 'contact_only', 'Only a contact can acknowledge an alert.');
    const escs = (await store.query(pk(sid), { prefix: 'ESC#' })).filter(e => !e.quiet);
    const target = body.ver != null ? escs.find(e => e.ver === Number(body.ver)) : escs[escs.length - 1];
    if (!target) throw new HttpError(409, 'nothing_to_acknowledge', 'There is no missed check-in to acknowledge.');
    const now = clock();
    try {
      await store.update(pk(sid), target.sk, { ackAt: now, ackRole: role }, { expect: { ackAt: null } });
    } catch (err) {
      ignoreConflict(err);
      const cur = await store.get(pk(sid), target.sk);
      return { ver: target.ver, ackAt: cur.ackAt, ackRole: cur.ackRole, duplicate: true };
    }
    await store.putEvent(sid, { sk: eventSk(now, 'A', `ack-${target.ver}`), type: 'contact_ack', at: now, ver: target.ver, role }, meta.ttl);
    log('info', 'contact_ack', { sid, ver: target.ver, role, afterMs: now - target.overdueAt });
    return { ver: target.ver, ackAt: now, ackRole: role };
  }

  async function viewed(sid, token, body = {}) {
    const { meta, role } = await service.loadAuthorized(sid, token);
    if (role === 'rider') return { recorded: false };
    const ver = Number(body.ver);
    if (!Number.isInteger(ver) || ver < 1) throw new HttpError(400, 'bad_ver', 'ver must be a deadline version.');
    const ok = await store.put(pk(sid), `V#${pad(ver)}#${role}`, { at: clock(), ttl: meta.ttl }, { ifAbsent: true });
    if (ok) await store.putEvent(sid, { sk: eventSk(clock(), 'N', `viewed-${ver}-${role}`), type: 'notification_viewed', at: clock(), ver, role }, meta.ttl);
    return { recorded: ok };
  }

  async function list(sid, token) {
    const { meta, role } = await service.loadAuthorized(sid, token);
    let subs = (await store.query(pk(sid), { prefix: 'SUB#' })).filter(s => role === 'rider' || s.role === role);
    // Confirmation is reconciled with the provider when a contact looks.
    if (role !== 'rider') subs = await Promise.all(subs.map(s => (s.status === 'pending_confirmation' ? refreshEmail(meta, s) : s)));
    return {
      subscriptions: subs.map(s => ({ subId: s.subId, role: s.role, channel: s.channel, status: s.status, createdAt: s.createdAt, confirmedAt: s.confirmedAt || null, ...(s.email && role !== 'rider' ? { email: s.email } : {}) })),
      ...(await timelineExtra(meta, role))
    };
  }

  function config() {
    return {
      webPush: channels.webpush ? { publicKey: channels.webpush.publicKey } : null,
      email: !!channels.email,
      local: !!channels.local,
      ackWindowMin: Math.round(C.ackWindowMs / 60000),
      consentVersion: CONSENT_VERSION
    };
  }

  return {
    hooks: { outboxItems, onNotify, onTimer, onRevoke, timelineExtra },
    subscribe, unsubscribe, acknowledge, viewed, list, config, _timerVer: timerVer
  };
}

// Development sink: records what would have been sent. Never sends anything.
export function createLocalSink({ max = 200, clock = () => Date.now() } = {}) {
  const outbox = [];
  return {
    name: 'local',
    outbox,
    async send(sub, message) {
      outbox.push({ at: clock(), to: { role: sub.role, channel: 'local', subId: sub.subId }, message });
      if (outbox.length > max) outbox.shift();
      return { status: 'accepted', providerId: 'local-' + outbox.length };
    }
  };
}
