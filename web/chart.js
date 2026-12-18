// SVG charts drawn at the element's real pixel width, so labels stay legible
// on phones. Values come only from motionLab.analyze() results.
(function () {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  const draws = new WeakMap();
  const ro = 'ResizeObserver' in window
    ? new ResizeObserver(entries => entries.forEach(e => { const f = draws.get(e.target); if (f) f(); }))
    : null;

  function el(name, attrs, text) {
    const n = document.createElementNS(NS, name);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    if (text != null) n.textContent = text;
    return n;
  }

  function mount(host, draw) {
    const run = () => {
      const w = Math.max(240, Math.round(host.clientWidth || 600));
      const svg = el('svg', { width: w, role: 'img', focusable: 'false' });
      host.replaceChildren(svg);
      const h = Math.round(svg.getBoundingClientRect().height) || 200;
      svg.setAttribute('height', h);
      svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
      draw(svg, w, h);
    };
    draws.set(host, run);
    if (ro) { ro.unobserve(host); ro.observe(host); }
    run();
  }

  // Single-window spectrum, 0–20 Hz, relative power.
  function spectrum(host, result, opts = {}) {
    const label = opts.label || 'Spectrum';
    mount(host, (svg, w, h) => {
      const L = 6, R = 14, T = 40, B = 26;
      const x = hz => L + (hz / 20) * (w - L - R);
      const floor = h - B;
      if (opts.warn) svg.classList.add('warn');
      svg.append(el('rect', { class: 'ch-band', x: x(4), y: T - 8, width: x(12) - x(4), height: floor - T + 8 }));
      svg.append(el('text', { class: 'ch-label ch-label--band', x: w - R, y: 12, 'text-anchor': 'end' }, 'shaded: 4–12 Hz band'));
      for (let n = 0; n <= 20; n += 2) {
        svg.append(el('line', { class: n % 4 ? 'ch-grid' : 'ch-axis', x1: x(n), x2: x(n), y1: floor, y2: floor + (n % 4 ? 3 : 6) }));
        if (n % 4 === 0) svg.append(el('text', { class: 'ch-label', x: x(n), y: h - 6, 'text-anchor': n === 0 ? 'start' : n === 20 ? 'end' : 'middle' }, n === 20 ? '20 Hz' : String(n)));
      }
      svg.append(el('line', { class: 'ch-axis', x1: L, x2: w - R, y1: floor, y2: floor }));
      svg.append(el('text', { class: 'ch-label', x: L, y: 12 }, 'Relative power'));

      if (!result || result.status !== 'ok') {
        svg.setAttribute('aria-label', `${label}: no reading.`);
        svg.append(el('text', { class: 'ch-empty', x: w / 2, y: (T + floor) / 2, 'text-anchor': 'middle' }, opts.empty || 'No reading'));
        return;
      }
      const top = Math.max(...result.spectrum.map(b => b.power), 1e-16);
      const bar = Math.max(2, (w - L - R) / 80 - 1.5);
      for (const b of result.spectrum) {
        const hgt = (floor - T) * b.power / top;
        if (hgt < .5) continue;
        svg.append(el('rect', { class: b.hz === result.peak ? 'ch-bar ch-bar--peak' : 'ch-bar', x: x(b.hz) - bar / 2, y: floor - hgt, width: bar, height: hgt }));
      }
      const px = x(result.peak);
      svg.append(el('text', { class: 'ch-peak', x: Math.min(Math.max(px, 44), w - 50), y: T - 8, 'text-anchor': 'middle' }, `peak ${result.peak.toFixed(2)} Hz`));
      svg.setAttribute('aria-label', `${label}: peak at ${result.peak.toFixed(2)} hertz, ${(100 * result.share).toFixed(1)} percent of power between 4 and 12 hertz.`);
    });
  }

  // Time trace of one axis, plus an optional second series drawn dashed.
  function trace(host, samples, opts = {}) {
    mount(host, (svg, w, h) => {
      const secs = opts.seconds || 2;
      const pts = samples.filter(s => s.t <= secs * 1000);
      const L = 4, R = 4, T = 22, B = 8;
      const x = t => L + (t / (secs * 1000)) * (w - L - R);
      const mid = (T + h - B) / 2, amp = (h - B - T) / 2;
      svg.append(el('line', { class: 'ch-zero', x1: L, x2: w - R, y1: mid, y2: mid }));
      const path = f => pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)} ${(mid - f(p) * amp).toFixed(1)}`).join('');
      svg.append(el('path', { class: 'ch-trace', d: path(p => p.x) }));
      if (opts.rectified) svg.append(el('path', { class: 'ch-trace ch-trace--rect', d: path(p => Math.abs(p.x)) }));
      svg.append(el('text', { class: 'ch-label', x: L, y: 12 }, (w < 520 && opts.legendShort) || opts.legend || `x-axis acceleration, first ${secs} s`));
      svg.setAttribute('aria-label', opts.alt || 'Input trace');
    });
  }

  window.kanpanChart = { spectrum, trace };
})();
