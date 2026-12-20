// Evidence lab: runs the full pipeline (dsp.js → lib/evidence.js) on a chosen
// source and shows every intermediate step, plus the validation toolkit's
// recorder. Sources are labelled everywhere: SYNTHETIC (motion-sim.js),
// RECORDED (a replayed trace file) or PHONE (this device, live). A synthetic
// source is never used when the phone sensor is unavailable.
(function () {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const D = window.kanpanDSP, S = window.kanpanSensor, E = window.kanpanEvidence, M = window.kanpanMotionSim;
  const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (v, d = 2) => (v == null || !Number.isFinite(v) ? '—' : v.toFixed(d));
  const REC_KEY = 'kanpan.recordings.v1';
  const TRACE_SCHEMA = 'kanpan.trace.v1';

  let run = null; // { kind, label, engine, timer, tracker, rows: [], last }

  // ---------- canvas helpers ----------
  function canvas(el) {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = el.clientWidth || 600, h = Number(el.getAttribute('height')) || 120;
    if (el.width !== Math.round(w * dpr)) { el.width = Math.round(w * dpr); el.height = Math.round(h * dpr); el.style.height = h + 'px'; }
    const g = el.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { g, w, h };
  }
  const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#888';

  function drawRaw(samples) {
    const el = $('[data-draw]'); if (!el) return;
    const { g, w, h } = canvas(el);
    g.clearRect(0, 0, w, h);
    if (!samples.length) return;
    const t1 = samples[samples.length - 1].t, t0 = t1 - 8000;
    const pts = samples.filter(s => s.t >= t0);
    const colors = [css('--chai'), css('--cobalt-soft'), css('--ok-n')];
    ['x', 'y', 'z'].forEach((k, i) => {
      const vals = pts.map(p => p[k]);
      const mean = vals.reduce((a, b) => a + b, 0) / Math.max(1, vals.length);
      const span = Math.max(0.5, ...vals.map(v => Math.abs(v - mean)));
      const lane = h / 3, mid = lane * i + lane / 2;
      g.strokeStyle = colors[i]; g.lineWidth = 1.2; g.beginPath();
      pts.forEach((p, j) => { const x = (p.t - t0) / 8000 * w, y = mid - (p[k] - mean) / span * lane * 0.45; j ? g.lineTo(x, y) : g.moveTo(x, y); });
      g.stroke();
      g.fillStyle = colors[i]; g.font = '11px ui-monospace, monospace'; g.fillText(`${k}  mean ${mean.toFixed(2)} m/s²  ±${span.toFixed(2)}`, 6, lane * i + 12);
    });
  }

  function drawSpec(rows) {
    const el = $('[data-dspec]'); if (!el) return;
    const { g, w, h } = canvas(el);
    g.fillStyle = css('--night'); g.fillRect(0, 0, w, h);
    const cols = rows.slice(-60), cw = w / 60;
    let max = 1e-12;
    for (const r of cols) if (r.values) for (const v of r.values) max = Math.max(max, v);
    cols.forEach((r, i) => {
      const x = (60 - cols.length + i) * cw;
      if (!r.values) { g.fillStyle = 'rgba(255,159,128,.25)'; g.fillRect(x, 0, cw, h); return; } // rejected window: hatched red
      const bh = h / r.values.length;
      r.values.forEach((v, b) => {
        const db = 10 * Math.log10(v / max + 1e-12); // 0 dB = max
        const a = Math.max(0, Math.min(1, (db + 50) / 50));
        g.fillStyle = `rgba(242,169,59,${a.toFixed(3)})`;
        g.fillRect(x, h - (b + 1) * bh, cw + 0.5, bh + 0.5);
      });
    });
    g.strokeStyle = 'rgba(197,200,224,.35)'; g.setLineDash([3, 3]);
    g.fillStyle = 'rgba(197,200,224,.8)'; g.font = '10px ui-monospace, monospace';
    for (const hz of [1, 3, 4, 12, 15, 22]) { const y = h - hz / 24 * h; g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke(); g.fillText(hz + ' Hz', 4, y - 2); }
    g.setLineDash([]);
  }

  function drawJitter(samples) {
    const el = $('[data-djit]'); if (!el) return;
    const { g, w, h } = canvas(el);
    g.clearRect(0, 0, w, h);
    const bins = D.dtHistogram(samples.slice(-600), { binMs: 1, maxMs: 60 }).map(b => b.count);
    const max = Math.max(1, ...bins);
    const bw = w / bins.length;
    g.fillStyle = css('--cobalt-soft');
    bins.forEach((c, i) => { const bh = c / max * (h - 14); g.fillRect(i * bw, h - 12 - bh, Math.max(1, bw - 1), bh); });
    g.fillStyle = 'rgba(197,200,224,.8)'; g.font = '10px ui-monospace, monospace';
    for (const ms of [0, 10, 20, 40, 60]) g.fillText(ms + ' ms', Math.min(w - 34, ms * bw), h - 1);
  }

  function bands(res) {
    const box = $('[data-dbands]'); if (!box) return;
    if (!res || res.status !== 'ok') { box.innerHTML = '<p class="muted">No usable window.</p>'; return; }
    const b = res.features.bands, tot = (b.posture || 0) + (b.total || 0);
    const rows = [['Posture <1 Hz', b.posture], ['Gait 1–3 Hz', b.gait], ['Candidate tremor 4–12 Hz', b.tremor], ['Vehicle 15–22 Hz', b.vehicle]];
    box.innerHTML = rows.map(([n, v]) => {
      const pct = v == null || tot <= 0 ? null : 100 * v / tot;
      return `<div class="dband"><span>${n}</span><span class="dband__bar"><i style="width:${pct == null ? 0 : Math.max(0.5, pct).toFixed(1)}%"></i></span><span class="num">${pct == null ? 'n/a' : pct.toFixed(1) + '%'}</span></div>`;
    }).join('');
  }

  // Plain words for the tracker's state and the reason it is in it. An
  // abstention (INSUFFICIENT / UNAVAILABLE) is never worded as a finding.
  const WHY = {
    not_calibrated: 'No noise floor yet: the detector needs a few still windows before it can tell a line from noise, so it is not deciding anything.',
    sensor_not_running: 'The sensor is not running, so nothing is measured.',
    criteria_not_met: 'Calibrated, enough usable data, and the windows did not meet every criterion.',
  };
  function stateWords(ev) {
    if (!ev) return { head: '—', why: '' };
    const r = ev.reason || '';
    if (ev.state === 'UNAVAILABLE') return { head: 'Abstaining: no sensor data', why: WHY.sensor_not_running };
    if (ev.state === 'INSUFFICIENT') {
      if (r === 'not_calibrated') return { head: 'Abstaining: not calibrated', why: WHY.not_calibrated };
      const cov = /^coverage_(\d+)pct$/.exec(r);
      return { head: 'Abstaining: not enough usable data', why: cov ? `Only ${cov[1]}% of the last 30 s was usable (needs 80%).` : 'Too little usable data to decide.' };
    }
    if (ev.state === 'NO_PATTERN') return { head: 'No persistent pattern in the last 30 s', why: /^no_candidate_for_/.test(r) ? 'No candidate window for 60 s, so the earlier pattern was released (hysteresis).' : WHY.criteria_not_met };
    return { head: 'Possible repetitive tremor (experimental)', why: `${ev.evidence ? ev.evidence.candidateSeconds : '?'} s of candidate windows in the last 30 s. This is a spectral pattern, not a diagnosis; it may only suggest a voluntary check-in.` };
  }

  function explain(res, ev) {
    const box = $('[data-ddecision]'); if (!box) return;
    if (!ev) { box.innerHTML = ''; return; }
    const w = ev.window || {};
    const reasons = (w.reasons || []).map(r => `<code>${esc(r)}</code>`).join(' ');
    const sw = stateWords(ev);
    box.dataset.state = ev.state;
    box.dataset.abstain = String(!!ev.abstaining);
    box.innerHTML = `<p class="decision__state">${esc(sw.head)}</p>
      <p>${esc(sw.why)}</p>
      <p>This window: <strong>${esc((w.activity || 'unknown').replace(/_/g, ' '))}</strong> ${reasons ? '· ' + reasons : ''}</p>
      ${ev.evidence ? `<p>Evidence: ${ev.evidence.candidateSeconds} s of candidate windows in the last ${ev.evidence.rollingSeconds} s (needs ${ev.evidence.requiredSeconds} s); ${Math.round(ev.evidence.coverage * 100)}% of the window usable (needs 80%). Thresholds in use: ${ev.context === 'walking' || ev.context === 'vehicle' || ev.context === 'handling' ? 'stricter (' + esc(ev.context) + ' context)' : 'default'}. Noise floor: ${ev.floor ? 'calibrated' : 'not calibrated yet (needs still windows), so the detector abstains'}.</p>` : ''}
      <p class="muted">Experimental thresholds: P<sub>tremor</sub>/P<sub>total</sub> ≥ ${E.DEFAULTS.tremorShare} (≥ ${E.DEFAULTS.tremorShareContext} while walking, in a vehicle or handling), P<sub>tremor</sub>/P<sub>gait</sub> ≥ ${E.DEFAULTS.tremorGait}, prominence ≥ ${E.DEFAULTS.minProminenceDb} dB, Q ≥ ${E.DEFAULTS.minQ}, entropy ≤ ${E.DEFAULTS.maxEntropy}, ≥ ${E.DEFAULTS.minSnrDb} dB above the floor. Not validated on people.</p>`;
  }

  // First-level summary: source, observation, quality, calibration, decision.
  function summary(res, ev, st) {
    const set = (sel, v, attr) => { const el = $(sel); if (el) { el.textContent = v; if (attr) for (const [k, x] of Object.entries(attr)) el.dataset[k] = x; } };
    if (!run) { set('[data-dsum-src]', 'None chosen'); for (const k of ['quality', 'cal', 'decision']) set(`[data-dsum-${k}]`, '—'); set('[data-dsum-obs]', ''); return; }
    set('[data-dsum-src]', run.label, { kind: run.kind });
    const f = res && res.status === 'ok' ? res.features : null;
    set('[data-dsum-quality]', !res ? 'Waiting for a full 4 s window' : res.status === 'ok' ? `Usable · ${st ? fmt(st.rateHz, 0) + ' samples/s' : ''}` : `Rejected: ${(res.reasons || []).join(', ').replace(/_/g, ' ')}`, { ok: String(!!f) });
    set('[data-dsum-cal]', ev && ev.calibrated ? 'Noise floor calibrated' : 'Not calibrated yet', { ok: String(!!(ev && ev.calibrated)) });
    const sw = stateWords(ev);
    set('[data-dsum-decision]', sw.head, { abstain: String(!!(ev && ev.abstaining)) });
    const act = ev && ev.window ? ev.window.activity : null;
    const obs = !f ? (res ? 'This window could not be analysed.' : 'Collecting the first window.')
      : act === 'stationary' ? 'The phone is almost still.'
        : act === 'walking' ? `Mostly slow, rhythmic movement around ${fmt(f.peakHz, 1)} Hz, like walking.`
          : act === 'vehicle' ? 'Mostly fast vibration above 15 Hz, like an engine.'
            : act === 'handling' ? 'Large, irregular movement, like the phone being handled.'
              : act === 'candidate_tremor' ? `A narrow, steady line at ${fmt(f.peakHz, 1)} Hz stands out from the noise.`
                : `No clear category. Strongest frequency ${fmt(f.peakHz, 1)} Hz.`;
    set('[data-dsum-obs]', `What the signal shows: ${obs}`);
  }

  function drawPsd(res) {
    const el = $('[data-dpsd]'); if (!el) return;
    const { g, w, h } = canvas(el);
    g.clearRect(0, 0, w, h);
    if (!res || res.status !== 'ok') return;
    const { spectrum, df, peakHz } = res.features;
    const n = Math.min(spectrum.length, Math.floor(25 / df) + 1);
    let max = 1e-12; for (let k = 1; k < n; k++) max = Math.max(max, spectrum[k]);
    const y = v => { const db = 10 * Math.log10(v / max + 1e-12); return Math.min(h - 12, Math.max(2, (-db / 60) * (h - 14))); };
    g.fillStyle = 'rgba(142,156,240,.12)'; g.fillRect(4 / 25 * w, 0, 8 / 25 * w, h - 12); // candidate band
    g.strokeStyle = css('--chai'); g.lineWidth = 1.4; g.beginPath();
    for (let k = 0; k < n; k++) { const x = k * df / 25 * w; k ? g.lineTo(x, y(spectrum[k])) : g.moveTo(x, y(spectrum[k])); }
    g.stroke();
    g.fillStyle = 'rgba(197,200,224,.85)'; g.font = '10px ui-monospace, monospace';
    for (const hz of [0, 3, 4, 6, 12, 15, 22]) g.fillText(hz + '', Math.min(w - 12, hz / 25 * w + 1), h - 1);
    g.fillText('0 dB = strongest · 60 dB range · shaded 4–12 Hz', 6, 11);
    if (Number.isFinite(peakHz)) { const x = peakHz / 25 * w; g.strokeStyle = css('--cream'); g.setLineDash([2, 3]); g.beginPath(); g.moveTo(x, 14); g.lineTo(x, h - 12); g.stroke(); g.setLineDash([]); g.fillText('peak ' + peakHz.toFixed(2) + ' Hz', Math.min(w - 90, x + 3), 24); }
  }

  function persistence(ev) {
    const box = $('[data-dpersist]'); if (!box) return;
    if (!ev || !ev.evidence) { box.innerHTML = '<p class="muted">No evidence yet.</p>'; return; }
    const e = ev.evidence, req = e.requiredSeconds, roll = e.rollingSeconds;
    const pct = v => Math.min(100, Math.round(100 * v / roll));
    box.innerHTML = `<div class="dband"><span>Candidate seconds</span><span class="dband__bar"><i style="width:${pct(e.candidateSeconds)}%"></i><b style="left:${pct(req)}%"></b></span><span class="num">${e.candidateSeconds}/${req} s</span></div>
      <div class="dband"><span>Usable coverage</span><span class="dband__bar"><i style="width:${Math.round(100 * e.coverage)}%"></i><b style="left:80%"></b></span><span class="num">${Math.round(100 * e.coverage)}%</span></div>
      <p class="muted">Markers show the thresholds (${req} s of ${roll} s; 80% coverage). Once reported, the pattern is held until 60 s pass with no candidate window, so it cannot flicker on and off.</p>`;
  }

  function metrics(res, st) {
    const box = $('[data-dmetrics]'); if (!box) return;
    const f = res && res.status === 'ok' ? res.features : null;
    const cells = [
      ['Rate', st ? fmt(st.rateHz, 1) + ' Hz' : '—'], ['Interval median / P95', st ? `${fmt(st.dtMedianMs, 1)} / ${fmt(st.dtP95Ms, 1)} ms` : '—'],
      ['Grid', res && res.fs ? res.fs + ' Hz' : '—'], ['Quality', res ? (res.status === 'ok' ? 'usable' : 'rejected') : '—'],
      ['Peak', f ? fmt(f.peakHz, 2) + ' Hz' : '—'], ['Prominence', f ? fmt(f.prominenceDb, 1) + ' dB' : '—'], ['Sharpness Q', f ? fmt(f.sharpnessQ, 1) : '—'],
      ['Spectral entropy', f ? fmt(f.entropy, 2) : '—'], ['RMS', f ? fmt(f.rms, 3) + ' m/s²' : '—'],
      ['R_shiver = P_tremor/P_total', f ? fmt(f.ratios.tremorTotal, 2) : '—'], ['R_gait = P_tremor/P_gait', f ? (f.ratios.tremorGait === Infinity ? '∞ (no gait power)' : fmt(f.ratios.tremorGait, 2)) : '—'],
      ['Compute', res && res.computeMs != null ? fmt(res.computeMs, 2) + ' ms' : '—']
    ];
    box.innerHTML = cells.map(([k, v]) => `<div><dt>${k}</dt><dd class="num">${v}</dd></div>`).join('');
  }

  function text(res, ev, st) {
    const box = $('[data-dtext]'); if (!box) return;
    const f = res && res.status === 'ok' ? res.features : null;
    box.innerHTML = `<p>Source: ${esc(run ? run.label : 'none')}. ${st ? `Measured rate ${fmt(st.rateHz, 1)} samples/s, P95 interval ${fmt(st.dtP95Ms, 1)} ms, ${st.gaps} gaps.` : ''}</p>
      <p>${res ? (res.status === 'ok' ? `Latest window usable. Peak ${fmt(f.peakHz, 2)} Hz, ${fmt(100 * (f.ratios.tremorTotal || 0), 1)}% of power in 4–12 Hz, ${fmt(100 * (f.ratios.gaitTotal || 0), 1)}% in 1–3 Hz, prominence ${fmt(f.prominenceDb, 1)} dB.` : `Latest window rejected: ${(res.reasons || []).join(', ')}.`) : 'No window yet.'}</p>
      <p>${ev ? `Detector state: ${stateWords(ev).head}. ${ev.evidence ? `${ev.evidence.candidateSeconds} of the last ${ev.evidence.rollingSeconds} s were candidate windows.` : ''}` : ''}</p>`;
  }

  // ---------- runs ----------
  // Every source change wipes every panel, so results from one source can
  // never be read as belonging to another (e.g. synthetic shown as phone).
  function clearPanels(note) {
    for (const sel of ['[data-draw]', '[data-dspec]', '[data-djit]', '[data-dpsd]']) { const el = $(sel); if (el) { const { g, w, h } = canvas(el); g.clearRect(0, 0, w, h); } }
    bands(null); metrics(null, null); text(null, null, null); drawPsd(null); persistence(null); summary(null, null, null);
    const d = $('[data-ddecision]'); if (d) { d.dataset.state = 'UNAVAILABLE'; d.innerHTML = note ? `<p class="decision__state">Monitoring unavailable</p><p>${esc(note)}</p>` : ''; }
    const c = $('[data-dclock]'); if (c) c.textContent = '';
  }
  function stopRun() {
    clearPanels('');
    if (!run) return;
    clearInterval(run.timer);
    if (run.replay) run.replay.stop();
    if (run.engine) run.engine.stop('stopped_by_user');
    run = null;
    document.querySelectorAll('[data-dsrc]').forEach(b => b.setAttribute('aria-pressed', 'false'));
  }

  const detailOpen = () => { const d = $('[data-ddetail]'); return !d || d.open; };
  function step() {
    if (!run) return;
    const samples = run.engine.samples();
    const st = run.engine.status();
    drawRaw(samples);
    drawJitter(samples);
    if (samples.length < 2 || (run.kind === 'phone' && !st.monitoring)) {
      $('[data-dclock]').textContent = `Sensor ${st.state}${st.reason ? ' · ' + st.reason : ''}`;
      if (run.kind === 'phone') { const ev = run.tracker.sensorStopped(performance.now(), 'sensor_' + st.state); explain(null, null); $('[data-ddecision]').dataset.state = 'UNAVAILABLE'; $('[data-ddecision]').innerHTML = `<p class="decision__state">${esc(ev.label)}</p><p>No motion is arriving from this phone (sensor ${esc(st.state)}). Nothing is analysed and nothing is substituted.</p>`; summary(null, ev, null); }
      return;
    }
    const res = D.analyzeWindow(samples);
    const ev = run.tracker.push(res, { sensorRunning: st.monitoring || run.kind !== 'phone' });
    run.rows.push(D.spectrogramRow(res, { maxHz: 24, bins: 48 }));
    if (run.rows.length > 120) run.rows.shift();
    drawSpec(run.rows);
    bands(res); metrics(res, st.timing); explain(res, ev); text(res, ev, st.timing); summary(res, ev, st.timing);
    if (detailOpen()) { drawPsd(res); persistence(ev); }
    $('[data-dclock]').textContent = `${run.kind === 'phone' ? 'Live' : 'Replay'} · ${((samples[samples.length - 1].t - run.t0) / 1000).toFixed(0)} s · sensor ${st.state}`;
  }

  function startSynthetic(preset) {
    stopRun();
    const samples = M.scene(M.PRESETS[preset], { seed: 7 }).samples;
    startReplay(samples, `SYNTHETIC · ${preset} (seeded model, not a person)`, 'synthetic', 4);
    $(`[data-dsrc="${preset}"]`).setAttribute('aria-pressed', 'true');
  }

  function startReplay(samples, label, kind, speed) {
    const engine = S.createSensorEngine({ source: kind === 'synthetic' ? 'synthetic' : 'replay', capacity: 4096 });
    run = { kind, label, engine, tracker: E.createTracker(), rows: [], t0: samples.length ? samples[0].t : 0 };
    run.replay = S.createReplay(engine, samples, { speed });
    run.replay.start();
    tag(label, kind);
    run.timer = setInterval(step, 2000 / speed);
  }

  async function startPhone() {
    stopRun();
    const engine = S.createSensorEngine({ source: 'phone', capacity: 4096 });
    run = { kind: 'phone', label: 'PHONE · this device, live', engine, tracker: E.createTracker(), rows: [], t0: performance.now() };
    tag(run.label, 'phone');
    const d = $('[data-ddecision]');
    if (d) { d.dataset.state = 'UNAVAILABLE'; d.innerHTML = '<p class="decision__state">Waiting for this phone’s sensor</p><p>No motion has arrived yet. Nothing is analysed until it does, and nothing is substituted.</p>'; }
    engine.on(ev => { if (ev.type === 'state' && run && run.engine === engine && ev.state !== 'running') $('[data-dclock]').textContent = `Sensor ${ev.state}${ev.reason ? ' · ' + ev.reason : ''}. Motion evidence unavailable.`; });
    const ok = await engine.start({ wakeLock: true });
    if (!ok) { const st = engine.status(); $('[data-ddecision]').innerHTML = `<p class="decision__state">Monitoring unavailable</p><p>${esc(st.state)}${st.reason ? ': ' + esc(st.reason) : ''}. Nothing is being measured, and no synthetic data is substituted.</p>`; return; }
    $('[data-dsrc="phone"]').setAttribute('aria-pressed', 'true');
    run.timer = setInterval(step, 2000);
  }

  function tag(label, kind) { const t = $('[data-dtag]'); t.textContent = label; t.dataset.kind = kind; }

  async function replayFile(file) {
    stopRun();
    try {
      const data = JSON.parse(await file.text());
      const tr = Array.isArray(data.recordings) ? data.recordings[0] : data;
      if (!tr || tr.schema !== TRACE_SCHEMA || !Array.isArray(tr.samples)) throw new Error('not a kanpan.trace.v1 file');
      const samples = tr.samples.map(([t, x, y, z]) => ({ t, x, y, z }));
      startReplay(samples, `RECORDED · ${tr.participant || '?'} · ${tr.condition || '?'} (replayed)`, 'recorded', 4);
    } catch (err) { tag('Could not read that file: ' + err.message, 'unknown'); }
  }

  // ---------- recorder (validation toolkit) ----------
  let rec = null;
  function recordings() { try { return JSON.parse(localStorage.getItem(REC_KEY)) || []; } catch { return []; } }
  function saveRecordings(list) {
    try { localStorage.setItem(REC_KEY, JSON.stringify(list)); return true; }
    catch { $('[data-rec-status]').textContent = 'This phone ran out of storage for recordings. Export and delete some, then try again. The last recording is kept in this page only.'; return false; }
  }
  function listRecordings() {
    const ul = $('[data-rec-list]'); if (!ul) return;
    const list = recordings();
    ul.innerHTML = list.length ? list.map(r => `<li><code>${esc(r.id)}</code> ${esc(r.participant)} · ${esc(r.condition)} · ${r.samples.length} samples · ${fmt(r.stats.rateHz, 1)} Hz</li>`).join('') : '<li class="muted">No recordings on this device.</li>';
  }
  function device() {
    const ua = navigator.userAgent;
    return { platform: (navigator.userAgentData && navigator.userAgentData.platform) || (/iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : 'other'), mobile: /Mobi|Android|iPhone/.test(ua), screen: [screen.width, screen.height], language: navigator.language };
  }
  async function startRecording(form) {
    const fd = new FormData(form);
    if (fd.get('consent') !== 'on') return;
    const pid = String(fd.get('pid') || '').trim();
    if (!/^[A-Za-z0-9_-]{1,12}$/.test(pid)) { $('[data-rec-status]').textContent = 'Use a pseudonym such as P01.'; return; }
    const secs = Math.min(120, Math.max(5, Number(fd.get('seconds')) || 30));
    const engine = S.createSensorEngine({ source: 'phone', capacity: Math.ceil(secs * 220) });
    const ok = await engine.start({ wakeLock: true });
    if (!ok) { $('[data-rec-status]').textContent = `Can’t record: sensor ${engine.status().state}. Nothing was recorded.`; return; }
    const startedAt = new Date().toISOString();
    rec = { engine, meta: { participant: pid, condition: String(fd.get('condition')), notes: String(fd.get('notes') || '').slice(0, 120), startedAt, seconds: secs } };
    $('[data-rec-stop]').hidden = false; $('[data-rec-start]').hidden = true;
    let left = secs;
    $('[data-rec-status]').textContent = `Recording ${left} s… keep to the condition you chose.`;
    rec.timer = setInterval(() => { left--; $('[data-rec-status]').textContent = `Recording ${left} s…`; if (left <= 0) finishRecording(); }, 1000);
  }
  function finishRecording(cancel) {
    if (!rec) return;
    clearInterval(rec.timer);
    const st = rec.engine.status();
    const samples = rec.engine.samples();
    rec.engine.stop('recording_finished');
    $('[data-rec-stop]').hidden = true; $('[data-rec-start]').hidden = false;
    if (cancel) { rec = null; $('[data-rec-status]').textContent = 'Stopped. Nothing was kept.'; return; }
    const t0 = samples.length ? samples[0].t : 0;
    const trace = {
      schema: TRACE_SCHEMA, id: 'R' + Date.now().toString(36), ...rec.meta,
      evidence: 'physical-device', device: device(), accelKind: st.accelKind, interruptions: st.interruptions,
      stats: D.streamStats(samples), samples: samples.map(s => [Math.round((s.t - t0) * 10) / 10, +s.x.toFixed(4), +s.y.toFixed(4), +s.z.toFixed(4)])
    };
    rec = null;
    const list = recordings(); list.push(trace);
    const saved = saveRecordings(list);
    last = trace;
    $('[data-rec-status]').textContent = `${saved ? 'Saved on this device' : 'Kept in this page only'}: ${trace.samples.length} samples at ${fmt(trace.stats.rateHz, 1)} Hz, P95 interval ${fmt(trace.stats.dtP95Ms, 1)} ms${trace.interruptions.length ? `, ${trace.interruptions.length} interruptions` : ''}.`;
    listRecordings();
  }
  let last = null;
  function download(name, text, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  function exportAll() {
    const list = recordings();
    if (!list.length) { $('[data-rec-status]').textContent = 'No recordings to export.'; return; }
    const manifest = {
      schema: 'kanpan.dataset.v1', createdAt: new Date().toISOString(), evidence: 'physical-device',
      protocol: 'docs/EXPERIMENT_PROTOCOL.md', count: list.length,
      participants: [...new Set(list.map(r => r.participant))],
      conditions: list.reduce((m, r) => { m[r.condition] = (m[r.condition] || 0) + 1; return m; }, {}),
      recordings: list.map(r => ({ id: r.id, participant: r.participant, condition: r.condition, startedAt: r.startedAt, samples: r.samples.length, rateHz: r.stats.rateHz, dtP95Ms: r.stats.dtP95Ms, gaps: r.stats.gaps, platform: r.device.platform }))
    };
    download(`kanpan-dataset-${Date.now()}.json`, JSON.stringify({ manifest, recordings: list }), 'application/json');
  }
  function exportCsv() {
    const r = last || recordings().slice(-1)[0];
    if (!r) { $('[data-rec-status]').textContent = 'No recording to export.'; return; }
    download(`kanpan-${r.id}-${r.participant}-${r.condition}.csv`, 't_ms,x,y,z\n' + r.samples.map(s => s.join(',')).join('\n'), 'text/csv');
  }

  function enter() { listRecordings(); }
  function leave() { stopRun(); if (rec) finishRecording(true); }

  function init() {
    if (!$('[data-dsrc]')) return;
    document.querySelectorAll('[data-dsrc]').forEach(b => b.addEventListener('click', () => {
      if (b.getAttribute('aria-pressed') === 'true') { stopRun(); return; }
      if (b.dataset.dsrc === 'phone') startPhone(); else startSynthetic(b.dataset.dsrc);
    }));
    $('[data-dfile]').addEventListener('change', e => { const f = e.target.files && e.target.files[0]; if (f) replayFile(f); e.target.value = ''; });
    $('[data-rec-form]').addEventListener('submit', e => { e.preventDefault(); startRecording(e.target); });
    $('[data-rec-stop]').addEventListener('click', () => finishRecording(true));
    $('[data-rec-export]').addEventListener('click', exportAll);
    $('[data-rec-csv]').addEventListener('click', exportCsv);
    $('[data-rec-clear]').addEventListener('click', () => { if (confirm('Delete every recording on this device?')) { try { localStorage.removeItem(REC_KEY); } catch { /* none */ } last = null; listRecordings(); } });
    document.addEventListener('visibilitychange', () => { if (document.hidden && run && run.kind === 'phone') step(); });
  }
  window.kanpanEvidenceUI = { init, enter, leave, TRACE_SCHEMA };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
