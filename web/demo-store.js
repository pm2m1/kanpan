// Local demo adapter. It stands in for a deadline service so both views can be
// shown in one browser. Nothing leaves this browser and no message is sent.
// A real adapter would replace `transport` (see docs/aws-adapter.md) and the
// contact view would read the server timeline over the network.
(function () {
  'use strict';
  const model = window.kanpanCheckin;
  const KEY = 'kanpan.demo.v1';
  const LATENCY_MS = 900; // simulated round trip, so "Sending…" is visible

  const storage = {
    read() { try { return localStorage.getItem(KEY); } catch { return null; } },
    write(v) { try { v === null ? localStorage.removeItem(KEY) : localStorage.setItem(KEY, v); } catch { /* private mode: session still works in memory */ } }
  };

  let state = model.parse(storage.read());
  const listeners = new Set();
  const inflight = new Map();

  // The demo transport: after a delay, ask the model to accept the check-in.
  // The model, not the UI, decides whether that produced a receipt.
  const transport = {
    send(sessionId, key, done) {
      const id = sessionId + '|' + key;
      if (inflight.has(id)) return;
      inflight.set(id, setTimeout(() => { inflight.delete(id); done(sessionId, key); }, LATENCY_MS));
    },
    cancelAll() { inflight.forEach(clearTimeout); inflight.clear(); }
  };

  function emit() { listeners.forEach(fn => fn(state)); }
  function commit(next) {
    if (next === state) return false;
    state = next;
    storage.write(model.serialize(state));
    const p = state && state.device.pending;
    if (p && p.state === 'sending') {
      transport.send(state.id, p.key, (sid, key) => commit(model.deliver(state, sid, key)));
    }
    emit();
    return true;
  }

  window.addEventListener('storage', e => {
    if (e.key !== KEY) return;
    state = e.newValue ? model.parse(e.newValue, { resumed: false }) : null;
    emit();
  });

  const newId = () => 'demo-' + Math.random().toString(36).slice(2, 8);

  window.kanpanStore = {
    get: () => state,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    start() { transport.cancelAll(); return commit(model.createSession(newId())); },
    end() { transport.cancelAll(); state = null; storage.write(null); emit(); },
    tap: () => commit(model.tap(state)),
    retry: () => commit(model.retry(state)),
    setNetwork: n => commit(model.setNetwork(state, n)),
    advance: min => commit(model.advance(state, min * 60)),
    loseNextReply: on => commit(model.setLoseNextReply(state, on)),
    latency: LATENCY_MS
  };
})();
