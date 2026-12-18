// Motion lab UI. Every readout comes from motionLab.analyze().
// Recording: permission only after an explicit tap; listeners, timers and
// samples are released on cancel, completion, hide and route exit.
(function () {
  'use strict';
  const { tone, analyze } = window.motionLab;
  const chart = window.kanpanChart;
  const $ = s => document.querySelector(s);
  const RECORD_TIMEOUT_MS = 7500;

  let ticket = 0;
  let cleanup = () => {};
  let ready = false;

  const SOURCES = {
    '3': { label: 'Synthetic input · 3 Hz', make: () => tone(3), note: 'The calculation adds power across all three axes. The shaded band is exploratory, not a diagnostic range.' },
    'abs': { label: 'Synthetic input · 3 Hz, magnitude', make: () => tone(3).map(p => ({ ...p, x: Math.hypot(p.x, p.y, p.z) })), note: 'Same 3 Hz input, but its magnitude was analysed. The peak moves to 6 Hz although nothing about the motion changed.' },
    '8': { label: 'Synthetic input · 8 Hz', make: () => tone(8), note: 'A known 8 Hz signal lands inside the shaded band. That says where the power is, not what caused it.' }
  };

  function setSource(text, kind) {
    const tag = $('[data-source]');
    tag.textContent = text;
    tag.dataset.kind = kind;
  }

  function render(result, source, kind, text) {
    const ok = result && result.status === 'ok';
    setSource(source, ok ? kind : (kind === 'recording' ? 'recording' : 'unknown'));
    $('[data-m-peak]').textContent = ok ? result.peak.toFixed(2) : '—';
    $('[data-m-share]').textContent = ok ? (100 * result.share).toFixed(1) + '%' : '—';
    $('[data-m-rate]').textContent = ok ? result.rate.toFixed(1) : '—';
    $('[data-status]').textContent = (result && result.reason) ? `Unknown: ${result.reason}` : text;
    chart.spectrum($('[data-main-spec]'), ok ? result : null, { label: source, warn: source.includes('magnitude'), empty: kind === 'recording' ? 'Recording…' : 'No reading' });
    const box = $('[data-astext]');
    if (!ok) { box.innerHTML = '<p>No spectrum to describe.</p>'; return; }
    const top = Math.max(...result.spectrum.map(b => b.power));
    const rows = [...result.spectrum].sort((a, b) => b.power - a.power).slice(0, 5)
      .map(b => `<tr><td>${b.hz.toFixed(2)} Hz</td><td>${(100 * b.power / top).toFixed(1)}%</td></tr>`).join('');
    box.innerHTML = `<p>${source}. Peak ${result.peak.toFixed(2)} Hz. ${(100 * result.share).toFixed(1)}% of displayed power (0.5–20 Hz) is in the 4–12 Hz band. Measured rate ${result.rate.toFixed(1)} samples per second.</p>
      <table><caption class="sr-only">Five strongest frequencies</caption><thead><tr><th scope="col">Frequency</th><th scope="col">Power relative to peak</th></tr></thead><tbody>${rows}</tbody></table>`;
  }

  function press(btn) {
    document.querySelectorAll('.explore__src button').forEach(b => b.setAttribute('aria-pressed', String(b === btn)));
  }

  function stop() {
    cleanup();
    ticket++;
    $('[data-cancel]').hidden = true;
  }

  function synthetic(btn) {
    stop();
    press(btn);
    const src = SOURCES[btn.dataset.case];
    render(analyze(src.make()), src.label, 'synthetic', src.note);
  }

  async function record(btn) {
    stop();
    press(btn);
    const mine = ticket;
    const sensor = window.DeviceMotionEvent;
    const fail = reason => { if (mine === ticket) { stop(); render(null, 'Unknown', 'unknown', reason); } };
    if (!window.isSecureContext) return fail('Recording needs a secure page (HTTPS or localhost). The synthetic examples still work here.');
    if (!sensor) return fail('This browser does not expose motion sensors. Try a phone, or use the synthetic examples.');
    render(null, 'Phone input', 'recording', 'Waiting for motion permission…');
    try {
      if (typeof sensor.requestPermission === 'function') {
        const answer = await sensor.requestPermission();
        if (answer !== 'granted') return fail('Motion permission was declined. Nothing was recorded. You can allow it in browser settings and try again.');
      }
    } catch {
      return fail('Motion permission could not be requested. Nothing was recorded.');
    }
    if (mine !== ticket) return;

    const samples = [];
    function receive(event) {
      const a = event.acceleration;
      if (!a || ![a.x, a.y, a.z].every(Number.isFinite)) return;
      samples.push({ t: event.timeStamp, x: a.x, y: a.y, z: a.z });
      if (samples.length === 1) render(null, 'Recording', 'recording', 'Recording four seconds. Keep the phone still and this page visible.');
      if (event.timeStamp - samples[0].t >= 4000) {
        const result = analyze(samples.slice());
        stop();
        render(result, result.status === 'ok' ? 'Recorded on this phone · not saved' : 'Unknown', 'recorded',
          'Recording complete and discarded. A peak shows where power is, not what moved the phone.');
      }
    }
    function interrupted() {
      fail(samples.length
        ? 'Recording interrupted: the page was hidden. Nothing was kept.'
        : 'No usable acceleration arrived. This device may not have a motion sensor, or the browser is withholding it.');
    }
    function onHide() { if (document.hidden) interrupted(); }
    const timeout = setTimeout(interrupted, RECORD_TIMEOUT_MS);
    cleanup = () => {
      clearTimeout(timeout);
      window.removeEventListener('devicemotion', receive);
      document.removeEventListener('visibilitychange', onHide);
      samples.length = 0;
      cleanup = () => {};
    };
    window.addEventListener('devicemotion', receive);
    document.addEventListener('visibilitychange', onHide);
    $('[data-cancel]').hidden = false;
    render(null, 'Recording', 'recording', 'Listening for motion…');
  }

  function compare() {
    const input = tone(3);
    const axis = analyze(input);
    const mag = analyze(input.map(p => ({ ...p, x: Math.hypot(p.x, p.y, p.z) })));
    chart.trace($('[data-trace]'), input, {
      seconds: 1, rectified: true,
      legend: 'Solid: x-axis input (3 Hz) · Dashed: its magnitude, first 1 s',
      legendShort: 'Solid: input · Dashed: magnitude · 1 s',
      alt: 'One second of the synthetic input: a 3 hertz sine wave, and dashed, its magnitude, which rises to a bump twice per cycle.'
    });
    const fmt = r => r.status === 'ok' ? r.peak.toFixed(2) + ' Hz' : 'Unknown';
    $('[data-lpeak="axis"]').textContent = fmt(axis);
    $('[data-lpeak="mag"]').textContent = fmt(mag);
    chart.spectrum($('[data-lspec="axis"]'), axis, { label: 'Sum of axis power' });
    chart.spectrum($('[data-lspec="mag"]'), mag, { label: 'Vector magnitude', warn: true });
  }

  // ---------- glove mode ----------
  const K = window.kanpanKnock;
  const SIM = window.kanpanKnockSim;
  const KSCENES = {
    knocks3: { label: 'Synthetic · three knocks on a still phone', make: s => SIM.scenarios.knocks3(s, 'dev') },
    knocks4: { label: 'Synthetic · four knocks', make: s => SIM.scenarios.knocks4(s) },
    walking: { label: 'Synthetic · walking, phone in hand', make: s => SIM.scenarios.walking(s, 8) },
    scooterIdle: { label: 'Synthetic · engine idling', make: s => SIM.scenarios.scooterIdle(s, 8) },
    handling: { label: 'Synthetic · picking up and putting down', make: s => SIM.scenarios.handling(s, 8) }
  };
  let kseed = 1;
  function kpress(btn) { document.querySelectorAll('.gloves .explore__src button').forEach(b => b.setAttribute('aria-pressed', String(b === btn))); }
  function krender(run, label, kind, note) {
    const tag = $('[data-ksource]');
    tag.textContent = label; tag.dataset.kind = kind;
    const off = run.trace.filter(p => p.status === 'too-much-motion' || p.status === 'sensor-unreliable').length / Math.max(1, run.trace.length);
    $('[data-k-patterns]').textContent = String(run.patterns.length);
    $('[data-k-knocks]').textContent = String(run.knocks.length);
    $('[data-k-abstain]').textContent = (100 * off).toFixed(0) + '%';
    chart.energy($('[data-k-chart]'), run, { alt: `${label}. ${run.knocks.length} knocks heard, ${run.patterns.length} patterns, not listening ${(100 * off).toFixed(0)}% of the time.` });
    $('[data-k-status]').textContent = note || (run.patterns.length ? `Knock pattern detected at ${(run.patterns[0].t / 1000).toFixed(1)} s.` : off > 0.3 ? 'No pattern: too much movement, so the detector refused to listen.' : 'No pattern: the knocks didn’t form one clean triple.');
  }
  function kscene(btn) {
    kstop();
    kpress(btn);
    const sc = KSCENES[btn.dataset.kscene];
    const run = K.detectAll(sc.make(kseed++).samples);
    krender(run, sc.label + ' · seed ' + (kseed - 1), 'synthetic');
  }
  let kcleanup = () => {};
  function kstop() { kcleanup(); kcleanup = () => {}; }
  async function krecord(btn) {
    kstop();
    kpress(btn);
    const sensor = window.DeviceMotionEvent;
    const say = t => { $('[data-k-status]').textContent = t; };
    if (!window.isSecureContext) return say('Recording needs HTTPS or localhost. The synthetic scenes still work.');
    if (!sensor) return say('This browser does not share motion. Try a phone.');
    try { if (typeof sensor.requestPermission === 'function' && (await sensor.requestPermission()) !== 'granted') return say('Motion permission was declined. Nothing was recorded.'); }
    catch { return say('Motion permission could not be requested.'); }
    const samples = [];
    say('Recording 8 seconds. Hold the phone still, then knock three times on its back.');
    const onMotion = e => {
      const a = e.accelerationIncludingGravity && Number.isFinite(e.accelerationIncludingGravity.x) ? e.accelerationIncludingGravity : e.acceleration;
      if (!a || ![a.x, a.y, a.z].every(Number.isFinite)) return;
      samples.push({ t: e.timeStamp, x: a.x, y: a.y, z: a.z });
      if (samples.length > 1 && e.timeStamp - samples[0].t >= 8000) finish();
    };
    const onHide = () => { if (document.hidden) { kstop(); say('Recording stopped: the page was hidden. Nothing was kept.'); } };
    const timeout = setTimeout(() => { if (samples.length < 20) { kstop(); say('No usable motion arrived. This browser may be withholding the sensor.'); } }, 10000);
    function finish() {
      const copy = samples.map(p => ({ ...p, t: p.t - samples[0].t }));
      kstop();
      krender(K.detectAll(copy), 'Recorded on this phone · not saved', 'recorded');
    }
    kcleanup = () => { clearTimeout(timeout); window.removeEventListener('devicemotion', onMotion); document.removeEventListener('visibilitychange', onHide); samples.length = 0; };
    window.addEventListener('devicemotion', onMotion);
    document.addEventListener('visibilitychange', onHide);
  }

  function enter() {
    if (!ready) {
      ready = true;
      document.querySelectorAll('[data-kscene]').forEach(b => b.addEventListener('click', () => kscene(b)));
      $('[data-krecord]').addEventListener('click', e => krecord(e.currentTarget));
      document.querySelectorAll('[data-case]').forEach(b => b.addEventListener('click', () => synthetic(b)));
      $('[data-capture]').addEventListener('click', e => record(e.currentTarget));
      $('[data-cancel]').addEventListener('click', () => {
        stop();
        render(null, 'Unknown', 'unknown', 'Recording cancelled. Nothing was kept.');
        document.querySelectorAll('.explore__src button').forEach(b => b.setAttribute('aria-pressed', 'false'));
      });
    }
    compare();
    synthetic(document.querySelector('[data-case="3"]'));
    kseed = 1;
    kscene(document.querySelector('[data-kscene="knocks3"]'));
  }

  function leave() { stop(); kstop(); }

  window.kanpanLab = { enter, leave };
})();
