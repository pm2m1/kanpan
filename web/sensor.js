// Kanpan sensor engine: one interface for three kinds of source.
//
//   phone      DeviceMotion events from this device (real)
//   replay     a recorded trace played back (real data, not live)
//   synthetic  generated signals (never real)
//
// The source kind is fixed when the engine is created and is reported with
// every reading. The engine never substitutes one kind for another: if the
// phone sensor is unavailable, it says so and produces nothing.
//
// Lifecycle states:
//   idle → requesting → starting → running ⇄ stalled
//                                  running → suspended (page hidden) → running
//   unsupported | insecure | denied | stopped
// "stalled" means no sample for `stallMs` while the page is visible: the
// browser or OS stopped delivering motion. Monitoring is then *not running*
// and the UI must say so.
//
// Memory is bounded: a fixed-size ring buffer per axis (Float64Array).
(function () {
  'use strict';

  function createRing(capacity) {
    const t = new Float64Array(capacity), x = new Float64Array(capacity), y = new Float64Array(capacity), z = new Float64Array(capacity);
    let head = 0, size = 0;
    return {
      capacity,
      push(s) { t[head] = s.t; x[head] = s.x; y[head] = s.y; z[head] = s.z; head = (head + 1) % capacity; if (size < capacity) size++; },
      get size() { return size; },
      // Samples with t > since, oldest first, as plain objects.
      since(sinceT = -Infinity) {
        const out = [];
        for (let i = 0; i < size; i++) {
          const k = (head - size + i + capacity) % capacity;
          if (t[k] > sinceT) out.push({ t: t[k], x: x[k], y: y[k], z: z[k] });
        }
        return out;
      },
      last() { if (!size) return null; const k = (head - 1 + capacity) % capacity; return { t: t[k], x: x[k], y: y[k], z: z[k] }; },
      clear() { head = 0; size = 0; }
    };
  }

  // Rolling timing statistics, updated per sample in O(1) except the
  // percentile, which is computed over a bounded recent list on demand.
  function createTiming(keep = 512) {
    const dts = new Float64Array(keep);
    let n = 0, i = 0, lastT = null, gaps = 0, invalid = 0, nonMonotonic = 0, received = 0;
    return {
      sample(t) {
        received++;
        if (lastT != null) {
          const dt = t - lastT;
          if (dt <= 0) { nonMonotonic++; return false; }
          dts[i] = dt; i = (i + 1) % keep; if (n < keep) n++;
          if (dt > 100) gaps++;
        }
        lastT = t;
        return true;
      },
      invalid() { invalid++; },
      breakStream() { lastT = null; },
      snapshot() {
        const arr = Array.from(dts.slice(0, n)).sort((a, b) => a - b);
        const q = p => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(p * (arr.length - 1)))] : NaN);
        const mean = arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : NaN;
        const sd = arr.length > 1 ? Math.sqrt(arr.reduce((a, b) => a + (b - mean) ** 2, 0) / (arr.length - 1)) : NaN;
        const med = q(0.5);
        return { received, invalid, nonMonotonic, gaps, rateHz: med > 0 ? 1000 / med : 0, dtMedianMs: med, dtP95Ms: q(0.95), jitterMs: sd };
      },
      reset() { n = 0; i = 0; lastT = null; gaps = 0; invalid = 0; nonMonotonic = 0; received = 0; }
    };
  }

  // Valid acceleration from a DeviceMotionEvent. Prefers the
  // gravity-including reading (more widely available); the DSP removes
  // gravity by detrending, so either is fine. Returns null for unusable events.
  function readMotion(ev) {
    const g = ev && ev.accelerationIncludingGravity;
    const a = ev && ev.acceleration;
    const pick = g && [g.x, g.y, g.z].every(Number.isFinite) ? { v: g, kind: 'including_gravity' } : a && [a.x, a.y, a.z].every(Number.isFinite) ? { v: a, kind: 'linear' } : null;
    if (!pick) return null;
    const { x, y, z } = pick.v;
    // Reject physically implausible values (> 20 g): corrupted events.
    if (Math.abs(x) > 196 || Math.abs(y) > 196 || Math.abs(z) > 196) return null;
    return { x, y, z, kind: pick.kind, intervalMs: Number.isFinite(ev.interval) ? ev.interval : null };
  }

  // Capabilities that matter for honest monitoring on this browser.
  function detect(win = typeof window !== 'undefined' ? window : {}) {
    const nav = win.navigator || {};
    return {
      secure: !!win.isSecureContext,
      deviceMotion: typeof win.DeviceMotionEvent !== 'undefined',
      needsPermission: !!(win.DeviceMotionEvent && typeof win.DeviceMotionEvent.requestPermission === 'function'),
      wakeLock: !!(nav.wakeLock && typeof nav.wakeLock.request === 'function'),
      vibrate: typeof nav.vibrate === 'function',
      battery: typeof nav.getBattery === 'function',
      // Mobile browsers stop devicemotion when the page is hidden or the
      // screen is off. There is no supported background sensing on the web.
      backgroundSensing: false
    };
  }

  // The engine. `deps` makes every browser facility injectable for tests.
  function createSensorEngine({ source = 'phone', capacity = 2048, stallMs = 1500, deps = {} } = {}) {
    if (!['phone', 'replay', 'synthetic'].includes(source)) throw new Error('unknown source ' + source);
    const win = deps.window || (typeof window !== 'undefined' ? window : {});
    const doc = deps.document || (typeof document !== 'undefined' ? document : { hidden: false, addEventListener() {}, removeEventListener() {} });
    const now = deps.now || (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    const setTimer = deps.setInterval || ((f, ms) => setInterval(f, ms));
    const clearTimer = deps.clearInterval || (id => clearInterval(id));
    const ring = createRing(capacity);
    const timing = createTiming();
    const listeners = new Set();
    let state = 'idle', reason = null, since = now(), lastSampleAt = null, watchdog = null, onMotion = null, onVis = null;
    let wake = { supported: !!(win.navigator && win.navigator.wakeLock), held: false, error: null };
    let wakeSentinel = null;
    let accelKind = null;
    const interruptions = [];

    function emit(type, detail) { for (const l of listeners) { try { l({ type, ...detail }); } catch (e) { /* listener errors never stop sensing */ } } }
    function setState(next, why = null) {
      if (next === state && why === reason) return;
      const prev = state;
      state = next; reason = why; since = now();
      if ((next === 'stalled' || next === 'suspended') && prev === 'running') interruptions.push({ at: since, state: next, reason: why });
      emit('state', { state, reason, prev });
    }

    async function acquireWakeLock() {
      if (!wake.supported || doc.hidden) return;
      try {
        wakeSentinel = await win.navigator.wakeLock.request('screen');
        wake = { ...wake, held: true, error: null };
        if (wakeSentinel && wakeSentinel.addEventListener) wakeSentinel.addEventListener('release', () => { wake = { ...wake, held: false }; emit('wake', { wake }); });
      } catch (err) {
        wake = { ...wake, held: false, error: (err && err.name) || 'error' };
      }
      emit('wake', { wake });
    }
    function releaseWakeLock() {
      try { if (wakeSentinel && wakeSentinel.release) wakeSentinel.release(); } catch (e) { /* ignore */ }
      wakeSentinel = null; wake = { ...wake, held: false };
    }

    function accept(t, x, y, z) {
      if (![t, x, y, z].every(Number.isFinite)) { timing.invalid(); return; }
      if (!timing.sample(t)) return;
      ring.push({ t, x, y, z });
      lastSampleAt = now();
      if (state === 'starting' || state === 'stalled') setState('running');
      emit('sample', { t, x, y, z });
    }

    function watch() {
      if (state !== 'running' && state !== 'starting') return;
      if (doc.hidden) return;
      const quiet = now() - (lastSampleAt ?? since);
      if (quiet > stallMs) {
        timing.breakStream();
        setState('stalled', lastSampleAt == null ? 'no_samples_arrived' : 'samples_stopped');
      }
    }

    async function start({ wakeLock = true } = {}) {
      if (source !== 'phone') { setState('starting'); watchdog = setTimer(watch, 500); return true; }
      const cap = detect(win);
      if (!cap.secure) { setState('insecure', 'needs_https'); return false; }
      if (!cap.deviceMotion) { setState('unsupported', 'no_devicemotion'); return false; }
      setState('requesting');
      if (cap.needsPermission) {
        try {
          const answer = await win.DeviceMotionEvent.requestPermission();
          if (answer !== 'granted') { setState('denied', 'permission_' + answer); return false; }
        } catch (err) { setState('denied', 'permission_error'); return false; }
      }
      setState('starting');
      onMotion = ev => {
        const r = readMotion(ev);
        if (!r) { timing.invalid(); return; }
        accelKind = r.kind;
        accept(ev.timeStamp, r.x, r.y, r.z);
      };
      win.addEventListener('devicemotion', onMotion);
      onVis = () => {
        if (doc.hidden) { timing.breakStream(); setState('suspended', 'page_hidden'); releaseWakeLock(); }
        else { setState('starting', 'resumed'); lastSampleAt = null; since = now(); if (wakeLock) acquireWakeLock(); }
      };
      doc.addEventListener('visibilitychange', onVis);
      watchdog = setTimer(watch, 500);
      if (wakeLock) acquireWakeLock();
      return true;
    }

    // For replay and synthetic sources: feed samples directly (labelled by
    // the engine's fixed source kind, never as phone data).
    function feed(samples) {
      if (source === 'phone') throw new Error('phone engines only accept real device events');
      for (const s of samples) accept(s.t, s.x, s.y, s.z);
    }

    function stop(why = 'stopped_by_user') {
      if (onMotion) win.removeEventListener('devicemotion', onMotion);
      if (onVis) doc.removeEventListener('visibilitychange', onVis);
      onMotion = null; onVis = null;
      if (watchdog != null) clearTimer(watchdog);
      watchdog = null;
      releaseWakeLock();
      setState('stopped', why);
    }

    return {
      source,
      start, stop, feed,
      on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      samples: sinceT => ring.since(sinceT),
      last: () => ring.last(),
      tick: watch,
      get state() { return state; },
      get reason() { return reason; },
      get since() { return since; },
      get running() { return state === 'running'; },
      // Explicit status object for the UI: what is true right now.
      status() {
        return {
          source, state, reason, since, monitoring: state === 'running',
          lastSampleAt, accelKind, wake: { ...wake }, timing: timing.snapshot(),
          buffered: ring.size, capacity: ring.capacity, interruptions: interruptions.slice(-20)
        };
      }
    };
  }

  // Replays a recorded trace at real-time speed (or faster) through an engine.
  function createReplay(engine, samples, { speed = 1, setTimeout: st = setTimeout, clearTimeout: ct = clearTimeout, chunkMs = 100 } = {}) {
    if (engine.source === 'phone') throw new Error('replay needs a replay or synthetic engine, never a phone engine');
    let i = 0, timer = null, t0 = null;
    const startClock = Date.now();
    function step() {
      if (i >= samples.length) { engine.stop('replay_finished'); return; }
      if (t0 == null) t0 = samples[0].t;
      const until = t0 + (Date.now() - startClock) * speed + chunkMs * speed;
      const chunk = [];
      while (i < samples.length && samples[i].t <= until) chunk.push(samples[i++]);
      engine.feed(chunk);
      timer = st(step, chunkMs);
    }
    return { start() { engine.start(); step(); }, stop() { ct(timer); engine.stop('replay_stopped'); }, get position() { return i / Math.max(1, samples.length); } };
  }

  const api = { createRing, createTiming, readMotion, detect, createSensorEngine, createReplay };
  if (typeof module !== 'undefined') module.exports = api;
  else window.kanpanSensor = api;
})();
