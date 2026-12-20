// Accessibility preferences, kept on this device only: large text, high
// contrast, reduced motion, and spoken reminders (Web Speech API, on-device
// where the browser supports it). Applied as classes on <html>.
(function () {
  'use strict';
  const KEY = 'kanpan.prefs.v1';
  const DEF = { largeText: false, highContrast: false, reduceMotion: false, speak: false };
  let prefs = { ...DEF };
  try { prefs = { ...DEF, ...(JSON.parse(localStorage.getItem(KEY)) || {}) }; } catch { /* defaults */ }
  function apply() {
    const h = document.documentElement;
    h.classList.toggle('a11y-large', !!prefs.largeText);
    h.classList.toggle('a11y-contrast', !!prefs.highContrast);
    h.classList.toggle('a11y-still', !!prefs.reduceMotion);
    document.querySelectorAll('[data-pref]').forEach(i => { i.checked = !!prefs[i.dataset.pref]; });
  }
  function set(k, v) { prefs[k] = v; try { localStorage.setItem(KEY, JSON.stringify(prefs)); } catch { /* memory only */ } apply(); }
  function speak(text, lang = 'en') {
    if (!prefs.speak || !window.speechSynthesis || !text) return false;
    try {
      const u = new SpeechSynthesisUtterance(text);
      u.lang = lang === 'hi' ? 'hi-IN' : 'en-IN';
      const v = speechSynthesis.getVoices().find(x => x.lang && x.lang.toLowerCase().startsWith(lang === 'hi' ? 'hi' : 'en'));
      if (v) u.voice = v;
      speechSynthesis.cancel();
      speechSynthesis.speak(u);
      return true;
    } catch { return false; }
  }
  function mount() {
    const bar = document.querySelector('.appbar');
    if (!bar || bar.querySelector('[data-prefs]')) return;
    const d = document.createElement('details');
    d.className = 'prefs';
    d.dataset.prefs = '';
    d.innerHTML = `<summary aria-label="Display and accessibility settings">Aa</summary>
      <div class="prefs__body">
        <label class="check"><input type="checkbox" data-pref="largeText"> <span>Large text</span></label>
        <label class="check"><input type="checkbox" data-pref="highContrast"> <span>High contrast</span></label>
        <label class="check"><input type="checkbox" data-pref="reduceMotion"> <span>Reduce motion</span></label>
        <label class="check"><input type="checkbox" data-pref="speak"> <span>Read reminders aloud</span></label>
        <p class="muted">Saved on this device only.${window.speechSynthesis ? '' : ' This browser cannot read aloud.'}</p>
      </div>`;
    bar.appendChild(d);
    d.querySelectorAll('[data-pref]').forEach(i => i.addEventListener('change', () => set(i.dataset.pref, i.checked)));
    apply();
  }
  window.kanpanPrefs = { get: () => ({ ...prefs }), set, speak, mount, apply };
  apply();
})();
