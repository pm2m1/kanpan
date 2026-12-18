// Rider and contact screens. Both render from the shared demo store.
// The rider screen reads riderView (device state); the contact screen reads
// contactView (server state only).
(function () {
  'use strict';
  const m = window.kanpanCheckin;
  const store = window.kanpanStore;
  const $ = (sel, root = document) => root.querySelector(sel);
  const ICON = () => window.kanpanIcons;

  function untilText(now, due) {
    const mins = Math.round((due - now) / 60);
    if (mins > 0) return `in ${mins} min`;
    if (mins === 0) return 'now';
    return `${-mins} min ago`;
  }

  let lastKind = null;
  function renderRider(s) {
    const root = $('[data-view="rider"]');
    $('[data-when="none"]', root).hidden = !!s;
    $('[data-when="session"]', root).hidden = !s;
    if (!s) return;
    const v = m.riderView(s);
    const g = $('[data-glance]', root);
    g.dataset.kind = v.kind;
    $('use', g).setAttribute('href', '#' + ICON()[v.kind]);
    $('[data-g-head]', g).textContent = v.headline;
    $('[data-g-detail]', g).textContent = v.detail;
    $('[data-f-due]', root).textContent = m.hhmm(v.nextDue);
    $('[data-f-in]', root).textContent = untilText(v.now, v.nextDue);
    $('[data-f-last]', root).textContent = m.hhmm(v.lastConfirmed);
    $('[data-f-now]', root).textContent = m.hhmm(v.now);
    $('[data-f-net]', root).textContent = v.network === 'online' ? 'signal on' : 'no signal';
    const btn = $('[data-act="tap"]', root);
    btn.textContent = v.button;
    btn.dataset.kind = v.kind;
    if (v.busy) btn.setAttribute('aria-disabled', 'true'); else btn.removeAttribute('aria-disabled');
    if (lastKind !== v.kind) $('[data-tap-note]', root).textContent = '';
    lastKind = v.kind;
  }

  function renderContact(s) {
    const root = $('[data-view="contact"]');
    $('[data-when="none"]', root).hidden = !!s;
    $('[data-when="session"]', root).hidden = !s;
    if (!s) return;
    const v = m.contactView(s);
    const box = $('[data-cstatus]', root);
    box.dataset.kind = v.kind;
    $('use', box).setAttribute('href', '#' + ICON()[v.kind]);
    $('[data-c-head]', box).textContent = v.headline;
    $('[data-c-detail]', box).textContent = v.detail;
    $('[data-c-due]', root).textContent = m.hhmm(v.deadline);
    $('[data-c-latest]', root).textContent = m.hhmm(v.latest);
    $('[data-c-now]', root).textContent = 'now ' + m.hhmm(v.now);
    const list = $('[data-c-events]', root);
    list.replaceChildren(...v.events.map(e => {
      const li = document.createElement('li');
      li.dataset.type = e.type;
      const icon = e.type === 'received' ? 'i-received' : e.type === 'overdue' ? 'i-due' : 'i-sending';
      li.innerHTML = `<time class="num"></time><svg aria-hidden="true"><use href="#${icon}"/></svg><div><strong></strong><p></p></div>`;
      li.querySelector('time').textContent = e.time;
      li.querySelector('strong').textContent = e.title;
      li.querySelector('p').textContent = e.detail;
      return li;
    }));
  }

  function renderPanel(s) {
    const panel = $('[data-dpanel]');
    panel.hidden = !s || panel.hasAttribute('data-off');
    if (!s) return;
    const net = $('[data-act="net"]', panel);
    net.setAttribute('aria-pressed', String(s.network === 'offline'));
    net.textContent = s.network === 'offline' ? 'Phone signal: off' : 'Phone signal: on';
    $('[data-act="lose"]', panel).checked = s.loseNextReply;
    $('[data-dsum]', panel).textContent = `${m.hhmm(s.now)} · phone ${s.network === 'online' ? 'online' : 'offline'}`;
  }

  function render() {
    const s = store.get();
    renderRider(s);
    renderContact(s);
    renderPanel(s);
  }

  function on(act, fn) {
    document.querySelectorAll(`[data-act="${act}"]`).forEach(b => b.addEventListener('click', fn));
  }

  function init() {
    store.subscribe(render);
    on('start', () => { store.start(); focusSession('rider'); });
    on('start-contact', () => { store.start(); focusSession('contact'); });
    on('tap', () => {
      const changed = store.tap();
      if (!changed) {
        const v = m.riderView(store.get());
        $('[data-tap-note]').textContent = v.kind === 'offline'
          ? 'Already saved. It will send when signal returns.'
          : 'Already sending. One tap is enough.';
      }
    });
    on('end', () => { store.end(); focusSession('rider'); });
    on('reset', () => { store.start(); });
    on('adv5', () => store.advance(5));
    on('adv15', () => store.advance(15));
    on('net', () => { const s = store.get(); store.setNetwork(s.network === 'online' ? 'offline' : 'online'); });
    $('[data-act="lose"]').addEventListener('change', e => store.loseNextReply(e.target.checked));

    const toggle = $('[data-dtoggle]');
    const body = $('#dpanel-body');
    const setOpen = open => { toggle.setAttribute('aria-expanded', String(open)); body.hidden = !open; };
    let wide = matchMedia('(min-width: 960px)').matches;
    setOpen(wide);
    toggle.addEventListener('click', () => setOpen(body.hidden));
    render();
  }

  function focusSession(view) {
    const root = $(`[data-view="${view}"]`);
    const h = root.querySelector('[data-when]:not([hidden]) h1');
    if (h) h.focus({ preventScroll: true });
  }

  window.kanpanCheckinUI = { init, render };
})();
