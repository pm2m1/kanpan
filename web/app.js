'use strict';
const byId = id => document.getElementById(id);
const canvas = document.querySelector('canvas');
const capture = byId('capture');
const { tone, analyze } = window.motionLab;
let bins = [], session = 0, cleanup = () => {};

function plot() {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = w*dpr;
  canvas.height = h*dpr;
  const g = canvas.getContext('2d');
  g.scale(dpr, dpr);
  const x = n => 10 + n / 20 * (w - 42);
  const floor = h - 30;
  g.fillStyle = '#204555';
  g.fillRect(x(4), 0, x(12)-x(4), floor);
  g.font = '12px system-ui';
  for (let n = 0; n <= 20; n += 4) {
    g.fillStyle = '#375564';
    g.fillRect(x(n), 0, 1, floor);
    g.fillStyle = '#c4d6df';
    g.fillText(n === 20 ? '20 Hz' : String(n), x(n)-4, h-8);
  }
  const top = Math.max(...bins.map(b => b.power), 1e-16);
  const bar = Math.max(1,(w-42)/100);
  for (const b of bins) {
    g.fillStyle = '#68edc8';
    g.fillRect(x(b.hz)-bar/2, floor, bar, -(floor-10)*b.power/top);
  }
}

function render(result, source, text) {
  const valid = result?.status === 'ok';
  byId('source').textContent = source;
  byId('peak').textContent = valid ? result.peak.toFixed(2) : '—';
  byId('share').textContent = valid ? (100*result.share).toFixed(1)+'%' : '—';
  byId('rate').textContent = valid ? result.rate.toFixed(1) : '—';
  byId('status').textContent = result?.reason || text;
  bins = valid ? result.spectrum : [];
  plot();
}

function select(button) {
  cleanup();
  session++;
  document.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', b === button));
  return session;
}
for (const button of document.querySelectorAll('[data-case]')) {
  button.onclick = () => {
    select(button);
    const mode = button.dataset.case;
    const samples = tone(mode === '8' ? 8 : 3);
    if (mode === 'abs') samples.forEach(s => { s.x = Math.abs(s.x); });
    render(analyze(samples), 'Synthetic input', mode === 'abs'
      ? 'Taking the absolute value doubles the apparent frequency here. The input was still 3 Hz.'
      : 'The shaded band is an exploratory range. The calculation adds power across all three axes.');
  };
}

capture.onclick = async () => {
  const ticket = select(capture);
  const sensor = window.DeviceMotionEvent;
  const fail = reason => render(null, 'Unknown', reason);
  if (!window.isSecureContext || !sensor) return fail('Try a phone with motion access over HTTPS.');
  render(null, 'Phone input', 'Waiting for permission…');
  try {
    if (sensor.requestPermission && await sensor.requestPermission() !== 'granted') {
      if (ticket === session) fail('Motion permission was declined.');
      return;
    }
  } catch {
    if (ticket === session) fail('Motion permission unavailable.');
    return;
  }
  if (ticket !== session) return;
  const samples = [];
  function receive(event) {
    const a = event.acceleration;
    if (!a || ![a.x, a.y, a.z].every(Number.isFinite)) return;
    samples.push({ t: event.timeStamp, x: a.x, y: a.y, z: a.z });
    if (event.timeStamp - samples[0].t >= 4000) {
      const result = analyze(samples);
      cleanup();
      render(result, result.status === 'ok' ? 'Phone recording' : 'Unknown',
        'Recording complete. The shaded band shows 4–12 Hz. Motion alone cannot identify shivering.');
    }
  }
  function abort() {
    cleanup();
    fail('Recording interrupted or no usable acceleration received. Keep this page visible.');
  }
  const timeout = setTimeout(abort, 7500);
  cleanup = () => {
    clearTimeout(timeout);
    window.removeEventListener('devicemotion', receive);
    document.removeEventListener('visibilitychange', abort);
    samples.length = 0;
    cleanup = () => {};
  };
  window.addEventListener('devicemotion', receive);
  document.addEventListener('visibilitychange', abort);
  render(null, 'Recording', 'Collecting four seconds of acceleration…');
};
window.addEventListener('resize', plot);
document.querySelector('[data-case]').click();
