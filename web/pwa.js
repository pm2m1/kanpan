// Installability, service-worker updates, online/offline indicator and the
// alert-click hand-off. Nothing here works from file:// (no service worker
// there); the page still runs without it.
(function () {
  'use strict';
  // An alert click opens ?from=alert&sid=…#/alert. The contact link (with its
  // token) was stored on this device when the contact opened it; look it up
  // so no token ever travels in a notification.
  try {
    const q = new URLSearchParams(location.search);
    if (location.hash === '#/alert') {
      const map = JSON.parse(localStorage.getItem('kanpan.watch.links') || '{}');
      const entry = q.get('sid') && map[q.get('sid')];
      const link = entry && typeof entry === 'object' && Date.now() - entry.at < 24 * 3600000 && /^#\/watch\/[A-Za-z0-9_.-]+$/.test(entry.hash) ? entry.hash : null;
      history.replaceState(null, '', location.pathname + '?from=alert' + (link || '#/'));
    }
  } catch { /* fall through to the home page */ }

  const swOk = 'serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1');
  const state = { sw: swOk ? 'registering' : 'unavailable', update: false, reg: null };

  function bar() {
    let el = document.querySelector('[data-netbar]');
    if (!el) {
      el = document.createElement('div');
      el.className = 'netbar'; el.dataset.netbar = ''; el.setAttribute('role', 'status'); el.setAttribute('aria-live', 'polite');
      document.body.prepend(el);
    }
    const off = navigator.onLine === false;
    el.hidden = !off && !state.update;
    el.dataset.kind = off ? 'offline' : 'update';
    el.innerHTML = off
      ? 'Offline. Check-ins wait on this phone and send when signal returns <em>while Kanpan is open</em>.'
      : state.update ? 'A new version of Kanpan is ready. <button type="button" class="btn-text" data-sw-reload>Update now</button>' : '';
    const b = el.querySelector('[data-sw-reload]');
    if (b) b.addEventListener('click', () => { if (state.reg && state.reg.waiting) state.reg.waiting.postMessage('skip-waiting'); });
  }

  if (swOk) {
    navigator.serviceWorker.register('sw.js').then(reg => {
      state.reg = reg; state.sw = 'ready';
      const watch = w => w && w.addEventListener('statechange', () => { if (w.state === 'installed' && navigator.serviceWorker.controller) { state.update = true; bar(); } });
      if (reg.waiting && navigator.serviceWorker.controller) { state.update = true; bar(); }
      watch(reg.installing);
      reg.addEventListener('updatefound', () => watch(reg.installing));
    }).catch(() => { state.sw = 'failed'; });
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (state.update && !reloaded) { reloaded = true; location.reload(); } });
    navigator.serviceWorker.addEventListener('message', e => { if (e.data && e.data.type === 'kanpan:flush') window.dispatchEvent(new Event('online')); });
  }

  // Ask for a background sync when a check-in is queued (Chromium only).
  window.addEventListener('kanpan:rider', e => {
    const p = e.detail.state && e.detail.state.pending;
    if (p && p.state === 'queued' && state.reg && state.reg.sync) state.reg.sync.register('kanpan-outbox').catch(() => {});
  });
  window.addEventListener('online', bar);
  window.addEventListener('offline', bar);
  document.addEventListener('DOMContentLoaded', bar);
  if (document.readyState !== 'loading') bar();
  window.kanpanPWA = { state };
})();
