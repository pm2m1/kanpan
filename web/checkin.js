// Kanpan check-in demo model. Pure functions, no DOM, no timers.
// Two sides live in one state object so the local demo can show both:
//   device  what the rider's phone knows (its own taps, the last confirmation)
//   server  what the deadline tracker knows (what reached it, what is overdue)
// The contact view must only ever read `server`.
// Times are demo-clock seconds after midnight. Fixtures only: no real people,
// no location, no motion data.
(function () {
  'use strict';
  const VERSION = 1;
  const MIN = 60;
  const DEMO = Object.freeze({
    rider: 'Arjun',
    contact: 'Meera',
    intervalMin: 30,
    shiftStart: 4 * 3600 + 30 * MIN, // 04:30
    lastCheckIn: 4 * 3600 + 50 * MIN, // 04:50
    clock: 5 * 3600 + 10 * MIN // 05:10
  });

  const pad = n => String(n).padStart(2, '0');
  function hhmm(sec) {
    const m = Math.floor(sec / MIN);
    return pad(Math.floor(m / 60) % 24) + ':' + pad(m % 60);
  }
  const interval = s => s.intervalMin * MIN;

  function createSession(id, overrides) {
    const d = { ...DEMO, ...overrides };
    const first = { key: id + '-0', tappedAt: d.lastCheckIn, receivedAt: d.lastCheckIn };
    const every = d.intervalMin * MIN;
    return {
      v: VERSION,
      id,
      rider: d.rider,
      contact: d.contact,
      intervalMin: d.intervalMin,
      now: d.clock,
      network: 'online',
      loseNextReply: false,
      counter: 0,
      device: { pending: null, lastAck: first, deadline: first.receivedAt + every },
      server: {
        deadline: first.receivedAt + every,
        overdueFor: null,
        receivedKeys: [first.key],
        events: [
          { n: 1, type: 'started', at: d.shiftStart, dueAt: d.shiftStart + every },
          { n: 2, type: 'received', at: first.receivedAt, key: first.key, tappedAt: first.tappedAt, late: false, dueAt: d.shiftStart + every }
        ]
      }
    };
  }

  const withPending = (s, pending) => ({ ...s, device: { ...s.device, pending } });

  // A tap creates at most one outstanding check-in. Repeated taps while one is
  // sending or waiting return the same state object, so callers can tell.
  function tap(s) {
    if (!s) return s;
    const p = s.device.pending;
    if (p && (p.state === 'sending' || p.state === 'queued')) return s;
    if (p && p.state === 'failed') return retry(s);
    const counter = s.counter + 1;
    const online = s.network === 'online';
    return {
      ...withPending(s, {
        key: s.id + '-' + counter,
        tappedAt: s.now,
        state: online ? 'sending' : 'queued',
        attempts: online ? 1 : 0,
        reason: null
      }),
      counter
    };
  }

  // Retry reuses the same key. The server ignores a key it has already seen.
  function retry(s) {
    const p = s && s.device.pending;
    if (!p || p.state !== 'failed') return s;
    const online = s.network === 'online';
    return withPending(s, { ...p, state: online ? 'sending' : 'queued', attempts: p.attempts + (online ? 1 : 0), reason: null });
  }

  // The adapter calls this when a send completes. It is the only path to a receipt.
  function deliver(s, sessionId, key) {
    if (!s || s.id !== sessionId) return s;
    const p = s.device.pending;
    if (!p || p.key !== key || p.state !== 'sending' || s.network !== 'online') return s;
    let server = s.server;
    let receipt;
    if (server.receivedKeys.includes(key)) {
      const ev = server.events.find(e => e.type === 'received' && e.key === key);
      receipt = { key, tappedAt: ev.tappedAt, receivedAt: ev.at };
    } else {
      const late = s.now > server.deadline;
      // Race: a late receipt can reach the server before the deadline worker
      // has run. Record the missed deadline first, once, so the history is the
      // same whichever arrives first.
      server = recordOverdue(server, s.now);
      receipt = { key, tappedAt: p.tappedAt, receivedAt: s.now };
      const last = server.events[server.events.length - 1];
      server = {
        ...server,
        deadline: s.now + interval(s),
        receivedKeys: [...server.receivedKeys, key],
        events: [...server.events, {
          n: last.n + 1, type: 'received', at: s.now, key, tappedAt: p.tappedAt, late, dueAt: server.deadline
        }]
      };
    }
    if (s.loseNextReply) {
      // The server has it, but the phone never hears back.
      return { ...withPending({ ...s, server }, { ...p, state: 'failed', reason: 'no-reply' }), loseNextReply: false };
    }
    return { ...s, server, device: { pending: null, lastAck: receipt, deadline: receipt.receivedAt + interval(s) } };
  }

  function setNetwork(s, network) {
    if (!s || s.network === network || !['online', 'offline'].includes(network)) return s;
    const p = s.device.pending;
    let pending = p;
    if (network === 'offline' && p && p.state === 'sending') pending = { ...p, state: 'queued' };
    if (network === 'online' && p && p.state === 'queued') pending = { ...p, state: 'sending', attempts: p.attempts + 1 };
    return { ...withPending(s, pending), network };
  }

  // Only the server can declare a check-in overdue, and only once per deadline.
  // Idempotent: at most one overdue event per deadline, whoever calls first.
  function recordOverdue(server, now) {
    if (!(now > server.deadline) || server.overdueFor === server.deadline) return server;
    const last = server.events[server.events.length - 1];
    return {
      ...server,
      overdueFor: server.deadline,
      events: [...server.events, { n: last.n + 1, type: 'overdue', at: server.deadline, dueAt: server.deadline }]
    };
  }

  function advance(s, seconds) {
    if (!s || !(seconds > 0)) return s;
    const now = s.now + seconds;
    return { ...s, now, server: recordOverdue(s.server, now) };
  }

  const setLoseNextReply = (s, on) => (s ? { ...s, loseNextReply: !!on } : s);

  // Persistence. Only these fields are stored. A send that was in flight when
  // the page closed is never assumed to have arrived.
  function serialize(s) {
    if (!s) return null;
    const { v, id, rider, contact, intervalMin, now, network, loseNextReply, counter, device, server } = s;
    return JSON.stringify({ v, id, rider, contact, intervalMin, now, network, loseNextReply, counter, device, server });
  }

  function parse(raw, { resumed = true } = {}) {
    let s;
    try { s = JSON.parse(raw); } catch { return null; }
    if (!s || s.v !== VERSION || typeof s.id !== 'string' || !Number.isFinite(s.now) ||
        !s.device || !s.server || !Array.isArray(s.server.events) || !Array.isArray(s.server.receivedKeys)) return null;
    const p = s.device.pending;
    if (resumed && p && p.state === 'sending') {
      s = withPending(s, { ...p, state: 'failed', reason: 'interrupted' });
    }
    return s;
  }

  // What the rider sees. Uses only device state.
  function riderView(s) {
    const p = s.device.pending;
    const ack = s.device.lastAck;
    const due = s.device.deadline;
    const base = { now: s.now, lastConfirmed: ack.receivedAt, nextDue: due, contact: s.contact, network: s.network, pending: p };
    const tapped = p ? hhmm(p.tappedAt) : '';
    if (p && p.state === 'sending') {
      return { ...base, kind: 'sending', received: false, headline: 'Sending…', detail: `Not received yet. Your ${tapped} check-in is on its way.`, button: 'Sending…', busy: true };
    }
    if (p && p.state === 'queued') {
      return { ...base, kind: 'offline', received: false, headline: 'Not received yet', detail: `No signal. Your ${tapped} check-in is saved on this phone and sends when signal returns, while Kanpan stays open.`, button: 'Waiting for signal', busy: true };
    }
    if (p && p.state === 'failed') {
      const why = p.reason === 'interrupted' ? 'Kanpan closed before a reply came' : 'No reply came back';
      return { ...base, kind: 'failed', received: false, headline: 'Not confirmed', detail: `${why}, so your ${tapped} check-in may not have arrived. Try again. It won't be counted twice.`, button: 'Try again', busy: false };
    }
    if (s.now > due) {
      return { ...base, kind: 'due', received: false, headline: 'Check-in due', detail: `It was due at ${hhmm(due)}. Last received ${hhmm(ack.receivedAt)}.`, button: 'Check in', busy: false };
    }
    return { ...base, kind: 'received', received: true, headline: `Received ${hhmm(ack.receivedAt)}`, detail: `${s.contact} can see it. Next check-in due ${hhmm(due)}.`, button: 'Check in', busy: false };
  }

  function describeEvent(e, s) {
    if (e.type === 'started') return { title: 'Check-ins started', detail: `Every ${s.intervalMin} min. First due ${hhmm(e.dueAt)}.` };
    if (e.type === 'overdue') return { title: 'Check-in overdue', detail: `No update received by ${hhmm(e.dueAt)}.` };
    if (e.late) {
      const mins = Math.round((e.at - e.dueAt) / MIN);
      return { title: 'Late check-in received', detail: `Reached Kanpan ${mins} min after the ${hhmm(e.dueAt)} deadline. The phone recorded the tap at ${hhmm(e.tappedAt)}.` };
    }
    return { title: 'Check-in received', detail: e.tappedAt !== e.at ? `The phone recorded the tap at ${hhmm(e.tappedAt)}.` : 'On time.' };
  }

  // What the trusted contact sees. Uses only server state: never the device.
  function contactView(s) {
    const sv = s.server;
    const lastReceived = [...sv.events].reverse().find(e => e.type === 'received');
    const events = sv.events.map(e => ({ ...e, time: hhmm(e.at), ...describeEvent(e, s) }));
    const base = { now: s.now, deadline: sv.deadline, latest: lastReceived.at, rider: s.rider, events };
    if (s.now > sv.deadline) {
      return { ...base, kind: 'overdue', headline: 'Check-in overdue', detail: `No update received since ${hhmm(lastReceived.at)}. It was due at ${hhmm(sv.deadline)}.` };
    }
    if (lastReceived.late) {
      const mins = Math.round((lastReceived.at - lastReceived.dueAt) / MIN);
      return { ...base, kind: 'late', headline: `Checked in ${hhmm(lastReceived.at)}`, detail: `Arrived ${mins} min after the ${hhmm(lastReceived.dueAt)} deadline. Next due ${hhmm(sv.deadline)}.` };
    }
    return { ...base, kind: 'ok', headline: `Checked in ${hhmm(lastReceived.at)}`, detail: `Next check-in due ${hhmm(sv.deadline)}.` };
  }

  // Replays a scripted morning for the public page. It drives the same model,
  // so the illustration cannot disagree with the app.
  function replay(script, until, id) {
    let s = createSession(id || 'replay');
    for (const step of script) {
      if (step.at > until) break;
      if (step.at > s.now) s = advance(s, step.at - s.now);
      if (step.do === 'offline' || step.do === 'online') s = setNetwork(s, step.do);
      if (step.do === 'tap') s = tap(s);
      const p = s.device.pending;
      if (p && p.state === 'sending') s = deliver(s, s.id, p.key);
    }
    if (until > s.now) s = advance(s, until - s.now);
    return s;
  }

  const api = { VERSION, DEMO, hhmm, createSession, tap, retry, deliver, setNetwork, advance, setLoseNextReply, serialize, parse, riderView, contactView, replay };
  if (typeof module !== 'undefined') module.exports = api;
  else window.kanpanCheckin = api;
})();
