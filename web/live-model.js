// Live mode model: the rider's offline outbox and both live views.
// Pure functions, no DOM, no network. Times are epoch ms.
//   clientNow  this device's clock (only used for "how long ago" on this device)
//   server*    times issued by Kanpan's server (the only clock that decides)
// The rider keeps at most one check-in waiting. Its key is fixed at the tap,
// so every retry is the same check-in to the server.
(function () {
  'use strict';
  const VERSION = 1;
  const BACKOFF_S = [2, 4, 8, 15, 30];
  const STALE_MS = 45000;

  function hhmm(ms, timeZone) {
    if (!Number.isFinite(ms)) return '—';
    return new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone });
  }
  function hhmmss(ms, timeZone) {
    if (!Number.isFinite(ms)) return '—';
    return new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone });
  }
  const minutes = ms => Math.round(ms / 60000);
  const after = ms => (ms < 60000 ? 'less than a minute' : `${minutes(ms)} min`);

  function newKey(randomValues) {
    const bytes = new Uint8Array(12);
    randomValues(bytes);
    return 'c' + Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  }

  function createLive(start, clientNow, api) {
    return {
      v: VERSION,
      api,
      session: {
        id: start.sessionId, riderToken: start.riderToken, contactToken: start.contactToken,
        riderLabel: start.riderLabel, contactLabel: start.contactLabel,
        intervalMin: start.intervalMin, expiresAt: start.expiresAt, startedAt: start.serverNow
      },
      pending: null,
      scheduled: start.scheduled ?? null,
      lastAck: null,
      server: { deadline: start.deadline, state: 'ok', endedAt: null, lastReceivedAt: null, fetchedAt: clientNow },
      offsetMs: start.serverNow - clientNow,
      shared: false
    };
  }

  const serverNow = (s, clientNow) => clientNow + (s.offsetMs || 0);
  const isWaiting = p => !!p && (p.state === 'queued' || p.state === 'sending' || p.state === 'unconfirmed');

  // A tap while one check-in is still waiting does nothing (same object back).
  function tapLive(s, clientNow, key) {
    if (!s || s.server.endedAt) return s;
    if (isWaiting(s.pending)) return s;
    return { ...s, pending: { key, tappedAt: clientNow, state: 'queued', attempts: 0, nextTryAt: 0, error: null } };
  }

  function beginSend(s, clientNow) {
    const p = s && s.pending;
    if (!p || !(p.state === 'queued' || p.state === 'unconfirmed') || clientNow < p.nextTryAt) return s;
    return { ...s, pending: { ...p, state: 'sending', attempts: p.attempts + 1 } };
  }

  function ackLive(s, res, clientNow) {
    if (!s || !res || !res.receipt) return s;
    const p = s.pending;
    const pending = p && p.key === res.receipt.key ? null : p;
    return {
      ...s,
      pending,
      lastAck: res.receipt,
      scheduled: res.scheduled ?? null,
      offsetMs: Number.isFinite(res.serverNow) ? res.serverNow - clientNow : s.offsetMs,
      server: { ...s.server, deadline: res.deadline, state: 'ok', lastReceivedAt: res.receipt.receivedAt, fetchedAt: clientNow }
    };
  }

  // kind: 'offline' (never left this phone), 'network' (may or may not have
  // arrived), 'rejected' (server said no; retrying will not help).
  function failLive(s, key, kind, clientNow, message) {
    const p = s && s.pending;
    if (!p || p.key !== key) return s;
    if (kind === 'offline') return { ...s, pending: { ...p, state: 'queued', attempts: Math.max(0, p.attempts - (p.state === 'sending' ? 1 : 0)), nextTryAt: 0 } };
    if (kind === 'rejected') return { ...s, pending: { ...p, state: 'rejected', error: message || 'Kanpan refused this check-in.' } };
    const wait = BACKOFF_S[Math.min(p.attempts, BACKOFF_S.length) - 1] || BACKOFF_S[0];
    return { ...s, pending: { ...p, state: 'unconfirmed', nextTryAt: clientNow + wait * 1000 } };
  }

  // Retry now, keeping the key. Used by the "Try again" button.
  const retryNow = s => (s && s.pending && s.pending.state === 'unconfirmed' ? { ...s, pending: { ...s.pending, nextTryAt: 0 } } : s);
  const dismissRejected = s => (s && s.pending && s.pending.state === 'rejected' ? { ...s, pending: null } : s);

  // A timeline request can start before a check-in lands and answer after it.
  // Never let that older answer move the deadline back; only "ended" sticks.
  function applyTimeline(s, tl, clientNow) {
    if (!s || !tl || !tl.session) return s;
    const ackAt = s.lastAck ? s.lastAck.receivedAt : -Infinity;
    const older = (tl.session.lastReceivedAt ?? -Infinity) < ackAt;
    const endedAt = tl.session.endedAt || s.server.endedAt || null;
    if (older) return { ...s, server: { ...s.server, endedAt, state: endedAt ? 'ended' : s.server.state } };
    return {
      ...s,
      offsetMs: tl.serverNow - clientNow,
      server: { deadline: tl.session.deadline, state: tl.state, endedAt, lastReceivedAt: tl.session.lastReceivedAt, fetchedAt: clientNow }
    };
  }

  // Reload during a send: we never assume it arrived.
  function resumeLive(s) {
    if (!s || !s.pending || s.pending.state !== 'sending') return s;
    return { ...s, pending: { ...s.pending, state: 'unconfirmed', nextTryAt: 0 } };
  }

  function serialize(s) { return s ? JSON.stringify(s) : null; }
  function parse(raw) {
    let s;
    try { s = JSON.parse(raw); } catch { return null; }
    if (!s || s.v !== VERSION || !s.session || typeof s.session.id !== 'string' || typeof s.session.riderToken !== 'string' || !s.server) return null;
    return resumeLive(s);
  }

  function riderLiveView(s, clientNow, { online = true, tz } = {}) {
    if (!s) return { kind: 'none' };
    const p = s.pending;
    const now = serverNow(s, clientNow);
    const due = s.server.deadline;
    const contact = s.session.contactLabel;
    const base = { now, nextDue: due, lastConfirmed: s.lastAck ? s.lastAck.receivedAt : null, contact, online };
    const tapped = p ? hhmm(p.tappedAt + (s.offsetMs || 0), tz) : '';
    if (s.server.endedAt) return { ...base, kind: 'ended', headline: 'Shift ended', detail: `Ended at ${hhmm(s.server.endedAt, tz)}. ${contact} can see that.`, button: 'Shift ended', busy: true };
    if (p && p.state === 'rejected') return { ...base, kind: 'failed', headline: 'Not accepted', detail: `${p.error} Your ${tapped} tap was not recorded.`, button: 'OK', busy: false };
    if (p && (p.state === 'sending' || (p.state === 'queued' && online))) {
      return { ...base, kind: 'sending', headline: 'Sending…', detail: `Not received yet. Your ${tapped} check-in is on its way.`, button: 'Sending…', busy: true };
    }
    if (p && p.state === 'queued') {
      return { ...base, kind: 'offline', headline: 'Not received yet', detail: `No signal. Keep this page open or reopen it when online to retry your ${tapped} check-in. Check for a receipt.`, button: 'Waiting for signal', busy: true };
    }
    if (p && p.state === 'unconfirmed') {
      const secs = Math.max(0, Math.ceil((p.nextTryAt - clientNow) / 1000));
      return { ...base, kind: 'failed', headline: 'Not confirmed', detail: `No reply from Kanpan, so your ${tapped} check-in may not have arrived. ${secs ? `Trying again in ${secs} s.` : 'Trying again.'} It won’t be counted twice.`, button: 'Try again now', busy: false };
    }
    if (now > due) {
      const recorded = s.server.state === 'overdue' ? ` Kanpan recorded the missed deadline.` : '';
      return { ...base, kind: 'due', headline: 'Check-in due', detail: `It was due at ${hhmm(due, tz)}.${recorded} Check in when you’re parked.`, button: 'Check in', busy: false };
    }
    if (!s.lastAck) {
      return { ...base, kind: 'received', headline: `Shift started ${hhmm(s.session.startedAt, tz)}`, detail: `${contact} can see your check-ins. First one due ${hhmm(due, tz)}.`, button: 'Check in', busy: false };
    }
    const late = s.lastAck.late ? ', late' : '';
    return { ...base, kind: 'received', headline: `Received ${hhmm(s.lastAck.receivedAt, tz)}${late}`, detail: `${contact} can see it. Next check-in due ${hhmm(due, tz)}.`, button: 'Check in', busy: false };
  }

  function describeLiveEvent(e, tl, tz) {
    const r = tl.session.riderLabel;
    if (e.type === 'started') return { title: 'Shift started', detail: `Check-ins every ${tl.session.intervalMin} min. First due ${hhmm(e.dueAt, tz)}.` };
    if (e.type === 'overdue') return { title: 'Check-in overdue', detail: `Nothing from ${r} reached Kanpan by ${hhmm(e.dueAt, tz)}. Recorded by Kanpan’s server.` };
    if (e.type === 'ended') return { title: 'Shift ended', detail: `${r} ended the shift.` };
    const phone = e.tappedAt != null ? ` The phone reported the tap at ${hhmm(e.tappedAt, tz)}.` : e.phoneClock === 'ahead' || e.phoneClock === 'behind' ? ' The phone’s clock looked wrong, so its tap time is not shown.' : '';
    if (e.late) return { title: 'Late check-in received', detail: `Reached Kanpan ${after(e.at - e.dueAt)} after the ${hhmm(e.dueAt, tz)} deadline.${phone}` };
    return { title: 'Check-in received', detail: phone.trim() || 'On time.' };
  }

  function contactLiveView(tl, { fetchedAt, clientNow, error, offsetMs = 0, tz } = {}) {
    if (!tl) {
      return { kind: 'unknown', headline: 'Can’t reach Kanpan', detail: error || 'Loading…', events: [], stale: true, freshness: error ? 'This device can’t reach Kanpan right now.' : 'Loading…' };
    }
    const r = tl.session.riderLabel;
    const now = clientNow + offsetMs;
    const ageMs = clientNow - fetchedAt;
    const stale = !!error || ageMs > STALE_MS;
    const freshness = stale
      ? `Last updated ${hhmmss(fetchedAt + offsetMs, tz)}. This device can’t reach Kanpan right now, so newer check-ins may not show.`
      : `Updated ${hhmmss(fetchedAt + offsetMs, tz)} from Kanpan.`;
    const events = tl.events.map(e => ({ ...e, time: hhmm(e.at, tz), ...describeLiveEvent(e, tl, tz) }));
    const lastReceived = [...tl.events].reverse().find(e => e.type === 'received');
    const base = { deadline: tl.session.deadline, latest: lastReceived ? lastReceived.at : null, rider: r, events, stale, freshness, now };
    if (tl.session.endedAt) return { ...base, kind: 'ended', headline: `Shift ended ${hhmm(tl.session.endedAt, tz)}`, detail: `${r} ended the shift. This link stops working later today.` };
    if (now > tl.session.deadline) {
      const since = lastReceived ? `since ${hhmm(lastReceived.at, tz)}` : 'since the shift started';
      return { ...base, kind: 'overdue', headline: 'Check-in overdue', detail: `No update received ${since}. It was due at ${hhmm(tl.session.deadline, tz)}.` };
    }
    if (lastReceived && lastReceived.late) {
      return { ...base, kind: 'late', headline: `Checked in ${hhmm(lastReceived.at, tz)}`, detail: `Arrived ${after(lastReceived.at - lastReceived.dueAt)} after the ${hhmm(lastReceived.dueAt, tz)} deadline. Next due ${hhmm(tl.session.deadline, tz)}.` };
    }
    if (!lastReceived) return { ...base, kind: 'ok', headline: 'Shift started', detail: `First check-in due ${hhmm(tl.session.deadline, tz)}.` };
    return { ...base, kind: 'ok', headline: `Checked in ${hhmm(lastReceived.at, tz)}`, detail: `Next check-in due ${hhmm(tl.session.deadline, tz)}.` };
  }

  // The share link carries the contact token in the URL fragment, which
  // browsers never send to a server.
  function contactLink(origin, s) { return `${origin}#/watch/${s.session.id}.${s.session.contactToken}`; }
  function parseWatch(hash) {
    const m = /^#\/watch\/([A-Za-z0-9_-]{16,32})\.([A-Za-z0-9_-]{16,128})$/.exec(hash || '');
    return m ? { id: m[1], token: m[2] } : null;
  }

  const api = { VERSION, BACKOFF_S, STALE_MS, hhmm, hhmmss, newKey, createLive, tapLive, beginSend, ackLive, failLive, retryNow, dismissRejected, applyTimeline, resumeLive, serialize, parse, riderLiveView, contactLiveView, contactLink, parseWatch, serverNow, isWaiting };
  if (typeof module !== 'undefined') module.exports = api;
  else window.kanpanLive = api;
})();
