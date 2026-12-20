// Rider and contact screens beyond the core check-in loop:
//   rider:   five-dimension status, zone weather + experimental exposure,
//            phone motion (real sensor only), heartbeat, Pocket Guard, glove
//            confirmation, warm waypoints, link revocation, shift summary
//   contact: alert opt-in (push / email / local sink), acknowledgement,
//            heartbeat and escalation facts
// Rules: nothing here sends a check-in except an explicit confirmation that
// calls kanpanLiveUI.tap(); missing data is shown as missing.
(function () {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const L = window.kanpanLive, A = window.kanpanAssessment, Adv = window.kanpanAdvisory, D = window.kanpanDSP;
  const S = window.kanpanSensor, E = window.kanpanEvidence, W = window.kanpanWeather, Way = window.kanpanWaypoints, I = window.kanpanI18n;
  const UI = () => window.kanpanLiveUI;
  const prefs = () => window.kanpanPrefs;
  const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (v, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : '—');
  const hhmm = ms => (Number.isFinite(ms) ? L.hhmm(ms) : '—');

  // ================= rider =================
  const rider = {
    state: null, durable: true, view: null, lang: 'en',
    env: null, envAt: 0, envFor: null, tl: null, tlAt: 0,
    engine: null, tracker: null, motion: null, analyzeTimer: null, frames: [], frameTimer: null,
    hbTimer: null, lastHeadline: null, pocket: false, wakeSentinel: null, promptShownFor: null
  };

  async function api(method, path, body, token) {
    const r = await UI().call(method, path, { token: token || (rider.state && rider.state.session.riderToken), body });
    return r;
  }

  function profile() { return (rider.state && rider.state.profile) || {}; }

  // ---------- weather and the cold ----------
  // Weather travels: zone (chosen by the rider, never GPS) → /weather and
  // /exposure on the Kanpan service → its cached provider reading (Open-Meteo,
  // or a labelled demonstration fixture) → this card. Each way it can be
  // missing is a separate state, and none of them is filled with a guess:
  //   none            no zone chosen
  //   loading         first request in flight
  //   offline         this phone has no signal
  //   not_configured  the service has no weather source (404 on /weather)
  //   error           the service failed to answer (5xx, timeout)
  //   unavailable     the service answered, but its provider has no reading
  //   stale           a reading exists but is old (or the last refresh failed)
  //   demo            a current demonstration reading (never a measurement)
  //   current         a current reading from a live provider
  function envState() {
    if (!profile().zone) return 'none';
    const e = rider.env;
    if (!e) return 'loading';
    if (!e.weather) return e.error || 'error';
    const w = e.weather;
    if (!w.reading) return 'unavailable';
    if (w.status !== 'current') return 'stale';
    return w.reading.kind === 'fixture' ? 'demo' : 'current';
  }

  async function refreshEnv(force) {
    const p = profile();
    if (!p.zone || !rider.state) { rider.env = null; renderEnv(); return; }
    const elapsedMin = Math.max(0, (L.serverNow(rider.state, Date.now()) - rider.state.session.startedAt) / 60000);
    if (!force && rider.envFor === p.zone && Date.now() - rider.envAt < 5 * 60000) return;
    rider.envAt = Date.now(); rider.envFor = p.zone;
    const q = new URLSearchParams({ zone: p.zone, clothing: p.clothing || 'regular', activity: p.activity || 'riding', elapsedMin: String(Math.round(elapsedMin)) });
    if (Number.isFinite(p.clo) && p.clo > 0) q.set('clo', String(p.clo));
    const [w, e] = await Promise.all([api('GET', '/weather?zone=' + encodeURIComponent(p.zone)), api('GET', '/exposure?' + q)]);
    const why = r => (r.ok ? null : r.network ? (navigator.onLine === false ? 'offline' : 'error') : r.status === 404 ? 'not_configured' : 'error');
    // Keep the last good reading on a failed refresh; its age then shows it as stale.
    const prev = rider.env && rider.env.weather ? rider.env : null;
    rider.env = w.ok ? { weather: w.data, exposure: e.ok ? e.data : null, error: null, at: Date.now() }
      : prev ? { ...prev, refreshError: why(w) } : { weather: null, exposure: null, error: why(w), at: Date.now() };
    // A failed first fetch is retried sooner than the 5-minute refresh.
    if (!w.ok) setTimeout(() => { if (rider.state && Date.now() - rider.envAt >= 30000) refreshEnv(true); }, 30000);
    renderEnv();
    renderDims();
  }

  // The rider's own most recent answer to "how cold do you feel?".
  function lastFeel() {
    const ev = rider.tl && rider.tl.events ? [...rider.tl.events].reverse().find(e => e.type === 'received' && e.feel) : null;
    if (ev) return { feel: ev.feel, at: ev.at };
    const a = rider.state && rider.state.lastAck;
    return a && a.feel ? { feel: a.feel, at: a.receivedAt } : null;
  }
  const FEEL = { ok: ['OK', 'ठीक-ठाक'], cold: ['Cold', 'ठंड'], very_cold: ['Very cold', 'बहुत ठंड'] };

  function renderEnv() {
    const card = $('[data-s-env]'), body = $('[data-s-env-body]');
    if (!card || !body || !rider.state) return;
    const p = profile();
    const lang = rider.lang, hi = lang === 'hi';
    const st = envState();
    const zone = p.zone ? W.zoneById(p.zone) : null;
    const zoneName = zone ? zone.name[hi ? 'hi' : 'en'] : '';
    const now = L.serverNow(rider.state, Date.now());
    const elapsed = now - rider.state.session.startedAt;
    const f = lastFeel();
    const feelLine = f
      ? `<div><dt>${hi ? 'आपने कहा' : 'You said'}</dt><dd>${esc(FEEL[f.feel][hi ? 1 : 0])} <span class="muted num">${hhmm(f.at)}</span></dd></div>`
      : `<div><dt>${hi ? 'आपने कहा' : 'You said'}</dt><dd class="muted">${hi ? 'अभी कुछ नहीं' : 'Nothing yet'}</dd></div>`;
    const shiftRow = `<dl class="envshift"><div><dt>${hi ? 'शिफ्ट में समय' : 'Out on shift'}</dt><dd class="num">${L.duration(elapsed)}</dd></div>${feelLine}</dl>`;
    const why = A.TEXT && A.TEXT.environmentWhy;
    const say = k => (why && why[k] ? why[k][hi ? 'hi' : 'en'] : '');
    const warmFromFeel = f && f.feel !== 'ok';
    if (['none', 'loading', 'offline', 'not_configured', 'error', 'unavailable'].includes(st)) {
      const k = st === 'unavailable' ? 'provider_unavailable' : st === 'none' ? 'no_zone' : st;
      body.innerHTML = `<p class="envstate" data-env-state="${st}">${esc(say(k))}</p>
        ${st === 'none' ? `<p class="muted">${hi ? 'अगली शिफ्ट शुरू करते समय क्षेत्र चुनें।' : 'Pick a zone when you start your next shift to see wind chill and an experimental cold-exposure estimate.'}</p>` : ''}
        ${shiftRow}
        ${warmFromFeel ? `<p class="warmcall">${hi ? 'आपने ठंड बताई है। जब हो सके, गर्म जगह पर रुकें।' : 'You said you feel cold. When you can, stop somewhere warm.'}</p>` : ''}`;
      card.dataset.envState = st;
      return;
    }
    const w = rider.env.weather, r = w.reading, x = rider.env.exposure;
    const wc = Number.isFinite(w.windChillC) ? `${fmt(w.windChillC)} °C`
      : w.windChillReason === 'too_warm_for_index' ? (hi ? '10 °C से ऊपर लागू नहीं' : 'n/a above 10 °C')
        : w.windChillReason === 'wind_too_low_for_index' ? (hi ? 'हल्की हवा में लागू नहीं' : 'n/a in light wind') : '—';
    const label = st === 'demo' ? `<p class="tag tag--synthetic">${hi ? 'प्रदर्शन वाला मौसम · माप नहीं' : 'Demonstration weather · not a measurement'}</p>`
      : st === 'stale' ? `<p class="warnline">${hi ? `मौसम ${w.ageMin} मिनट पुराना है` : `Weather is ${w.ageMin} min old`}${w.error || rider.env.refreshError ? (hi ? ' और ताज़ा करना विफल रहा' : ' and the last refresh failed') : ''}. ${hi ? 'अनुमान पर सावधानी रखें।' : 'Treat the estimate with caution.'}</p>`
        : `<p class="tag tag--live">${hi ? 'मौसम सेवा से' : 'Live weather'} · ${esc(r.source)}</p>`;
    let model = '', remind = '';
    const frac = x && x.progress ? x.progress.fraction : null;
    if (x && x.model && x.model.ok) {
      const need = x.model.minimal.ireqClo, worn = x.clothing.clo;
      const pct = frac != null ? Math.min(100, Math.round(frac * 100)) : null;
      model = `<div class="env__model">
        <p class="env__modelhead"><span class="tag tag--exp">${hi ? 'प्रायोगिक अनुमान' : 'Experimental estimate'}</span></p>
        ${pct != null ? `<div class="expbar" role="img" aria-label="${hi ? `मॉडल का ${pct}% उपयोग` : `Model exposure used: ${pct} percent. Reminder at 60 percent.`}"><span class="expbar__fill" style="width:${pct}%"></span><span class="expbar__mark" style="left:60%"></span></div>
        <p><strong class="num">${pct}%</strong> ${hi ? 'मॉडल का अनुमानित एक्सपोज़र उपयोग हुआ। 60% पर याद दिलाया जाता है।' : 'of the model’s exposure estimate used. Kanpan reminds you to warm up at 60%.'}</p>`
        : `<p>${x.model.dleMinHours === Infinity ? (hi ? 'इस गतिविधि पर मॉडल शरीर से गर्मी के कुल नुकसान का अनुमान नहीं लगाता।' : 'At this activity the model predicts no net body-heat loss, so it gives no limit.') : (hi ? 'एक्सपोज़र प्रगति उपलब्ध नहीं।' : 'Exposure progress unavailable.')}</p>`}
        <p>${hi ? `मॉडल (IREQ) कम से कम <strong>${fmt(need)} clo</strong> माँगता है; आपने <strong>${fmt(worn)} clo</strong> चुना।` : `The model (IREQ) asks for at least <strong>${fmt(need)} clo</strong>; you chose <strong>${fmt(worn)} clo</strong>${x.clothing.edited ? ' (edited)' : ''}.`}</p>
        <p class="muted">${hi ? 'यह सुरक्षित समय-सीमा या चिकित्सीय भविष्यवाणी नहीं है।' : 'Not a safe time limit, not a medical prediction, not a certified ISO result.'}</p>
        <details class="assume"><summary>${hi ? 'मान्यताएँ और अनिश्चितता' : 'Assumptions and uncertainty'}</summary><ul>
          <li>Required clothing insulation (IREQ) and duration-limited exposure (DLE) follow the published ISO/TR 11079 method, re-implemented here. Kanpan has not been validated against people.</li>
          <li>Activity: ${esc(x.activity.preset)} at about ${fmt(x.activity.M, 0)} W/m². Clothing: ${fmt(worn)} clo, from your choice, not measured.</li>
          <li>Air speed is the zone’s 10 m wind. Riding adds airflow the model does not see, so real cooling can be stronger.</li>
          <li>Time counts from the start of the shift, not from when you went outside, and does not subtract breaks.</li>
          <li>Wind chill uses the Canadian/US index, defined only at 10 °C or below and with wind over about 1.3 m/s.</li>
        </ul></details>
      </div>`;
    } else if (x && x.model && x.model.reason === 'above_model_range') {
      model = `<p class="muted">${hi ? '10 °C से ऊपर ठंड-तनाव मॉडल लागू नहीं होता।' : 'Above 10 °C the cold-stress model does not apply, so there is no exposure estimate.'}</p>`;
    }
    if ((frac != null && frac >= 0.6) || warmFromFeel) {
      remind = `<p class="warmcall">${frac != null && frac >= 0.6 ? (hi ? 'आप इन हालात में काफ़ी देर से बाहर हैं।' : 'You have been out a long time for these conditions.') : (hi ? 'आपने ठंड बताई है।' : 'You said you feel cold.')} ${hi ? 'जब हो सके, गर्म जगह पर रुकें।' : 'When you can, stop somewhere warm.'} <button type="button" class="btn-text" data-s-open-way>${hi ? 'गर्म जगहें' : 'Warm places'}</button></p>`;
    }
    body.innerHTML = `
      ${label}
      <dl class="envfacts envfacts--big">
        <div><dt>${hi ? 'हवा का तापमान' : 'Air'}</dt><dd class="num">${fmt(r.temperatureC)} °C</dd></div>
        <div><dt>${hi ? 'हवा में ठंड' : 'Wind chill'}</dt><dd class="num">${wc}</dd></div>
        <div><dt>${hi ? 'हवा' : 'Wind'}</dt><dd class="num">${fmt(r.windMs)} m/s</dd></div>
        <div><dt>${hi ? 'नमी' : 'Humidity'}</dt><dd class="num">${fmt(r.humidity, 0)}%</dd></div>
      </dl>
      <p class="muted envsrc">${esc(zoneName || p.zone)} · ${hi ? 'देखा गया' : 'observed'} ${hhmm(r.observedAt)}${w.attribution ? ` · <a href="${esc(w.attribution.href)}" rel="noopener noreferrer">${esc(w.attribution.text)}</a>` : ''}</p>
      ${remind}
      ${shiftRow}
      ${model}`;
    card.dataset.envState = st;
    const ow = $('[data-s-open-way]', body);
    if (ow) ow.addEventListener('click', () => { const d = $('[data-s-way]'); if (d && !d.hidden) { d.open = true; d.scrollIntoView({ block: 'nearest' }); const s2 = $('summary', d); if (s2) s2.focus(); } });
  }

  // ---------- contacts and alert readiness ----------
  const CH = { webpush: 'push alerts on their phone', email: 'email', local: 'local test alerts' };
  function renderContacts() {
    const box = $('[data-s-contacts]');
    if (!box || !rider.state) return;
    const tl = rider.tl;
    if (!tl || !tl.notifications) { box.innerHTML = `<p class="muted">${rider.tlAt ? 'Alert status unavailable.' : 'Loading…'}</p>`; return; }
    const n = tl.notifications, rd = n.readiness || {};
    const nobodyCan = n.channels && !n.channels.webPush && !n.channels.email && !n.channels.local;
    const s = tl.session;
    const row = (role, name) => {
      const r = rd[role];
      if (!r) return '';
      let ready, text;
      if (r.revoked) { ready = 'off'; text = 'You switched their link off. They see nothing and get no alerts.'; }
      else if (r.active.length) { ready = 'on'; text = `Alerts on: ${[...new Set(r.active.map(a => CH[a.channel] || a.channel))].join(', ')}.`; }
      else if (r.pending.length) { ready = 'pending'; text = 'Email waiting for them to confirm. Until they do, nothing is emailed.'; }
      else { ready = 'off'; text = 'Alerts off. They see a missed check-in only if they open their link.'; }
      if (r.failed && r.failed.length && !r.active.length) text += ' An earlier alert subscription stopped working.';
      return `<li data-ready="${ready}"><span class="ready__dot" aria-hidden="true"></span><strong>${esc(name)} <span class="muted">· ${role === 'contact' ? 'first contact' : 'second contact'}</span></strong><p>${esc(text)}</p></li>`;
    };
    let alertLine = '';
    const latest = n.latest;
    if (latest) {
      const att = latest.attempts || [];
      const acc = att.filter(a => a.status === 'accepted' && a.step !== 'resolution');
      const res = att.filter(a => a.status === 'accepted' && a.step === 'resolution');
      const due = hhmm(latest.dueAt);
      const who = role => (role === 'contact' ? s.contactLabel : s.contact2Label || 'your second contact');
      const parts = [];
      if (latest.closedBy) {
        parts.push(latest.closedBy === 'receipt' ? `The ${due} check-in was missed; your check-in at ${hhmm(latest.closedAt)} closed it.` : `The ${due} check-in was missed; the shift ended at ${hhmm(latest.closedAt)}.`);
        parts.push(acc.length ? (res.length ? `${[...new Set(res.map(a => who(a.role)))].join(' and ')} ${res.length > 1 ? 'were' : 'was'} sent a follow-up.` : 'A follow-up to the people alerted is on its way.') : 'No alert had gone out.');
      } else {
        parts.push(`No check-in reached Kanpan by ${due}.`);
        parts.push(acc.length ? `Alert handed to the notification service for ${[...new Set(acc.map(a => who(a.role)))].join(' and ')}.` : 'No alert has been handed to a notification service.');
        if (latest.ackAt) parts.push(`${who(latest.ackRole || 'contact')} pressed “I’ve seen this” at ${hhmm(latest.ackAt)}. That means they saw the alert, nothing more.`);
        else if (latest.secondaryBlocked) parts.push(latest.secondaryBlocked === 'no_second_contact' ? 'There is no second contact to alert next.' : 'Your second contact’s link is off, so nobody else will be alerted.');
        else if (!latest.secondaryAt) parts.push(`If nobody acknowledges by ${hhmm(latest.escalateAt)}, ${who('contact2')} is alerted.`);
        if (latest.exhaustedAt) parts.push('The notification service kept failing; Kanpan stopped retrying.');
      }
      alertLine = `<p class="alertline" data-closed="${latest.closedBy ? 'true' : 'false'}">${esc(parts.join(' '))}</p>`;
    }
    box.innerHTML = `${nobodyCan ? '<p class="warnline">This Kanpan service has no alert channels set up, so nobody can be notified automatically. Your contacts see a missed check-in only on their link.</p>' : ''}
      <ul class="ready">${row('contact', s.contactLabel)}${s.contact2Label ? row('contact2', s.contact2Label) : ''}</ul>
      ${s.contact2Label ? '' : '<p class="muted">No second contact on this shift.</p>'}
      ${alertLine}
      <p class="muted">“Handed to the notification service” is not proof that a phone showed it or anyone read it.</p>`;
  }

  function renderRecent() {
    const ol = $('[data-s-recent]');
    if (!ol || !rider.tl) return;
    const v = L.contactLiveView(rider.tl, { fetchedAt: rider.tlAt, clientNow: rider.tlAt });
    const items = [...v.events].reverse().slice(0, 6);
    ol.innerHTML = items.map(e => `<li data-type="${esc(e.type)}"${e.outcome ? ` data-outcome="${esc(e.outcome)}"` : ''}><time class="num">${esc(e.time)}</time><div><strong>${esc(e.title)}</strong><p>${esc(e.detail)}</p></div></li>`).join('') || '<li><div><p>Nothing yet.</p></div></li>';
  }

  function onTimelineData(e) {
    if (!rider.state || !e.detail || !e.detail.session) return;
    rider.tl = e.detail; rider.tlAt = Date.now();
    renderContacts(); renderRecent(); renderEnv(); renderDims();
  }

  function assessInputs() {
    const s = rider.state;
    const n = rider.tl && rider.tl.notifications && rider.tl.notifications.latest;
    const st = envState();
    const env = rider.env && rider.env.exposure && rider.env.weather && rider.env.weather.reading ? { ...rider.env.exposure, status: rider.env.weather.status === 'current' ? rider.env.exposure.status : 'stale', ageMin: rider.env.weather.ageMin, demo: st === 'demo' } : null;
    const envReason = { none: 'no_zone', loading: 'loading', offline: 'offline', not_configured: 'not_configured', error: 'error', unavailable: 'provider_unavailable' }[st] || null;
    return {
      lang: rider.lang,
      envReason,
      env: profile().zone ? env : null,
      motion: rider.motion,
      delivery: rider.view ? rider.view.delivery : 'none',
      server: s ? { deadline: s.server.deadline, endedAt: s.server.endedAt, overdueAt: s.server.state === 'overdue' ? s.server.deadline : null, fetchedAt: s.server.fetchedAt + (s.offsetMs || 0) } : null,
      notifications: rider.tl && rider.tl.notifications ? {
        // Only confirmed, usable subscriptions count (never a pending email).
        subscribed: rider.tl.notifications.subscriptions.contact.length + rider.tl.notifications.subscriptions.contact2.length,
        ...(n && n.ver === rider.tl.session.deadlineVer ? { attempts: n.attempts.map(a => ({ status: a.status })), acknowledgedAt: n.ackAt, resolvedAt: n.resolvedAt } : { attempts: [] })
      } : null,
      heartbeat: null
    };
  }

  function renderDims() {
    const list = $('[data-s-dims]');
    if (!list || !rider.state) return;
    const a = A.assess(assessInputs(), L.serverNow(rider.state, Date.now()));
    const lang = rider.lang;
    const rows = ['deadline', 'delivery', 'escalation', 'environment', 'motion'].map(k => {
      const d = a.dimensions[k];
      const text = k === 'delivery' ? I.t('delivery_' + d.state, lang) : d.text;
      return `<li data-dim="${k}" data-state="${esc(d.state)}"><span class="dims__k">${esc(I.t('dim_' + k, lang))}</span><span class="dims__v">${esc(text)}${d.experimental ? ' <span class="tag tag--exp">exp.</span>' : ''}${d.stale ? ' <span class="warnline">(view may be out of date)</span>' : ''}</span></li>`;
    });
    list.innerHTML = rows.join('');
    // Reminders: spoken / vibrated once per change of headline.
    if (a.headline !== rider.lastHeadline) {
      if (a.headline === 'ENVIRONMENTAL_REMINDER' && rider.env && rider.env.weather && rider.env.weather.reading) {
        const r = rider.env.weather.reading;
        const m = Adv.message('environment', { temperatureC: r.temperatureC, windChillC: rider.env.weather.windChillC, zone: (W.zoneById(profile().zone) || {}).name ? W.zoneById(profile().zone).name[lang] : '' }, lang);
        banner(m.title, m.body, false);
        prefs() && prefs().speak(m.body, lang);
        vibrate([120, 80, 120]);
      }
      if (a.headline === 'CHECK_IN_REQUIRED') { const m = Adv.message('checkinRequest', { dueAt: rider.state.server.deadline }, lang); prefs() && prefs().speak(m.title + '. ' + m.body, lang); vibrate(200); }
      rider.lastHeadline = a.headline;
    }
    if (rider.pocket) renderPocket(a);
  }

  // Vibration only after the rider has touched the page (browsers block it otherwise).
  function vibrate(p) {
    try { if ((!navigator.userActivation || navigator.userActivation.hasBeenActive) && navigator.vibrate) navigator.vibrate(p); } catch { /* unsupported */ }
  }

  function banner(title, body, withCheckIn) {
    let b = $('[data-s-banner]');
    if (!b) {
      b = document.createElement('div');
      b.className = 'sbanner'; b.dataset.sBanner = ''; b.setAttribute('role', 'status');
      const anchor = $('[data-view="live"] .thumb');
      if (!anchor) return;
      anchor.parentNode.insertBefore(b, anchor);
    }
    b.innerHTML = `<p class="sbanner__t">${esc(title)}</p><p>${esc(body)}</p><div class="card__row">${withCheckIn ? '<button type="button" class="chip" data-s-banner-ci>Check in now</button>' : ''}<button type="button" class="chip chip--quiet" data-s-banner-x>Dismiss</button></div>`;
    b.hidden = false;
    const ci = $('[data-s-banner-ci]', b);
    if (ci) ci.addEventListener('click', () => { UI().tap('motion-prompt-button'); b.hidden = true; });
    $('[data-s-banner-x]', b).addEventListener('click', () => { b.hidden = true; });
  }

  // ---------- phone motion ----------
  function sensorStatusText(st) {
    const m = {
      idle: 'Off.', requesting: 'Asking for motion permission…', starting: 'Starting…', running: 'Running while this page is open and the screen is on.',
      stalled: 'Motion stopped arriving. The browser may have paused it. Motion evidence is unavailable.', suspended: 'Paused: the page is hidden. Motion evidence is unavailable until you return.',
      unsupported: 'This browser does not share motion. Nothing is being measured.', insecure: 'Motion needs a secure (HTTPS) page. Nothing is being measured.',
      denied: 'Motion permission was declined. Nothing is being measured.', stopped: 'Stopped.'
    };
    return m[st.state] || st.state;
  }

  async function startSensor() {
    stopSensor();
    rider.engine = S.createSensorEngine({ source: 'phone', capacity: 1024 });
    rider.tracker = E.createTracker();
    rider.engine.on(ev => { if (ev.type === 'state') { if (ev.state !== 'running' && rider.tracker) rider.motion = rider.tracker.sensorStopped(Date.now(), 'sensor_' + ev.state); renderSensor(); } });
    const ok = await rider.engine.start({ wakeLock: true });
    renderSensor();
    if (!ok) return;
    rider.analyzeTimer = setInterval(analyzeNow, 2000);
    rider.frameTimer = setInterval(sendFrames, 10000);
    const t = $('[data-s-sensor-toggle]'); t.setAttribute('aria-pressed', 'true'); t.textContent = I.t('sensorStop', rider.lang);
  }
  function stopSensor() {
    clearInterval(rider.analyzeTimer); clearInterval(rider.frameTimer);
    if (rider.engine) rider.engine.stop('stopped_by_user');
    rider.engine = null; rider.frames = [];
    if (rider.tracker) rider.motion = rider.tracker.sensorStopped(Date.now());
    const t = $('[data-s-sensor-toggle]'); if (t) { t.setAttribute('aria-pressed', 'false'); t.textContent = I.t('sensorStart', rider.lang); }
    renderSensor();
  }
  function analyzeNow() {
    if (!rider.engine) return;
    const st = rider.engine.status();
    const samples = rider.engine.samples();
    if (!samples.length) return;
    const res = D.analyzeWindow(samples);
    rider.motion = rider.tracker.push(res, { sensorRunning: st.monitoring });
    if (profile().shareMotion) { rider.frames.push(D.featureFrame(res, { shiftId: rider.state && rider.state.session.id, source: 'phone', motionState: rider.motion.state })); if (rider.frames.length > 15) rider.frames.shift(); }
    if (rider.motion.state === 'POSSIBLE_TREMOR' && rider.promptShownFor !== rider.motion.since) {
      rider.promptShownFor = rider.motion.since;
      const m = Adv.message('motion', {}, rider.lang);
      banner(m.title, m.body, true);
      prefs() && prefs().speak(m.body, rider.lang);
    }
    rider.lastResult = res;
    renderSensor();
  }
  async function sendFrames() {
    if (!rider.state || !profile().shareMotion || !rider.frames.length) return;
    const frames = rider.frames.splice(0, rider.frames.length);
    await api('POST', `/sessions/${rider.state.session.id}/frames`, { frames });
  }
  function renderSensor() {
    const box = $('[data-s-sensor-stats]'), status = $('[data-s-sensor-status]');
    if (!box) return;
    if (!rider.engine) { box.innerHTML = ''; status.textContent = 'Off. No motion is measured.'; return; }
    const st = rider.engine.status();
    const r = rider.lastResult;
    const q = r ? (r.status === 'ok' ? 'good' : 'rejected: ' + r.reasons.join(', ')) : '—';
    box.innerHTML = `<div><dt>Rate</dt><dd class="num">${fmt(st.timing.rateHz, 0)} Hz</dd></div><div><dt>Jitter (P95)</dt><dd class="num">${fmt(st.timing.dtP95Ms, 0)} ms</dd></div><div><dt>Quality</dt><dd>${esc(q)}</dd></div><div><dt>Pattern</dt><dd>${esc(rider.motion ? rider.motion.label : '—')}</dd></div><div><dt>Screen lock</dt><dd>${st.wake.supported ? (st.wake.held ? 'kept awake' : 'not held') : 'unsupported'}</dd></div>`;
    status.textContent = sensorStatusText(st);
  }

  // ---------- heartbeat ----------
  async function heartbeat() {
    if (!rider.state || rider.state.server.endedAt || document.hidden) return;
    const st = rider.engine ? rider.engine.status() : null;
    await api('POST', `/sessions/${rider.state.session.id}/heartbeat`, { sensor: st ? st.state : 'idle', visible: !document.hidden, wakeLock: !!(st && st.wake.held) || !!rider.wakeSentinel });
  }

  // ---------- Pocket Guard ----------
  async function openPocket() {
    const p = $('[data-pocket]');
    rider.pocket = true;
    p.hidden = false;
    document.documentElement.classList.add('pocket-on');
    if (navigator.wakeLock && !(rider.engine && rider.engine.status().wake.held)) {
      try { rider.wakeSentinel = await navigator.wakeLock.request('screen'); rider.wakeSentinel.addEventListener('release', () => { rider.wakeSentinel = null; renderDims(); }); } catch { rider.wakeSentinel = null; }
    }
    $('[data-pocket-exit]').focus();
    renderDims();
  }
  function closePocket() {
    rider.pocket = false;
    $('[data-pocket]').hidden = true;
    document.documentElement.classList.remove('pocket-on');
    try { rider.wakeSentinel && rider.wakeSentinel.release(); } catch { /* ignore */ }
    rider.wakeSentinel = null;
    $('[data-s-pocket]').focus();
  }
  function renderPocket(a) {
    const s = rider.state;
    if (!s) return;
    const d = a.dimensions.deadline;
    $('[data-pocket-state]').textContent = a.headline === 'MONITORING' ? (rider.lang === 'hi' ? 'निगरानी जारी' : 'Monitoring') : a.headline.replace(/_/g, ' ').toLowerCase().replace(/^./, c => c.toUpperCase());
    $('[data-pocket-detail]').textContent = d.text;
    $('[data-pocket-due]').textContent = `${rider.lang === 'hi' ? 'अगला चेक-इन' : 'Next check-in'} ${hhmm(s.server.deadline)}`;
    const warn = [];
    const held = !!rider.wakeSentinel || !!(rider.engine && rider.engine.status().wake.held);
    if (!navigator.wakeLock) warn.push('This browser cannot keep the screen on. If the phone locks, Kanpan stops measuring; your deadline still runs on the server.');
    else if (!held) warn.push('Screen may lock. If it does, motion and reminders stop; your deadline still runs on the server.');
    if (rider.engine && !rider.engine.running) warn.push('Motion sensing is not running.');
    if (!navigator.onLine) warn.push('No signal: check-ins will wait on this phone.');
    warn.push('Keeping the screen on uses battery.');
    $('[data-pocket-warn]').textContent = warn.join(' ');
  }
  function wirePocketExit() {
    const btn = $('[data-pocket-exit]');
    let timer = null;
    const start = e => { e.preventDefault(); btn.dataset.holding = 'true'; timer = setTimeout(() => { btn.dataset.holding = 'false'; closePocket(); }, 2000); };
    const cancel = () => { clearTimeout(timer); btn.dataset.holding = 'false'; };
    btn.addEventListener('pointerdown', start);
    ['pointerup', 'pointerleave', 'pointercancel'].forEach(t => btn.addEventListener(t, cancel));
    // Keyboard and switch users: a confirmation instead of a hold.
    btn.addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && confirm('Exit Pocket Guard?')) { e.preventDefault(); closePocket(); } });
    // Accidental touches elsewhere do nothing.
    $('[data-pocket]').addEventListener('pointerdown', e => { if (e.target !== btn) e.preventDefault(); });
  }

  // ---------- glove confirmation ----------
  let gTimer = null, gLeft = 0;
  function openGloveConfirm() {
    const g = $('[data-gconfirm]');
    if (!rider.state) return;
    g.hidden = false;
    gLeft = 15;
    $('[data-gconfirm-d]').textContent = rider.lang === 'hi' ? 'तीन दस्तक सुनी गईं। अभी कुछ नहीं भेजा गया।' : 'Three knocks heard. Nothing has been sent.';
    tickGlove();
    clearInterval(gTimer); gTimer = setInterval(tickGlove, 1000);
    $('[data-gconfirm-yes]').focus();
    prefs() && prefs().speak(rider.lang === 'hi' ? 'चेक-इन भेजें? स्क्रीन पर हाँ दबाएँ।' : 'Send a check-in? Press yes on the screen.', rider.lang);
  }
  function tickGlove() {
    gLeft--;
    $('[data-gconfirm-timer]').textContent = rider.lang === 'hi' ? `${gLeft} सेकंड में अपने आप रद्द` : `Cancels by itself in ${gLeft} s`;
    if (gLeft <= 0) closeGlove('timeout');
  }
  function closeGlove(why) {
    clearInterval(gTimer);
    $('[data-gconfirm]').hidden = true;
    if (why === 'yes') UI().tap('knock-confirmed');
  }

  // ---------- waypoints ----------
  function renderWay() {
    const box = $('[data-s-way]'), body = $('[data-s-way-body]');
    const z = profile().zone;
    box.hidden = !z;
    if (!z) return;
    const r = Way.forZone(z);
    const items = r.items.map(w => `<li><strong>${esc(w.location)}</strong> <span class="muted">${esc(w.code)} · ${esc(w.cluster)}</span><br><a href="${esc(Way.mapLink(w))}" rel="noopener noreferrer" target="_blank">Search on a map</a> <span class="muted">(opens an external site)</span></li>`).join('');
    body.innerHTML = `${r.stale ? '<p class="warnline">This list is more than 45 days old. Check before going.</p>' : ''}
      ${items ? `<ul class="waylist">${items}</ul>` : '<p>No verified places listed for this zone.</p>'}
      <p class="muted">${r.others} more DUSIB night shelters elsewhere in Delhi. Source: <a href="${esc(r.source.url)}" rel="noopener noreferrer">${esc(r.source.name)}</a>, checked ${esc(r.source.verifiedOn)}. Helpline ${esc(r.source.helpline)}.</p>
      <ul class="muted">${r.limits.map(l => `<li>${esc(l)}</li>`).join('')}</ul>`;
  }

  async function revoke(role) {
    if (!rider.state) return;
    if (!confirm(role === 'contact2' ? 'Turn off the second contact’s link? They will no longer see this shift or get alerts.' : 'Turn off your contact’s link? They will no longer see this shift or get alerts.')) return;
    const r = await api('POST', `/sessions/${rider.state.session.id}/revoke`, { role });
    const note = $('[data-l-note]');
    if (note) {
      const msg = r.ok ? 'Link turned off.' : (r.data && r.data.message) || 'Could not turn the link off.';
      note.textContent = msg;
      if (r.ok) setTimeout(() => { if (note.textContent === msg) note.textContent = ''; }, 6000);
    }
    if (r.ok) UI().refreshRider();
  }

  function renderSummary(sum) {
    const box = $('[data-s-summary]');
    if (!box) return;
    if (!sum) { box.hidden = true; return; }
    box.hidden = false;
    $('[data-s-summary-body]').innerHTML = `<dl class="envfacts">
      <div><dt>Length</dt><dd class="num">${sum.durationMin} min</dd></div><div><dt>Check-ins</dt><dd class="num">${sum.checkins}</dd></div>
      <div><dt>Late</dt><dd class="num">${sum.late}</dd></div><div><dt>Missed deadlines</dt><dd class="num">${sum.overdue}</dd></div>
      <div><dt>Alerts sent</dt><dd class="num">${sum.notificationsAccepted}</dd></div><div><dt>Said “cold”</dt><dd class="num">${sum.feel.cold + sum.feel.very_cold}</dd></div></dl>
      <p class="muted">Kept on this phone until you start another shift. On the server the shift is marked for deletion a day after its access expires.</p>`;
  }

  function onRider(e) {
    const { state, durable, view } = e.detail;
    const was = rider.state && rider.state.session.id;
    rider.state = state; rider.durable = durable; rider.view = view;
    if (!state) return;
    const lang = (state.profile && state.profile.lang) || 'en';
    if (lang !== rider.lang || was !== state.session.id) {
      if (was !== state.session.id) { rider.tl = null; rider.tlAt = 0; rider.env = null; rider.envFor = null; }
      rider.lang = lang; I.apply($('[data-view="live"]'), lang); renderWay(); refreshEnv(true); renderSummary(null); renderContacts();
    }
    const elapsed = L.duration(L.serverNow(state, Date.now()) - state.session.startedAt);
    const el = $('[data-s-elapsed]');
    if (el) el.textContent = elapsed;
    // The winter card's "out on shift" clock ticks with the page.
    const shiftClock = $('[data-s-env-body] .envshift dd.num');
    if (shiftClock) shiftClock.textContent = elapsed;
    renderDims();
  }

  // ================= contact =================
  const contact = { cfg: null, subs: [], tl: null, id: null, token: null, viewedFor: null };
  async function contactCfg() {
    if (contact.cfg) return contact.cfg;
    const r = await UI().call('GET', '/notifications/config');
    contact.cfg = r.ok ? r.data : { webPush: null, email: false, local: false };
    return contact.cfg;
  }
  async function refreshSubs() {
    if (!contact.id) return;
    const r = await UI().call('GET', `/sessions/${contact.id}/notifications`, { token: contact.token });
    contact.subs = r.ok ? r.data.subscriptions : [];
    renderSubs();
  }
  function renderSubs() {
    const ul = $('[data-w-subs]'), st = $('[data-w-alerts-status]');
    // An email address only counts once its owner confirmed it with the
    // provider; until then it is listed separately and never called "on".
    const on = contact.subs.filter(s => s.status === 'active');
    const pending = contact.subs.filter(s => s.status === 'pending_confirmation');
    const name = s => (s.channel === 'webpush' ? 'push alerts on a device' : s.channel === 'email' ? 'email' : 'local test sink');
    st.textContent = on.length ? `On: ${on.map(name).join(', ')}.${pending.length ? ' Email is waiting for you to confirm it.' : ''}`
      : pending.length ? 'Not on yet. Email is waiting for you to confirm it from your inbox. Until then nothing is emailed.'
        : 'Off. You are alerted only while this page is open.';
    ul.innerHTML = [...on, ...pending].map(s => `<li data-status="${esc(s.status)}">${esc(name(s))} · ${s.status === 'active' ? 'on' : 'waiting for your confirmation'} <button type="button" class="btn-text" data-unsub="${esc(s.subId)}">switch off</button></li>`).join('');
    ul.querySelectorAll('[data-unsub]').forEach(b => b.addEventListener('click', async () => { await UI().call('POST', `/sessions/${contact.id}/notifications/unsubscribe`, { token: contact.token, body: { subId: b.dataset.unsub } }); refreshSubs(); UI().refreshWatch(); }));
  }
  async function subscribe(channel) {
    const consent = $('[data-w-consent]').checked;
    const st = $('[data-w-alerts-status]');
    if (!consent) { st.textContent = 'Tick the box to agree to alerts first.'; $('[data-w-consent]').focus(); return; }
    const cfg = await contactCfg();
    let body = { channel, consent: true, lang: document.documentElement.lang === 'hi' ? 'hi' : 'en', test: true };
    if (channel === 'webpush') {
      if (!('serviceWorker' in navigator) || !('PushManager' in window)) { st.textContent = 'This browser cannot receive push alerts. On iPhone, add Kanpan to the Home Screen first (iOS 16.4+).'; return; }
      try {
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') { st.textContent = 'Notifications were not allowed, so push alerts are off.'; return; }
        const reg = await navigator.serviceWorker.ready;
        const key = Uint8Array.from(atob(cfg.webPush.publicKey.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((cfg.webPush.publicKey.length + 3) % 4)), c => c.charCodeAt(0));
        const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
        body.subscription = sub.toJSON();
      } catch (err) { st.textContent = 'Push alerts could not be set up on this device (' + (err && err.name || 'error') + ').'; return; }
    }
    if (channel === 'email') {
      const f = $('[data-w-email-form]');
      f.hidden = false; f.querySelector('input').focus();
      return;
    }
    const r = await UI().call('POST', `/sessions/${contact.id}/notifications/subscribe`, { token: contact.token, body });
    st.textContent = r.ok ? (channel === 'local' ? 'Local test alerts on. They go to the developer outbox, not to a phone.' : 'Alerts on. A test alert was handed to the push service.') : (r.data && r.data.message) || 'Could not switch alerts on.';
    refreshSubs();
    // The facts box comes from the timeline; refresh it now instead of at the next poll.
    if (r.ok) UI().refreshWatch();
  }
  async function ack() {
    const r = await UI().call('POST', `/sessions/${contact.id}/acknowledge`, { token: contact.token });
    $('[data-w-ack-text]').textContent = r.ok ? `Recorded at ${hhmm(r.data.ackAt)}.` : (r.data && r.data.message) || 'Could not record that.';
    UI().refreshWatch();
  }
  // Human words for each alert attempt. "Handed over" is the strongest claim
  // Kanpan can make: a provider accepted it. Nobody can see a phone show it.
  const ATT = {
    sending: 'being handed to the notification service',
    accepted: 'handed to the notification service',
    retrying: 'not accepted yet; Kanpan is retrying',
    failed: 'could not be delivered',
    gone: 'that device or address no longer takes alerts',
    not_sent: 'not sent'
  };
  const WHY_NOT = {
    rider_checked_in: 'a check-in arrived first', rider_checked_in_late: 'a check-in arrived first', shift_ended: 'the shift had ended',
    acknowledged: 'someone had already pressed “I’ve seen this”', link_revoked: 'the rider switched that link off', subscription_removed: 'alerts were switched off',
    no_second_contact: 'there is no second contact', second_contact_link_revoked: 'the rider switched the second link off'
  };
  const CHN = { webpush: 'push', email: 'email', local: 'local test' };
  function renderReach(tl) {
    const box = $('[data-w-reach]');
    if (!box) return;
    if (!tl || !tl.notifications) { box.innerHTML = '<p class="muted">Unknown until Kanpan answers.</p>'; return; }
    const n = tl.notifications, rd = n.readiness || {}, s = tl.session;
    const me = tl.role;
    const label = role => (role === 'contact' ? s.contactLabel : s.contact2Label || 'Second contact') + (role === me ? ' (you)' : '');
    const row = role => {
      const r = rd[role];
      if (!r || !r.exists) return '';
      const st = r.revoked ? ['off', 'link switched off by the rider'] : r.active.length ? ['on', `alerts on (${[...new Set(r.active.map(a => CHN[a.channel] || a.channel))].join(', ')})`] : r.pending.length ? ['pending', 'email not confirmed yet, so nothing is emailed'] : ['off', 'alerts not switched on'];
      return `<li data-ready="${st[0]}"><span class="ready__dot" aria-hidden="true"></span><strong>${esc(label(role))}</strong><p>${esc(st[1])}</p></li>`;
    };
    const anyOn = ['contact', 'contact2'].some(r => rd[r] && !rd[r].revoked && rd[r].active.length);
    const noChannels = n.channels && !n.channels.webPush && !n.channels.email && !n.channels.local;
    let html = `<ul class="ready ready--paper">${row('contact')}${row('contact2')}</ul>`;
    if (!s.contact2Label) html += '<p class="muted">This shift has no second contact.</p>';
    if (noChannels) html += '<p class="warnline">This Kanpan service has no alert channels set up. Nobody is alerted automatically; a missed check-in shows only on this page.</p>';
    else if (!anyOn) html += '<p class="warnline">Nobody has alerts switched on, so Kanpan cannot alert anyone automatically. A missed check-in shows here when this page is open.</p>';
    const L2 = n.latest;
    if (L2) {
      const att = (L2.attempts || []).slice().sort((a, b) => (a.at || 0) - (b.at || 0));
      const items = att.map(a => `<li data-status="${esc(a.status)}"><time class="num">${a.at ? hhmm(a.at) : ''}</time> ${esc(a.step === 'resolution' ? 'Follow-up' : a.step === 'secondary' ? 'Second-contact alert' : 'Alert')} to ${esc(label(a.role))} by ${esc(CHN[a.channel] || a.channel)}: ${esc(ATT[a.status] || a.status)}${a.status === 'not_sent' && a.detail && WHY_NOT[a.detail] ? ' because ' + esc(WHY_NOT[a.detail]) : ''}</li>`);
      if (L2.ackAt) items.push(`<li data-status="ack"><time class="num">${hhmm(L2.ackAt)}</time> ${esc(label(L2.ackRole || 'contact'))} pressed “I’ve seen this”. That records that the alert was seen, not that anyone is fine.</li>`);
      if (L2.exhaustedAt) items.push(`<li data-status="failed"><time class="num">${hhmm(L2.exhaustedAt)}</time> The notification service kept failing, so Kanpan stopped retrying. This page still shows the missed check-in.</li>`);
      html += `<h3 class="reach__h">For the missed ${hhmm(L2.dueAt)} deadline${L2.closedBy === 'receipt' ? ` · closed by a check-in at ${hhmm(L2.closedAt)}` : L2.closedBy ? ` · shift ended ${hhmm(L2.closedAt)}` : ''}</h3>${items.length ? `<ol class="attempts">${items.join('')}</ol>` : '<p class="muted">No alert attempts: nobody had a working alert channel.</p>'}`;
    }
    box.innerHTML = html;
  }

  function onWatch(e) {
    const { id, token, tl } = e.detail;
    if (id !== contact.id) { contact.id = id; contact.token = token; contact.subs = []; if (id) { refreshSubs(); rememberWatch(id); contactCfg().then(showChannels); } }
    contact.tl = tl;
    const n = tl && tl.notifications && tl.notifications.latest;
    const box = $('[data-w-ack]');
    const open = !!(n && !n.ackAt && !n.closedBy && !n.resolvedAt && tl.session.deadlineVer === n.ver && !tl.session.endedAt);
    box.hidden = !open;
    const count = $('[data-w-ack-count]');
    if (open) {
      const s = tl.session, now = (e.detail.view && e.detail.view.now) || Date.now();
      $('[data-w-ack-text]').textContent = `No check-in from ${s.riderLabel} reached Kanpan by ${hhmm(n.dueAt)}.`;
      let c = '';
      if (n.secondaryAt) c = `${s.contact2Label || 'The second contact'} was also alerted at ${hhmm(n.secondaryAt)}.`;
      else if (n.secondaryBlocked) c = n.secondaryBlocked === 'no_second_contact' ? 'There is no second contact to alert next.' : `${s.contact2Label || 'The second contact'}’s link is switched off, so nobody else will be alerted.`;
      else if (tl.role === 'contact2') c = `If nobody presses “I’ve seen this”, Kanpan alerts you as the second contact.`;
      else {
        const left = n.escalateAt - now;
        c = left > 0 ? `${s.contact2Label} will be alerted in ${L.duration(left)} (at ${hhmm(n.escalateAt)}) unless someone presses “I’ve seen this”.` : `${s.contact2Label} is being alerted now.`;
      }
      count.textContent = c; count.hidden = !c;
      $('[data-w-ack-explain]').textContent = (n.secondaryBlocked || n.secondaryAt ? '' : 'Pressing it stops Kanpan alerting the second contact about this missed check-in. ') + 'It tells Kanpan, and later the rider, that you saw the alert. It does not mean anyone is fine, and Kanpan keeps watching the next deadline.';
    }
    if (n && tl.role !== 'rider' && contact.viewedFor !== n.ver && /[?&]from=alert/.test(location.search)) { contact.viewedFor = n.ver; UI().call('POST', `/sessions/${id}/notifications/viewed`, { token, body: { ver: n.ver } }); }
    // Re-render the slower panels only when the timeline itself changed,
    // not on every one-second tick.
    if (tl !== contact.renderedTl) { contact.renderedTl = tl; renderReach(tl); renderExtra(tl); }
  }
  function renderExtra(tl) {
    const extra = $('[data-w-extra]');
    const hb = tl && tl.telemetry && tl.telemetry.heartbeat;
    const mo = tl && tl.telemetry && tl.telemetry.motion;
    extra.innerHTML = tl ? `
      <div><dt>${esc(tl.session.riderLabel)}’s Kanpan page</dt><dd>${hb ? (hb.missing ? `Stopped reporting at ${hhmm(hb.lastAt)} <span class="muted">(screen locked or no signal; Kanpan doesn’t know why)</span>` : `Open, last signal ${hhmm(hb.lastAt)}`) : '<span class="muted">No “page open” signals</span>'}</dd></div>
      ${mo ? `<div><dt>Motion <span class="tag tag--exp">experimental</span></dt><dd>${esc(mo.phoneReported || 'no pattern reported')} <span class="muted">(${mo.valid}/${mo.windows} usable windows)</span></dd></div>` : ''}` : '';
  }
  function showChannels(cfg) {
    $('[data-w-sub="webpush"]').hidden = !cfg.webPush;
    $('[data-w-sub="email"]').hidden = !cfg.email;
    $('[data-w-sub="local"]').hidden = !cfg.local;
    if (!cfg.webPush && !cfg.email && !cfg.local) $('[data-w-alerts-status]').textContent = 'This Kanpan service has no alert channels configured. Keep this page open instead.';
  }
  // So a notification click can reopen the right shift without putting the
  // token in the notification itself.
  // The link (with its token) stays only on this contact's device, and only
  // for 24 hours, the longest a shift link can work.
  function rememberWatch(id) {
    try {
      const now = Date.now(), m = JSON.parse(localStorage.getItem('kanpan.watch.links') || '{}');
      for (const k of Object.keys(m)) if (!m[k] || typeof m[k] !== 'object' || now - m[k].at > 24 * 3600000) delete m[k];
      m[id] = { hash: location.hash, at: now };
      localStorage.setItem('kanpan.watch.links', JSON.stringify(m));
    } catch { /* memory only */ }
  }

  // ================= wiring =================
  function init() {
    const zs = $('[data-s-zones]');
    if (zs) for (const z of W.ZONES) { const o = document.createElement('option'); o.value = z.id; o.textContent = z.name.en; zs.appendChild(o); }
    window.addEventListener('kanpan:rider', onRider);
    window.addEventListener('kanpan:watch', onWatch);
    window.addEventListener('kanpan:glove-pattern', openGloveConfirm);
    window.addEventListener('kanpan:ended', e => { stopSensor(); renderSummary(e.detail && e.detail.summary); });
    const tog = $('[data-s-sensor-toggle]');
    if (tog) tog.addEventListener('click', () => (rider.engine ? stopSensor() : startSensor()));
    const pk = $('[data-s-pocket]');
    if (pk) pk.addEventListener('click', openPocket);
    if ($('[data-pocket-exit]')) wirePocketExit();
    if ($('[data-gconfirm-yes]')) { $('[data-gconfirm-yes]').addEventListener('click', () => closeGlove('yes')); $('[data-gconfirm-no]').addEventListener('click', () => closeGlove('no')); }
    document.querySelectorAll('[data-s-revoke]').forEach(b => b.addEventListener('click', () => revoke(b.dataset.sRevoke)));
    document.querySelectorAll('[data-w-sub]').forEach(b => b.addEventListener('click', () => subscribe(b.dataset.wSub)));
    const ef = $('[data-w-email-form]');
    if (ef) ef.addEventListener('submit', async ev => {
      ev.preventDefault();
      if (!$('[data-w-consent]').checked) return subscribe('email');
      const r = await UI().call('POST', `/sessions/${contact.id}/notifications/subscribe`, { token: contact.token, body: { channel: 'email', email: ef.email.value, consent: true } });
      $('[data-w-alerts-status]').textContent = r.ok ? 'Check your inbox and confirm. Nothing is sent until you do.' : (r.data && r.data.message) || 'Could not set up email alerts.';
      ef.hidden = !r.ok ? false : true; refreshSubs();
    });
    const ab = $('[data-w-ack-btn]');
    if (ab) ab.addEventListener('click', ack);
    window.addEventListener('kanpan:rider-timeline', onTimelineData);
    // The timeline arrives from live-ui.js's own poll; no second request.
    setInterval(() => { if (document.body.dataset.route === 'live' && rider.state) refreshEnv(false); }, 30000);
    setInterval(() => { if (document.body.dataset.route === 'live') heartbeat(); }, 60000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden && rider.state) { heartbeat(); refreshEnv(false); } });
  }
  window.kanpanShiftUI = { init, _rider: rider };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
