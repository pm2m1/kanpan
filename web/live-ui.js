// Live mode screens: a real rider on one device, a real contact on another,
// with deadlines kept by the Kanpan service (AWS, or the local test server).
// Nothing here is simulated. The demo routes (#/rider, #/contact) are separate.
(function () {
  'use strict';
  const L = window.kanpanLive;
  const K = window.kanpanKnock;
  const $ = (sel, root = document) => root.querySelector(sel);
  const STORE_KEY = 'kanpan.live.v1';
  const TIMEOUT_MS = 8000;
  const RIDER_POLL_MS = 20000;
  const WATCH_POLL_MS = 10000;
  const config = () => window.KANPAN_CONFIG || {};
  const apiBase = () => String(config().api || '').replace(/\/+$/, '');
  const online = () => navigator.onLine !== false;
  const ICON = { received: 'i-received', ok: 'i-received', late: 'i-received', sending: 'i-sending', offline: 'i-waiting', failed: 'i-failed', due: 'i-due', overdue: 'i-due', ended: 'i-sending', unknown: 'i-waiting' };

  // ---------- network ----------
  async function call(method, path, { token, body } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(apiBase() + path, {
        method,
        headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: 'Bearer ' + token } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
        cache: 'no-store',
        referrerPolicy: 'no-referrer'
      });
      let data = null;
      try { data = await res.json(); } catch { /* empty */ }
      return { ok: res.ok, status: res.status, data };
    } catch (err) {
      return { ok: false, status: 0, network: true, error: err && err.name === 'AbortError' ? 'timeout' : 'network' };
    } finally {
      clearTimeout(timer);
    }
  }

  // ---------- rider ----------
  let state = null;
  const load = () => { try { return L.parse(localStorage.getItem(STORE_KEY)); } catch { return null; } };
  function save() { try { state ? localStorage.setItem(STORE_KEY, L.serialize(state)) : localStorage.removeItem(STORE_KEY); } catch { /* private mode: memory only */ } }
  function set(next) { if (next === state) return false; state = next; save(); renderRider(); return true; }

  let flushing = false;
  let retryTimer = null;
  async function flush() {
    if (flushing || !state || !state.pending) return;
    const p = state.pending;
    if (!(p.state === 'queued' || p.state === 'unconfirmed')) return;
    if (!online()) { set(L.failLive(state, p.key, 'offline', Date.now())); return; }
    if (Date.now() < p.nextTryAt) { schedule(p.nextTryAt - Date.now()); return; }
    flushing = true;
    set(L.beginSend(state, Date.now()));
    const key = state.pending.key;
    const res = await call('POST', `/sessions/${state.session.id}/checkins`, { token: state.session.riderToken, body: { key, tappedAt: state.pending.tappedAt } });
    flushing = false;
    if (!state || !state.pending || state.pending.key !== key) return;
    if (res.ok && res.data && res.data.receipt) {
      set(L.ackLive(state, res.data, Date.now()));
      buzz([40, 60, 40]);
    } else if (res.network || res.status >= 500 || res.status === 429) {
      set(L.failLive(state, key, online() ? 'network' : 'offline', Date.now()));
      if (state.pending && state.pending.state === 'unconfirmed') schedule(state.pending.nextTryAt - Date.now());
    } else {
      const msg = (res.data && res.data.message) || `Kanpan answered ${res.status}.`;
      set(L.failLive(state, key, 'rejected', Date.now(), msg));
      if (res.status === 409 || res.status === 410) refreshRider();
    }
  }
  function schedule(ms) { clearTimeout(retryTimer); retryTimer = setTimeout(flush, Math.max(250, ms)); }

  async function refreshRider() {
    if (!state || !online()) return;
    const sessionId = state.session.id;
    const res = await call('GET', `/sessions/${sessionId}`, { token: state.session.riderToken });
    if (!state || state.session.id !== sessionId) return;
    if (res.ok) set(L.applyTimeline(state, res.data, Date.now()));
    else if (res.status === 404 || res.status === 410) {
      riderNote(res.status === 410 ? 'This shift has expired. Start a new one.' : 'Kanpan no longer has this shift.');
    }
  }

  function tap() {
    if (!state) return;
    const before = state;
    const next = L.tapLive(state, Date.now(), L.newKey(b => crypto.getRandomValues(b)));
    if (next === before) {
      const v = L.riderLiveView(state, Date.now(), { online: online() });
      riderNote(v.kind === 'offline' ? 'Already saved. It sends when signal returns.' : v.kind === 'failed' ? 'Retrying the same check-in.' : 'Already sending. One check-in is enough.');
      if (state.pending && state.pending.state === 'unconfirmed') set(L.retryNow(state));
      flush();
      return;
    }
    set(next);
    riderNote('');
    flush();
  }

  function riderNote(text) { const n = $('[data-l-note]'); if (n) n.textContent = text; }
  function buzz(pattern) { try { if (navigator.vibrate) navigator.vibrate(pattern); } catch { /* unsupported */ } }

  function renderRider() {
    const root = $('[data-view="live"]');
    if (!root) return;
    const hasApi = !!apiBase();
    $('[data-l-when="noapi"]', root).hidden = hasApi;
    $('[data-l-when="setup"]', root).hidden = !hasApi || !!state;
    $('[data-l-when="session"]', root).hidden = !hasApi || !state;
    if (!state || !hasApi) return;
    const now = Date.now();
    const v = L.riderLiveView(state, now, { online: online() });
    const warning = $('[data-l-warning]', root);
    warning.hidden = state.scheduled === true || !!state.server.endedAt;
    warning.textContent = warning.hidden ? '' : 'Automatic deadline tracking unconfirmed. Your contact should open the link to refresh the timeline.';
    const g = $('[data-l-glance]', root);
    g.dataset.kind = v.kind;
    $('use', g).setAttribute('href', '#' + (ICON[v.kind] || 'i-sending'));
    $('[data-l-head]', g).textContent = v.headline;
    $('[data-l-detail]', g).textContent = v.detail;
    $('[data-l-due]', root).textContent = L.hhmm(v.nextDue);
    const mins = Math.round((v.nextDue - v.now) / 60000);
    $('[data-l-in]', root).textContent = state.server.endedAt ? '' : mins > 0 ? `in ${mins} min` : mins === 0 ? 'now' : `${-mins} min ago`;
    $('[data-l-last]', root).textContent = v.lastConfirmed ? L.hhmm(v.lastConfirmed) : '—';
    $('[data-l-contact]', root).textContent = state.session.contactLabel;
    $('[data-l-net]', root).textContent = online() ? 'online' : 'offline';
    const btn = $('[data-l-act="tap"]', root);
    btn.textContent = v.button;
    btn.dataset.kind = v.kind;
    if (v.busy) btn.setAttribute('aria-disabled', 'true'); else btn.removeAttribute('aria-disabled');
    const link = L.contactLink(location.origin + location.pathname, state);
    $('[data-l-link]', root).value = link;
    $('[data-l-share]', root).hidden = !navigator.share;
    const box = $('[data-l-sharebox]', root);
    if (box.dataset.shared !== String(state.shared)) { box.open = !state.shared; box.dataset.shared = String(state.shared); }
  }

  async function startShift(form) {
    const btn = $('[data-l-act="start"]');
    const status = $('[data-l-start-status]');
    const fd = new FormData(form);
    btn.setAttribute('aria-disabled', 'true');
    status.textContent = 'Starting…';
    const res = await call('POST', '/sessions', { body: { riderLabel: fd.get('rider') || '', contactLabel: fd.get('contact') || '', intervalMin: Number(fd.get('interval')) } });
    btn.removeAttribute('aria-disabled');
    if (!res.ok) {
      status.textContent = res.network ? 'Couldn’t reach Kanpan. Check your connection and try again. The start could not be confirmed.' : (res.data && res.data.message) || `Kanpan answered ${res.status}.`;
      return;
    }
    status.textContent = '';
    state = L.createLive(res.data, Date.now(), apiBase());
    save();
    renderRider();
    window.scrollTo(0, 0);
    const h = $('[data-view="live"] [data-l-when="session"] h1');
    if (h) h.focus({ preventScroll: true });
  }

  async function endShift() {
    if (!state) return;
    if (!confirm(`End this shift? ${state.session.contactLabel} will see that it ended, and this phone will forget it.`)) return;
    const res = await call('POST', `/sessions/${state.session.id}/end`, { token: state.session.riderToken });
    if (!res.ok && res.status !== 404 && res.status !== 410) {
      riderNote(res.network ? 'Couldn’t reach Kanpan to end the shift. Try again when you have signal.' : (res.data && res.data.message) || 'Couldn’t end the shift.');
      return;
    }
    glove.stop();
    $('[data-glove-toggle]').checked = false;
    state = null;
    save();
    renderRider();
  }

  // Glove preview cannot send or queue a check-in. Only the rider button can.
  const glove = (function () {
    let detector = null, onMotion = null, ticket = 0;
    const ui = () => $('[data-glove]');
    const STATUS = {
      'warming-up': 'Getting ready…',
      listening: 'Listening. Hold still and knock three times on the phone.',
      hearing: '',
      'too-much-motion': 'Too much movement to listen. Stop and hold the phone still.',
      'sensor-unreliable': 'The motion sensor isn’t steady enough to listen. Use the button.',
      cooldown: 'Heard you. Pausing a moment.'
    };
    function show(status, count) {
      const u = ui();
      if (!u) return;
      u.dataset.gstate = status;
      $('[data-glove-dots]', u).dataset.count = String(count || 0);
      $('[data-glove-status]', u).textContent = status === 'hearing' ? `Heard ${count} of 3` : STATUS[status] || '';
    }
    async function start() {
      stop();
      const mine = ++ticket;
      const sensor = window.DeviceMotionEvent;
      if (!window.isSecureContext || !sensor) { show('sensor-unreliable'); $('[data-glove-status]').textContent = !window.isSecureContext ? 'Glove mode needs a secure page (HTTPS).' : 'This browser doesn’t share motion. Use the button.'; return false; }
      try {
        if (typeof sensor.requestPermission === 'function' && (await sensor.requestPermission()) !== 'granted') {
          $('[data-glove-status]').textContent = 'Motion permission was declined. The button still works.';
          return false;
        }
      } catch { $('[data-glove-status]').textContent = 'Motion permission could not be requested. The button still works.'; return false; }
      if (mine !== ticket) return false;
      detector = K.createKnockDetector();
      show('warming-up');
      onMotion = event => {
        const a = event.accelerationIncludingGravity && Number.isFinite(event.accelerationIncludingGravity.x) ? event.accelerationIncludingGravity : event.acceleration;
        if (!a || ![a.x, a.y, a.z].every(Number.isFinite)) return;
        for (const ev of detector.push({ t: event.timeStamp, x: a.x, y: a.y, z: a.z })) {
          if (ev.type === 'knock') { buzz(25); show('hearing', ev.n); }
          else if (ev.type === 'status') show(ev.status, detector.knocks);
          else if (ev.type === 'pattern') {
            // Stop after one preview to keep the message visible and avoid repeats.
            stop();
            $('[data-glove-toggle]').checked = false;
            const msg = 'Three knocks detected. Nothing sent. Press Check in to send.';
            $('[data-glove-status]').textContent = msg;
            riderNote(msg);
            buzz([80, 60, 80]);
            return;
          }
          else if (ev.type === 'rejected') show(detector.status, 0);
        }
      };
      window.addEventListener('devicemotion', onMotion);
      return true;
    }
    function stop() {
      ticket++;
      if (onMotion) window.removeEventListener('devicemotion', onMotion);
      onMotion = null; detector = null;
      const u = ui();
      if (u) { $('[data-glove-status]', u).textContent = 'Off. No automatic check-ins.'; u.dataset.gstate = 'off'; $('[data-glove-dots]', u).dataset.count = '0'; }
    }
    return { start, stop };
  })();

  // ---------- contact (watch) ----------
  const watch = { request: 0, id: null, token: null, tl: null, fetchedAt: 0, error: null, timer: null, lastKind: null, failures: 0 };
  async function pollWatch() {
    clearTimeout(watch.timer);
    if (!watch.id) return;
    if (document.hidden) return; // resume on visibilitychange
    const { id, token } = watch;
    const request = ++watch.request;
    const res = await call('GET', `/sessions/${id}`, { token });
    if (watch.id !== id || watch.token !== token || watch.request !== request) return;
    if (res.ok) { watch.tl = res.data; watch.fetchedAt = Date.now(); watch.error = null; watch.failures = 0; watch.offset = res.data.serverNow - watch.fetchedAt; }
    else if (res.status === 404) { watch.error = 'This link doesn’t match a shift. It may be mistyped, or the shift was deleted.'; watch.tl = null; }
    else if (res.status === 410) { watch.error = 'The 16-hour access window for this shift has expired.'; watch.tl = null; }
    else { watch.error = res.network ? 'This device can’t reach Kanpan right now.' : 'Kanpan had a problem answering.'; watch.failures++; }
    renderWatch();
    const wait = res.status === 404 || res.status === 410 ? null : watch.failures ? Math.min(60000, WATCH_POLL_MS * 2 ** watch.failures) : WATCH_POLL_MS;
    if (wait) watch.timer = setTimeout(pollWatch, wait);
  }

  function renderWatch() {
    const root = $('[data-view="watch"]');
    if (!root) return;
    const v = L.contactLiveView(watch.tl, { fetchedAt: watch.fetchedAt, clientNow: Date.now(), error: watch.error, offsetMs: watch.offset || 0 });
    $('[data-w-title]', root).textContent = watch.tl ? `${watch.tl.session.riderLabel}’s check-ins` : 'Shared check-ins';
    const box = $('[data-w-status]', root);
    box.dataset.kind = v.kind;
    $('use', box).setAttribute('href', '#' + (ICON[v.kind] || 'i-waiting'));
    $('[data-w-head]', box).textContent = v.headline;
    $('[data-w-detail]', box).textContent = v.detail;
    const fresh = $('[data-w-fresh]', root);
    fresh.textContent = v.freshness;
    fresh.dataset.stale = String(!!v.stale);
    $('[data-w-due]', root).textContent = watch.tl ? L.hhmm(v.deadline) : '—';
    $('[data-w-latest]', root).textContent = v.latest ? L.hhmm(v.latest) : '—';
    $('[data-w-rider]', root).textContent = watch.tl ? watch.tl.session.riderLabel : 'The rider';
    const list = $('[data-w-events]', root);
    list.replaceChildren(...[...v.events].reverse().map(e => {
      const li = document.createElement('li');
      li.dataset.type = e.type;
      const icon = e.type === 'received' ? 'i-received' : e.type === 'overdue' ? 'i-due' : 'i-sending';
      li.innerHTML = `<time class="num"></time><svg aria-hidden="true"><use href="#${icon}"/></svg><div><strong></strong><p></p></div>`;
      li.querySelector('time').textContent = e.time;
      li.querySelector('strong').textContent = e.title;
      li.querySelector('p').textContent = e.detail;
      return li;
    }));
    if (watch.lastKind && watch.lastKind !== 'overdue' && v.kind === 'overdue') alertContact(v);
    watch.lastKind = v.kind;
  }

  function alertContact(v) {
    buzz([200, 100, 200]);
    try {
      if (window.Notification && Notification.permission === 'granted') new Notification('Kanpan: check-in overdue', { body: v.detail, tag: 'kanpan-' + watch.id });
    } catch { /* some browsers only allow notifications from a service worker */ }
  }

  // ---------- routing hooks ----------
  let ticker = null;
  let riderPoll = null;
  function enterLive() {
    state = state || load();
    renderRider();
    flush();
    refreshRider();
    clearInterval(ticker); ticker = setInterval(renderRider, 1000);
    clearInterval(riderPoll); riderPoll = setInterval(refreshRider, RIDER_POLL_MS);
  }
  function leaveLive() { clearInterval(ticker); clearInterval(riderPoll); glove.stop(); const t = $('[data-glove-toggle]'); if (t) t.checked = false; }

  function enterWatch(hash) {
    const p = L.parseWatch(hash);
    watch.id = p && p.id; watch.token = p && p.token; watch.tl = null; watch.error = p ? null : 'This link is incomplete. Ask for the full link.'; watch.lastKind = null; watch.failures = 0;
    const noApi = !apiBase();
    $('[data-view="watch"] [data-w-noapi]').hidden = !noApi;
    if (noApi) watch.error = 'This copy of Kanpan isn’t connected to a Kanpan service.';
    renderWatch();
    clearInterval(ticker); ticker = setInterval(renderWatch, 1000);
    if (p && !noApi) pollWatch();
    $('[data-w-notify]').hidden = !window.Notification || Notification.permission === 'granted';
  }
  function leaveWatch() { clearInterval(ticker); clearTimeout(watch.timer); watch.id = null; }

  function init() {
    const form = $('[data-l-form]');
    if (!form) return;
    form.addEventListener('submit', e => { e.preventDefault(); if (!$('[data-l-act="start"]').hasAttribute('aria-disabled')) startShift(form); });
    $('[data-l-act="tap"]').addEventListener('click', () => {
      if (state && state.pending && state.pending.state === 'rejected') { set(L.dismissRejected(state)); return; }
      if (state && state.pending && state.pending.state === 'unconfirmed') { set(L.retryNow(state)); flush(); return; }
      tap();
    });
    $('[data-l-act="end"]').addEventListener('click', endShift);
    $('[data-l-copy]').addEventListener('click', async () => {
      const input = $('[data-l-link]');
      try { await navigator.clipboard.writeText(input.value); riderNote('Link copied. Send it to your contact once.'); }
      catch { input.select(); riderNote('Select the link and copy it.'); }
      if (state) set({ ...state, shared: true });
    });
    $('[data-l-share]').addEventListener('click', async () => {
      if (!state) return;
      try {
        await navigator.share({ title: 'My Kanpan check-ins', text: `${state.session.riderLabel}’s check-ins this shift. Opens a page with shift names and check-in times.`, url: $('[data-l-link]').value });
        set({ ...state, shared: true });
      } catch { /* cancelled */ }
    });
    $('[data-glove-toggle]').addEventListener('change', async e => {
      if (e.target.checked) { const ok = await glove.start(); if (!ok) e.target.checked = false; }
      else glove.stop();
    });
    $('[data-w-notify]').addEventListener('click', async e => {
      try { const p = await Notification.requestPermission(); e.target.hidden = p === 'granted'; $('[data-w-notify-note]').textContent = p === 'granted' ? 'Alerts allowed. Keep this page visible and check the timeline for updates.' : 'Alerts were not allowed. Keep this page open to see changes.'; } catch { /* unsupported */ }
    });
    window.addEventListener('online', () => { flush(); if (watch.id) pollWatch(); renderRider(); });
    window.addEventListener('offline', () => { if (state && state.pending && state.pending.state === 'queued') renderRider(); });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { glove.stop(); const t = $('[data-glove-toggle]'); if (t) t.checked = false; return; }
      if (watch.id) pollWatch();
      if (state) { flush(); refreshRider(); }
    });
    window.addEventListener('storage', e => { if (e.key === STORE_KEY) { state = load(); renderRider(); } });
    state = load();
  }

  window.kanpanLiveUI = { init, enterLive, leaveLive, enterWatch, leaveWatch };
})();
