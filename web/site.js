// Public site: the receipt line and the 3 Hz preview. Both are computed by the
// same code the app and lab use. Nothing here animates on its own.
(function () {
  'use strict';
  const m = window.kanpanCheckin;
  const NS = 'http://www.w3.org/2000/svg';
  const T0 = 5 * 3600 + 10 * 60; // 05:10
  const SPAN = 20; // minutes shown
  const at = min => T0 + min * 60;
  const SCRIPTS = {
    drops: [{ at: at(1), do: 'offline' }, { at: at(2), do: 'tap' }, { at: at(16), do: 'online' }],
    holds: [{ at: at(2), do: 'tap' }]
  };
  const ICON = { received: 'i-received', ok: 'i-received', late: 'i-received', sending: 'i-sending', offline: 'i-waiting', failed: 'i-failed', due: 'i-due', overdue: 'i-due' };
  window.kanpanIcons = ICON;

  function svgEl(name, attrs, text) {
    const n = document.createElementNS(NS, name);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    if (text != null) n.textContent = text;
    return n;
  }

  function receiptLine(root) {
    const host = root.querySelector('[data-rl-chart]');
    const range = root.querySelector('#rl-time');
    const out = root.querySelector('#rl-time-out');
    const radios = root.querySelectorAll('input[name="rl-signal"]');
    const read = root.querySelector('[data-readout]');
    read.removeAttribute('aria-live');
    const live = document.createElement('p');
    live.className = 'sr-only';
    live.setAttribute('aria-live', 'polite');
    root.append(live);
    let liveTimer;

    const scenario = () => [...radios].find(r => r.checked).value;

    function setReadout(side, view) {
      const box = read.querySelector(`[data-side="${side}"]`);
      box.dataset.kind = view.kind;
      box.querySelector('use').setAttribute('href', '#' + ICON[view.kind]);
      box.querySelector('.readout__head span').textContent = view.headline;
      box.querySelector('.readout__detail').textContent = view.detail.replace(', while Kanpan stays open', '');
    }

    function draw() {
      const t = Number(range.value);
      const name = scenario();
      const s = m.replay(SCRIPTS[name], at(t), 'site');
      const rider = m.riderView(s), contact = m.contactView(s);
      const clock = m.hhmm(at(t));
      out.textContent = clock;
      range.setAttribute('aria-valuetext', clock);
      setReadout('phone', rider);
      setReadout('contact', contact);
      clearTimeout(liveTimer);
      liveTimer = setTimeout(() => { live.textContent = `${clock}. Arjun sees: ${rider.headline}. Meera sees: ${contact.headline}.`; }, 450);

      // ---- chart ----
      const w = Math.max(280, host.clientWidth || 600);
      const h = 232;
      const L = 12, R = 16;
      const x = min => L + (min / SPAN) * (w - L - R);
      const yP = 74, yC = 160, yAx = 206;
      const svg = svgEl('svg', { class: 'rl__svg', width: w, height: h, viewBox: `0 0 ${w} ${h}` });
      const C = { ink: '#161a33', ink2: '#474b66', ok: '#17704a', wait: '#8c4708', alert: '#a8361a', cobalt: '#2b3a8f', rule: '#e0d2ba' };
      const narrow = w < 520;
      const fs = narrow ? 12 : 13;

      // future is veiled first, so labels about the past stay legible on top
      if (t < SPAN) svg.append(svgEl('rect', { x: x(t), y: 4, width: x(SPAN) - x(t), height: yAx - 4, fill: '#fbf6ee', opacity: .72 }));

      // lanes
      svg.append(svgEl('text', { x: L, y: yP - 30, fill: C.ink2, 'font-size': fs, 'font-weight': 650 }, 'Arjun’s phone'));
      svg.append(svgEl('text', { x: L, y: yC - 30, fill: C.ink2, 'font-size': fs, 'font-weight': 650 }, narrow ? 'Meera’s view' : 'Meera’s view (what reached Kanpan)'));
      svg.append(svgEl('line', { x1: x(0), x2: x(t), y1: yC, y2: yC, stroke: C.ink, 'stroke-width': 2 }));

      // phone lane with signal gaps
      if (name === 'drops' && t > 1) {
        const off = Math.min(t, 16);
        svg.append(svgEl('line', { x1: x(0), x2: x(1), y1: yP, y2: yP, stroke: C.ink, 'stroke-width': 2 }));
        svg.append(svgEl('line', { x1: x(1), x2: x(off), y1: yP, y2: yP, stroke: C.wait, 'stroke-width': 2, 'stroke-dasharray': '2 5', 'stroke-linecap': 'round' }));
        svg.append(svgEl('text', { x: (x(1) + x(off)) / 2 + (narrow ? 10 : 0), y: yP + 22, fill: C.wait, 'font-size': fs - 1, 'text-anchor': 'middle' }, off - 1 >= 4 ? 'no signal' : ''));
        if (t > 16) svg.append(svgEl('line', { x1: x(16), x2: x(t), y1: yP, y2: yP, stroke: C.ink, 'stroke-width': 2 }));
      } else {
        svg.append(svgEl('line', { x1: x(0), x2: x(t), y1: yP, y2: yP, stroke: C.ink, 'stroke-width': 2 }));
      }

      // the agreed deadline
      svg.append(svgEl('line', { x1: x(10), x2: x(10), y1: yP - 14, y2: yC + 14, stroke: C.ink2, 'stroke-width': 1.2, 'stroke-dasharray': '4 4' }));
      svg.append(svgEl('text', { x: x(10) - 5, y: yC + 26, fill: C.ink2, 'font-size': fs - 1, 'text-anchor': 'end', class: 't-num' }, 'due 05:20'));

      // overdue stretch on the contact lane
      const overdue = s.server.events.find(e => e.type === 'overdue');
      const late = s.server.events.find(e => e.type === 'received' && e.at > T0);
      if (overdue) {
        const end = late ? (late.at - T0) / 60 : t;
        svg.append(svgEl('rect', { x: x(10), y: yC - 7, width: Math.max(2, x(end) - x(10)), height: 14, fill: C.alert, opacity: .85, rx: 2 }));
        svg.append(svgEl('text', { x: x(10) + 5, y: yC - 14, fill: C.alert, 'font-size': fs, 'font-weight': 700 }, 'overdue'));
      }

      // tap and receipt
      if (t >= 2) {
        const pend = s.device.pending;
        const tx = x(2);
        if (late) {
          const rx = x((late.at - T0) / 60);
          svg.append(svgEl('line', { x1: tx, y1: yP, x2: rx, y2: yC, stroke: late.late ? C.alert : C.ok, 'stroke-width': 2.5 }));
          svg.append(svgEl('circle', { cx: rx, cy: yC, r: 8, fill: C.ok }));
          const label = `received ${m.hhmm(late.at)}${late.late && !narrow ? ', late' : ''}`;
          const half = label.length * fs * .31;
          const lx = Math.min(Math.max(rx, L + half), w - R - half);
          svg.append(late.late
            ? svgEl('text', { x: lx, y: yC + 26, fill: C.ok, 'font-size': fs, 'font-weight': 700, 'text-anchor': 'middle', class: 't-num' }, label)
            : svgEl('text', { x: rx + 12, y: yC - 12, fill: C.ok, 'font-size': fs, 'font-weight': 700, class: 't-num' }, label));
        }
        svg.append(svgEl('circle', pend ? { cx: tx, cy: yP, r: 8, fill: '#fbf6ee', stroke: C.wait, 'stroke-width': 2.5, 'stroke-dasharray': '3.5 3' } : { cx: tx, cy: yP, r: 8, fill: C.ok }));
        svg.append(svgEl('text', { x: tx + 12, y: yP - 12, fill: pend ? C.wait : C.ok, 'font-size': fs, 'font-weight': 700, class: 't-num' }, pend && !narrow ? 'tapped 05:12, not received' : 'tapped 05:12'));
      }

      // axis + now cursor
      svg.append(svgEl('line', { x1: x(0), x2: x(SPAN), y1: yAx, y2: yAx, stroke: C.rule, 'stroke-width': 1 }));
      for (let n = 0; n <= SPAN; n += 5) {
        svg.append(svgEl('line', { x1: x(n), x2: x(n), y1: yAx, y2: yAx + 5, stroke: C.ink2 }));
        svg.append(svgEl('text', { x: x(n), y: yAx + 20, fill: C.ink2, 'font-size': fs - 1, 'text-anchor': n === 0 ? 'start' : n === SPAN ? 'end' : 'middle', class: 't-num' }, m.hhmm(at(n))));
      }
      svg.append(svgEl('line', { x1: x(t), x2: x(t), y1: 14, y2: yAx, stroke: C.cobalt, 'stroke-width': 2 }));
      const cx = Math.min(Math.max(x(t), L + 22), w - R - 22);
      svg.append(svgEl('rect', { x: cx - 24, y: 0, width: 48, height: 20, rx: 10, fill: C.cobalt }));
      svg.append(svgEl('text', { x: cx, y: 14.5, fill: '#f7f0e4', 'font-size': 12, 'font-weight': 650, 'text-anchor': 'middle', class: 't-num' }, clock));
      host.replaceChildren(svg);
    }

    range.addEventListener('input', draw);
    radios.forEach(r => r.addEventListener('change', draw));
    if ('ResizeObserver' in window) new ResizeObserver(() => draw()).observe(host);
    draw();
  }

  function preview(root) {
    const { tone, analyze } = window.motionLab;
    const input = tone(3);
    const axis = analyze(input);
    const mag = analyze(input.map(p => ({ ...p, x: Math.hypot(p.x, p.y, p.z) })));
    root.querySelector('[data-peak="axis"]').textContent = axis.status === 'ok' ? axis.peak.toFixed(2) + ' Hz' : 'Unknown';
    root.querySelector('[data-peak="mag"]').textContent = mag.status === 'ok' ? mag.peak.toFixed(2) + ' Hz' : 'Unknown';
    window.kanpanChart.spectrum(root.querySelector('[data-spec="axis"]'), axis, { label: 'Sum of axis power' });
    window.kanpanChart.spectrum(root.querySelector('[data-spec="mag"]'), mag, { label: 'Vector magnitude', warn: true });
  }

  window.kanpanSite = {
    init() {
      const rl = document.querySelector('[data-receipt-line]');
      if (rl) receiptLine(rl);
      const pv = document.querySelector('[data-preview]');
      if (pv) preview(pv);
    }
  };
})();
