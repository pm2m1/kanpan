// Honest local persistence for the rider's outbox.
//
// A check-in that exists only in this tab's memory must never be shown as
// "saved on this phone". Every save is verified by reading it back, and the
// result says which of these is true:
//   durable: true   written to localStorage and read back identically
//   durable: false  not persisted (quota, private mode, disabled storage,
//                   or a read-back mismatch); `reason` says which
// Corrupted stored data is reported, quarantined, and never silently
// treated as an empty outbox.
//
// IndexedDB mirroring for the service worker lives in outbox-idb.js; this
// module is the synchronous source of truth the UI renders from.
(function () {
  'use strict';

  function classify(err) {
    const name = err && err.name;
    if (name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED' || (err && err.code === 22)) return 'quota';
    if (name === 'SecurityError') return 'blocked';
    return 'unavailable';
  }

  const MESSAGES = {
    quota: 'This phone’s browser storage is full, so the check-in is only in this open page.',
    blocked: 'This browser blocks storage for this page (private mode or a setting), so the check-in is only in this open page.',
    unavailable: 'This browser’s storage isn’t working, so the check-in is only in this open page.',
    mismatch: 'Saving could not be confirmed, so the check-in may only be in this open page.',
    none: ''
  };

  function createStorage(backend) {
    let ls = backend;
    if (ls === undefined) { try { ls = typeof localStorage !== 'undefined' ? localStorage : window.localStorage; } catch (e) { ls = null; } }
    let last = { durable: !!ls, reason: ls ? 'none' : 'blocked' };

    function save(key, value) {
      if (!ls) { last = { durable: false, reason: 'blocked' }; return last; }
      try {
        if (value == null) { ls.removeItem(key); last = { durable: true, reason: 'none' }; return last; }
        ls.setItem(key, value);
        last = ls.getItem(key) === value ? { durable: true, reason: 'none' } : { durable: false, reason: 'mismatch' };
      } catch (err) {
        last = { durable: false, reason: classify(err) };
      }
      return last;
    }

    // Returns { raw, corrupt }. `validate` returns the parsed value or null.
    function load(key, validate) {
      if (!ls) return { value: null, corrupt: false, reason: 'blocked' };
      let raw;
      try { raw = ls.getItem(key); } catch (err) { return { value: null, corrupt: false, reason: classify(err) }; }
      if (raw == null) return { value: null, corrupt: false, reason: 'none' };
      const value = validate ? validate(raw) : raw;
      if (value == null) {
        // Keep the unreadable copy for diagnosis instead of overwriting it.
        try { ls.setItem(key + '.corrupt', raw.slice(0, 20000)); ls.removeItem(key); } catch (e) { /* best effort */ }
        return { value: null, corrupt: true, reason: 'none' };
      }
      return { value, corrupt: false, reason: 'none' };
    }

    function probe() {
      if (!ls) return { durable: false, reason: 'blocked' };
      const k = 'kanpan.probe';
      try { ls.setItem(k, '1'); const ok = ls.getItem(k) === '1'; ls.removeItem(k); return { durable: ok, reason: ok ? 'none' : 'mismatch' }; }
      catch (err) { return { durable: false, reason: classify(err) }; }
    }

    return { save, load, probe, get status() { return last; }, message: reason => MESSAGES[reason] || MESSAGES.unavailable };
  }

  const api = { createStorage, MESSAGES };
  if (typeof module !== 'undefined') module.exports = api;
  else window.kanpanStorage = api;
})();
