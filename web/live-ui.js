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
  // If config.js could not load (offline restart without a cached copy), the
  // shift remembers which server it belongs to.
  const apiBase = () => String(config().api || (state && state.api) || '').replace(/\/+$/, '');
  const online = () => navigator.onLine !== false;
  const ICON = { received: 'i-received', ok: 'i-received', late: 'i-received', sending: 'i-sending', offline: 'i-waiting', failed: 'i-failed', due: 'i-due', overdue: 'i-due', ended: 'i-sending', unknown: 'i-waiting' };

  // Other modules listen for these; absent in minimal test environments.
  function emit(name, detail) {
    try { if (typeof CustomEvent === 'function' && window.dispatchEvent) window.dispatchEvent(new CustomEvent(name, { detail })); } catch { /* listeners must not break the core loop */ }
  }
  const all = sel => (document.querySelectorAll ? [...document.querySelectorAll(sel)] : []);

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
  // Every save is verified. If storage fails, the UI says the check-in is
  // only in this open page; it never claims it is saved on the phone.
  const storage = window.kanpanStorage.createStorage();
  let durable = true; // only claimed after a verified save; nothing is pending before the first one
  let corruptNote = '';
  const load = () => {
    const r = storage.load(STORE_KEY, raw => L.parse(raw));
    if (r.corrupt) corruptNote = 'Kanpan found unreadable shift data on this phone and set it aside. If you had a shift running, start a new one.';
    return r.value;
  };
  function save() { durable = storage.save(STORE_KEY, state ? L.serialize(state) : null).durable; }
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
    const feel = state.pending.feel;
    const res = await call('POST', `/sessions/${state.session.id}/checkins`, { token: state.session.riderToken, body: { key, tappedAt: state.pending.tappedAt, ...(feel ? { feel } : {}) } });
    flushing = false;
    if (!state || !state.pending || state.pending.key !== key) return;
    if (res.ok && res.data && res.data.receipt) {
      set(L.ackLive(state, res.data, Date.now()));
      buzz([40, 60, 40]);
      refreshRider(); // the receipt changes the timeline and contact state
    } else if (res.network || res.status >= 500 || res.status === 429) {
      set(L.failLive(state, key, online() ? 'network' : 'offline', Date.now()));
      if (state.pending && state.pending.state === 'unconfirmed') schedule(state.pending.nextTryAt - Date.now());
    } else {
      const msg = (res.data && res.data.message) || `Kanpan answered ${res.status}.`;
      set(L.failLive(state, key, 'rejected', Date.now(), msg));
      if (res.status === 410) set(L.expireLive(state));
      if (res.status === 409) refreshRider();
    }
  }
  function schedule(ms) { clearTimeout(retryTimer); retryTimer = setTimeout(flush, Math.max(250, ms)); }

  async function refreshRider() {
    if (!state || !online()) return;
    const sessionId = state.session.id;
    const res = await call('GET', `/sessions/${sessionId}`, { token: state.session.riderToken });
    if (!state || state.session.id !== sessionId) return;
    if (res.ok) { set(L.applyTimeline(state, res.data, Date.now())); emit('kanpan:rider-timeline', res.data); }
    else if (res.status === 410) { set(L.expireLive(state)); riderNote('This shift has expired. Start a new one.'); }
    else if (res.status === 404) riderNote('Kanpan no longer has this shift.');
  }

  // How the rider says they feel travels with the next check-in only.
  let feelChoice = null;
  function tap(source = 'button') {
    if (!state) return;
    const before = state;
    let next = L.tapLive(state, Date.now(), L.newKey(b => crypto.getRandomValues(b)));
    if (next !== before && next.pending) next = { ...next, pending: { ...next.pending, ...(feelChoice ? { feel: feelChoice } : {}), via: source } };
    if (next === before) {
      const v = L.riderLiveView(state, Date.now(), { online: online() });
      riderNote(v.kind === 'offline' ? 'Already saved. It sends when signal returns.' : v.kind === 'failed' ? 'Retrying the same check-in.' : 'Already sending. One check-in is enough.');
      if (state.pending && state.pending.state === 'unconfirmed') set(L.retryNow(state));
      flush();
      return;
    }
    set(next);
    riderNote('');
    feelChoice = null;
    all('[data-feel]').forEach(b => b.setAttribute('aria-pressed', 'false'));
    flush();
  }

  // Short confirmations (e.g. "Link copied") clear themselves; warnings stay
  // until something replaces them.
  let noteTimer = null;
  function riderNote(text, { ttlMs = 0 } = {}) {
    const n = $('[data-l-note]');
    if (!n) return;
    clearTimeout(noteTimer);
    n.textContent = text;
    if (ttlMs && text) noteTimer = setTimeout(() => { if (n.textContent === text) n.textContent = ''; }, ttlMs);
  }
  // Browsers ignore (and log) vibration before the person has touched the
  // page, so it is only attempted after a real interaction.
  function buzz(pattern) {
    try {
      if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return;
      if (navigator.vibrate) navigator.vibrate(pattern);
    } catch { /* unsupported */ }
  }

  function renderRider() {
    const root = $('[data-view="live"]');
    if (!root) return;
    const hasApi = !!apiBase();
    $('[data-l-when="noapi"]', root).hidden = hasApi;
    $('[data-l-when="setup"]', root).hidden = !hasApi || !!state;
    $('[data-l-when="session"]', root).hidden = !hasApi || !state;
    if (!state || !hasApi) return;
    const now = Date.now();
    const lang = (state.profile && state.profile.lang) || 'en';
    const v = L.riderLiveView(state, now, { online: online(), durable, storageMessage: storage.message(storage.status.reason), lang });
    const warning = $('[data-l-warning]', root);
    warning.hidden = state.scheduled === true || !!state.server.endedAt || !!state.server.expired;
    warning.textContent = warning.hidden ? '' : state.scheduled === false
      ? 'Kanpan could not set its automatic timer for this deadline. Its backup check runs every minute, so a missed deadline may be recorded a little late.'
      : 'Waiting for Kanpan to confirm its deadline timer.';
    const g = $('[data-l-glance]', root);
    g.dataset.kind = v.kind;
    $('use', g).setAttribute('href', '#' + (ICON[v.kind] || 'i-sending'));
    $('[data-l-head]', g).textContent = v.headline;
    $('[data-l-detail]', g).textContent = v.detail;
    $('[data-l-due]', root).textContent = L.hhmm(v.nextDue);
    // The countdown never says "now": before the deadline it counts down,
    // after it the clock counts the time overdue, to the second.
    const left = v.nextDue - v.now;
    const clock = $('[data-l-clock]', root);
    const kind = state.server.endedAt ? 'ended' : left < 0 ? 'overdue' : left <= 60000 ? 'soon' : 'open';
    if (clock) {
      clock.dataset.kind = kind;
      const label = $('[data-l-clock-label]', root);
      if (label) label.textContent = window.kanpanI18n ? window.kanpanI18n.t(kind === 'overdue' ? 'clockOverdue' : kind === 'ended' ? 'clockEnded' : 'clockDue', lang) : '';
    }
    $('[data-l-in]', root).textContent = kind === 'ended' ? '—' : L.duration(Math.abs(left));
    $('[data-l-last]', root).textContent = v.lastConfirmed ? L.hhmm(v.lastConfirmed) : '—';
    const contactEl = $('[data-l-contact]', root);
    if (contactEl) contactEl.textContent = state.session.contactLabel;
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
    const link2 = L.contactLink(location.origin + location.pathname, state, 'contact2');
    const row2 = $('[data-l-link2-row]', root);
    if (row2) { row2.hidden = !link2; if (link2) $('[data-l-link2]', root).value = link2; }
    // Other modules (shift-ui.js) render from the same state.
    emit('kanpan:rider', { state, durable, view: v });
  }

  async function startShift(form) {
    const btn = $('[data-l-act="start"]');
    const status = $('[data-l-start-status]');
    const fd = new FormData(form);
    btn.setAttribute('aria-disabled', 'true');
    status.textContent = 'Starting…';
    const profile = {
      lang: fd.get('lang') === 'hi' ? 'hi' : 'en',
      zone: fd.get('zone') || null,
      clothing: fd.get('clothing') || null,
      activity: fd.get('activity') || null,
      shareMotion: fd.get('shareMotion') === 'on',
      clo: fd.get('clo') ? Number(fd.get('clo')) : null
    };
    const body = { riderLabel: fd.get('rider') || '', contactLabel: fd.get('contact') || '', intervalMin: Number(fd.get('interval')), lang: profile.lang, shareMotion: profile.shareMotion };
    try { body.tz = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { /* default */ }
    if (fd.get('contact2')) body.contact2Label = fd.get('contact2');
    if (profile.zone) body.zone = profile.zone;
    if (profile.clothing) body.clothing = profile.clothing;
    if (profile.activity) body.activity = profile.activity;
    if (Number.isFinite(profile.clo) && profile.clo > 0) body.clo = profile.clo;
    if (fd.get('teamId') && fd.get('teamCode')) { body.team = { id: String(fd.get('teamId')).trim(), code: String(fd.get('teamCode')).trim() }; body.shareWithTeam = fd.get('shareWithTeam') === 'on'; }
    const res = await call('POST', '/sessions', { body });
    btn.removeAttribute('aria-disabled');
    if (!res.ok) {
      status.textContent = res.network ? 'Couldn’t reach Kanpan. Check your connection and try again. The start could not be confirmed.' : (res.data && res.data.message) || `Kanpan answered ${res.status}.`;
      return;
    }
    status.textContent = '';
    state = L.createLive({ ...res.data, profile: { ...profile, team: res.data.team || null } }, Date.now(), apiBase());
    save();
    renderRider();
    refreshRider(); // fills the contacts and history panels straight away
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
    // The rider's own summary of the shift that just ended (counts only).
    let summary = null;
    if (res.ok) { const t = await call('GET', `/sessions/${state.session.id}`, { token: state.session.riderToken }); if (t.ok && t.data.summary) summary = t.data.summary; }
    state = null;
    save();
    renderRider();
    emit('kanpan:ended', { summary });
  }

  // Glove preview cannot send or queue a check-in. Only the rider button can.
  const glove = (function () {
    let detector = null, onMotion = null, onTouch = null, ticket = 0;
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
            // A knock pattern only ASKS. The rider confirms on a full-screen
            // target (shift-ui.js), or nothing is sent.
            stop();
            $('[data-glove-toggle]').checked = false;
            const msg = 'Three knocks heard. Nothing sent yet. Confirm on screen to send.';
            $('[data-glove-status]').textContent = msg;
            riderNote(msg);
            buzz([80, 60, 80]);
            emit('kanpan:glove-pattern', { t: ev.t });
            return;
          }
          else if (ev.type === 'rejected') show(detector.status, 0);
        }
      };
      window.addEventListener('devicemotion', onMotion);
      // A finger on the screen is a tap, not a knock.
      onTouch = e => { if (detector) detector.touch(e.timeStamp); };
      window.addEventListener('pointerdown', onTouch, true);
      window.addEventListener('keydown', onTouch, true);
      return true;
    }
    function stop() {
      ticket++;
      if (onMotion) window.removeEventListener('devicemotion', onMotion);
      if (onTouch) { window.removeEventListener('pointerdown', onTouch, true); window.removeEventListener('keydown', onTouch, true); }
      onMotion = null; onTouch = null; detector = null;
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
    // Kanpan answers a wrong, mistyped or switched-off link identically (a
    // rider can cut a link off without that being announced), so the page
    // names every possibility instead of guessing one.
    else if (res.status === 404) { watch.error = 'This link no longer opens a shift. It may be mistyped, the rider may have switched it off, or the shift was deleted. You will get no alerts from it.'; watch.tl = null; }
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
    // How fresh this page's view is, in seconds, so a contact can tell a
    // live view from one that stopped updating.
    const ageMs = watch.fetchedAt ? Date.now() - watch.fetchedAt : 0;
    fresh.textContent = v.freshness + (watch.tl && ageMs >= 15000 ? ` (${L.spanWords(ageMs)} ago)` : '');
    fresh.dataset.stale = String(!!v.stale);
    const clock = $('[data-w-clock]', root);
    if (clock) {
      clock.hidden = v.kind !== 'overdue';
      if (v.kind === 'overdue') $('[data-w-clock-v]', clock).textContent = L.duration(v.overdueMs);
    }
    $('[data-w-due]', root).textContent = watch.tl ? L.hhmm(v.deadline) : '—';
    $('[data-w-latest]', root).textContent = v.latest ? L.hhmm(v.latest) : '—';
    $('[data-w-rider]', root).textContent = watch.tl ? watch.tl.session.riderLabel : 'The rider';
    const list = $('[data-w-events]', root);
    list.replaceChildren(...[...v.events].reverse().map(e => {
      const li = document.createElement('li');
      li.dataset.type = e.type;
      if (e.outcome) li.dataset.outcome = e.outcome;
      if (e.type === 'received' && e.late) li.dataset.late = 'true';
      const icon = e.type === 'received' ? 'i-received' : e.type === 'overdue' ? 'i-due' : 'i-sending';
      li.innerHTML = `<time class="num"></time><svg aria-hidden="true"><use href="#${icon}"/></svg><div><strong></strong><p></p></div>`;
      li.querySelector('time').textContent = e.time;
      li.querySelector('strong').textContent = e.title;
      li.querySelector('p').textContent = e.detail;
      return li;
    }));
    if (watch.lastKind && watch.lastKind !== 'overdue' && v.kind === 'overdue') alertContact(v);
    watch.lastKind = v.kind;
    emit('kanpan:watch', { id: watch.id, token: watch.token, tl: watch.tl, view: v });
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
    all('[data-feel]').forEach(b => b.addEventListener('click', () => {
      const on = b.getAttribute('aria-pressed') !== 'true';
      all('[data-feel]').forEach(x => x.setAttribute('aria-pressed', 'false'));
      b.setAttribute('aria-pressed', String(on));
      feelChoice = on ? b.dataset.feel : null;
    }));
    const copy2 = $('[data-l-copy2]');
    if (copy2) copy2.addEventListener('click', async () => { try { await navigator.clipboard.writeText($('[data-l-link2]').value); riderNote('Second contact’s link copied.', { ttlMs: 4000 }); } catch { $('[data-l-link2]').select(); } });
    $('[data-l-copy]').addEventListener('click', async () => {
      const input = $('[data-l-link]');
      try { await navigator.clipboard.writeText(input.value); riderNote('Link copied. Send it to your contact once.', { ttlMs: 4000 }); }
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
    // Another tab changed the shift: adopt its state. At most one check-in is
    // ever waiting, and the server de-duplicates by key, so two tabs cannot
    // create two receipts for one tap.
    window.addEventListener('storage', e => { if (e.key === STORE_KEY) { state = load(); renderRider(); } });
    state = load();
    if (corruptNote) riderNote(corruptNote);
  }

  window.kanpanLiveUI = {
    init, enterLive, leaveLive, enterWatch, leaveWatch,
    // For shift-ui.js (Pocket Guard, glove confirmation). tap() is the only
    // way any module can create a check-in, and only on a deliberate action.
    tap: source => tap(source),
    current: () => ({ state, durable }),
    watchState: () => ({ id: watch.id, token: watch.token, tl: watch.tl }),
    refreshWatch: () => pollWatch(),
    refreshRider: () => refreshRider(),
    call
  };
})();
