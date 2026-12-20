// Frontend contracts that need no browser: PWA cache scope, i18n coverage,
// honest event descriptions, privacy copy. Rendered behaviour is covered by
// the Playwright run recorded in docs/VALIDATION.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const Live = require('../web/live-model.js');
const web = p => new URL('../web/' + p, import.meta.url);
const html = readFileSync(web('index.html'), 'utf8');
const sw = readFileSync(web('sw.js'), 'utf8');

function loadSw() {
  const handlers = {};
  const self = { location: { origin: 'https://kanpan.example' }, registration: { scope: 'https://kanpan.example/app/' }, addEventListener: (k, f) => { handlers[k] = f; }, clients: {}, skipWaiting() {} };
  const caches = { open: async () => ({ match: async () => null, put: async () => {} }) };
  runInNewContext(sw, { self, caches, fetch: async () => ({ ok: true, type: 'basic', clone() { return this; } }), URL, Response: { error: () => null } });
  return { handlers, SHELL: runInNewContext(sw.replace(/self\.addEventListener[\s\S]*/, '') + ';SHELL', { self }) };
}

test('service worker shell lists every script, stylesheet and icon the page loads, and they exist', () => {
  const { SHELL } = loadSw();
  const refs = [...html.matchAll(/<(?:script src|link rel="(?:stylesheet|manifest|apple-touch-icon)" href)="([^"]+)"/g)].map(m => m[1]).filter(r => r !== 'config.js');
  for (const r of refs) assert.ok(SHELL.includes('./' + r), `sw.js SHELL is missing ${r}`);
  for (const f of SHELL) if (f !== './') assert.ok(existsSync(web(f.slice(2))), `SHELL lists a missing file ${f}`);
});

test('service worker never intercepts API calls, config, POSTs or other origins', () => {
  const { handlers } = loadSw();
  let intercepted = 0;
  const ev = (url, method = 'GET') => ({ request: { url, method }, respondWith() { intercepted++; } });
  for (const [u, m] of [
    ['https://kanpan.example/app/api/sessions/abc', 'GET'],
    ['https://kanpan.example/app/api/sessions/abc/checkins', 'POST'],
    ['https://abc.execute-api.ap-south-1.amazonaws.com/v1/sessions/x', 'GET'],
    ['https://kanpan.example/app/unknown.json', 'GET']
  ]) handlers.fetch(ev(u, m));
  assert.equal(intercepted, 0);
  handlers.fetch(ev('https://kanpan.example/app/live-ui.js'));
  assert.equal(intercepted, 1, 'shell files are served from the cache');
  handlers.fetch(ev('https://kanpan.example/app/config.js'));
  assert.equal(intercepted, 2, 'config.js is network-first with an offline fallback');
  assert.match(sw, /isConfig\(url\)\) \{[\s\S]*?fetch\(req\)\.then/, 'config.js goes to the network first');
});

test('push handler shows title/body only and the click URL carries no token', async () => {
  const handlers = {}; let shown = null, opened = null;
  const self = {
    location: { origin: 'https://k.example' }, registration: { scope: 'https://k.example/', showNotification: (t, o) => { shown = { t, o }; return Promise.resolve(); } },
    addEventListener: (k, f) => { handlers[k] = f; }, clients: { matchAll: async () => [], openWindow: async u => { opened = u; } }
  };
  runInNewContext(sw, { self, caches: {}, fetch: () => {}, URL, Response: {} });
  let wait;
  handlers.push({ data: { json: () => ({ title: 'Check-in overdue', body: 'No check-in from Arjun by 06:05.', sid: 'S1', token: 'SECRET' }) }, waitUntil: p => { wait = p; } });
  await wait;
  assert.equal(shown.t, 'Check-in overdue');
  assert.ok(!JSON.stringify(shown).includes('SECRET'));
  handlers.notificationclick({ notification: { close() {}, data: shown.o.data }, waitUntil: p => { wait = p; } });
  await wait;
  assert.equal(opened, 'https://k.example/?from=alert&sid=S1#/alert');
});

test('manifest is valid and its icons exist', () => {
  const m = JSON.parse(readFileSync(web('manifest.webmanifest'), 'utf8'));
  assert.equal(m.display, 'standalone');
  assert.ok(m.icons.some(i => i.purpose === 'maskable'));
  for (const i of m.icons) assert.ok(existsSync(web(i.src)), i.src);
});

test('every data-i18n key has English and Hindi text', () => {
  const window = {};
  runInNewContext(readFileSync(web('i18n.js'), 'utf8'), { window });
  const keys = [...html.matchAll(/data-i18n="([^"]+)"/g)].map(m => m[1]);
  assert.ok(keys.length >= 10);
  for (const k of keys) {
    const v = window.kanpanI18n.STRINGS[k];
    assert.ok(v, `missing i18n key ${k}`);
    assert.ok(v[0] && /[\u0900-\u097F]/.test(v[1]), `key ${k} needs English and Devanagari text`);
  }
});

test('rider status reads in Hindi when the rider chose Hindi', () => {
  const s = Live.createLive({ sessionId: 'abcdefghijklmnop', riderToken: 't'.repeat(20), contactToken: 'c'.repeat(20), riderLabel: 'Arjun', contactLabel: 'Meera', intervalMin: 30, deadline: 1800000, serverNow: 0 }, 0, '/api');
  const hi = Live.riderLiveView(s, 1000, { lang: 'hi' });
  assert.match(hi.headline, /[\u0900-\u097F]/);
  assert.match(hi.button, /[\u0900-\u097F]/);
  const en = Live.riderLiveView(s, 1000, {});
  assert.equal(en.button, 'Check in');
});

test('every event type the backend records has a specific, non-reassuring description', () => {
  const types = new Set();
  for (const f of readdirSync(new URL('../backend/src/', import.meta.url)).filter(f => f.endsWith('.mjs'))) {
    for (const m of readFileSync(new URL('../backend/src/' + f, import.meta.url), 'utf8').matchAll(/type: '([a-z_]+)'/g)) types.add(m[1]);
  }
  const tl = { session: { riderLabel: 'Arjun', intervalMin: 30, deadline: 0 }, events: [] };
  for (const type of types) {
    const outcomes = type === 'notification' ? ['accepted', 'failed', 'gone', 'no_subscription', 'not_sent', 'exhausted', 'gave_up'] : [undefined];
    for (const outcome of outcomes) {
      tl.events = [{ type, at: 0, dueAt: 0, lastAt: 0, outcome, role: 'contact', step: 'primary', channel: 'webpush' }];
      const v = Live.contactLiveView(tl, { fetchedAt: 0, clientNow: 0 });
      const e = v.events[0];
      assert.notEqual(e.title, 'Shift update', `no description for ${type}`);
      assert.ok(!/\b(safe|fine|delivered|is ok)\b/i.test(e.title + ' ' + e.detail), `${type}/${outcome} sounds reassuring: ${e.detail}`);
    }
  }
});

test('overdue events say which mechanism recorded them; read-repair is never presented as the timer', () => {
  const tl = { session: { riderLabel: 'Arjun', intervalMin: 30, deadline: 0 }, events: [] };
  const d = source => { tl.events = [{ type: 'overdue', at: 0, dueAt: 0, source }]; return Live.contactLiveView(tl, { fetchedAt: 0, clientNow: 0 }).events[0].detail; };
  assert.match(d('scheduler'), /independent timer/);
  assert.match(d('read'), /when this page was opened/);
  assert.doesNotMatch(d('read'), /independent timer/);
  assert.match(d('sweeper'), /backup check/);
});

test('public privacy copy matches what the product now does', () => {
  assert.doesNotMatch(html, /Motion, which is analysed in the tab and never sent/);
  assert.doesNotMatch(html, /No background push, SMS or calls/);
  assert.match(html, /Raw motion never leaves the phone/);
  assert.match(html, /not a safe time/i);
  assert.match(html, /has not been deployed to AWS/);
  // Email addresses are held in the subscription record too, not only by SNS.
  assert.doesNotMatch(html, /stored only by the email service/);
  assert.match(html, /removed when the shift ends or they unsubscribe/);
  // Team summaries outlive the 16 h shift; the copy must say so.
  assert.match(html, /at most 90 days/);
});

test('motion and knock features can never create a check-in by themselves', () => {
  const shift = readFileSync(web('shift-ui.js'), 'utf8');
  // Every tap() call in shift-ui.js sits behind an explicit click handler or the confirmation's "yes".
  const calls = [...shift.matchAll(/UI\(\)\.tap\('([^']+)'\)/g)].map(m => m[1]);
  assert.deepEqual(calls.sort(), ['knock-confirmed', 'motion-prompt-button']);
  assert.match(shift, /if \(why === 'yes'\) UI\(\)\.tap\('knock-confirmed'\)/);
  assert.match(shift, /ci\.addEventListener\('click', \(\) => \{ UI\(\)\.tap\('motion-prompt-button'\)/);
});
