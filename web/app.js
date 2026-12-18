// Hash router. Works from file:// and any static host: back, refresh and deep
// links (#/rider, #/contact, #/lab) all resolve here. Plain anchors such as
// #limits stay on the landing page and scroll.
(function () {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const ROUTES = {
    home: { title: 'Kanpan · कंपन: a cold-morning check-in prototype', theme: '#121633' },
    rider: { title: 'Rider check-in · Kanpan demo', theme: '#121633' },
    contact: { title: 'Meera’s view · Kanpan demo', theme: '#f7f0e4' },
    lab: { title: 'Motion lab · Kanpan', theme: '#121633' }
  };
  let current = null;

  function parse() {
    const h = decodeURIComponent(location.hash || '');
    if (h.startsWith('#/')) {
      const name = h.slice(2).split(/[/?#]/)[0];
      return { route: ROUTES[name] ? name : 'home', anchor: null };
    }
    return { route: 'home', anchor: h.length > 1 ? h.slice(1) : null };
  }

  function heading(route) {
    if (route === 'home') return $('#hero-title');
    const view = $(`[data-view="${route}"]`);
    return $('[data-when]:not([hidden]) h1', view) || $('h1', view);
  }

  function go() {
    const { route, anchor } = parse();
    if (current === 'lab' && route !== 'lab') window.kanpanLab.leave();
    document.body.dataset.route = route;
    document.querySelectorAll('[data-view]').forEach(v => { v.hidden = v.dataset.view !== route; });
    $('[data-app]').hidden = !(route === 'rider' || route === 'contact');
    document.querySelectorAll('.site-nav a, .switch a').forEach(a => {
      if (a.getAttribute('href') === '#/' + route) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    });
    document.title = ROUTES[route].title;
    $('meta[name="theme-color"]').setAttribute('content', ROUTES[route].theme);
    if (route === 'lab') window.kanpanLab.enter();

    if (anchor) {
      const target = document.getElementById(anchor);
      if (target) {
        target.scrollIntoView();
        const h = target.matches('h1,h2,h3') ? target : $('h2[tabindex], h2', target);
        if (h) { h.setAttribute('tabindex', '-1'); h.focus({ preventScroll: true }); }
      }
    } else if (current !== null && current !== route) {
      window.scrollTo(0, 0);
      const h = heading(route);
      if (h) h.focus({ preventScroll: true });
    }
    current = route;
  }

  $('[data-skip]').addEventListener('click', e => {
    e.preventDefault();
    const h = heading(current || 'home');
    if (h) { h.focus(); h.scrollIntoView({ block: 'center' }); }
  });

  window.kanpanSite.init();
  window.kanpanCheckinUI.init();
  window.addEventListener('hashchange', go);
  go();
})();
