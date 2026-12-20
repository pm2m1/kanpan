// Local stand-in for the AWS stack, for development and LAN demos.
// Same service code, in-memory store, setTimeout instead of EventBridge
// Scheduler, a local notification sink instead of SNS / Web Push, and a
// weather fixture instead of Open-Meteo. Serves web/ and the API under /api.
//
//   node backend/local/server.mjs            # http://localhost:8787
//   PORT=9000 HOST=0.0.0.0 node backend/local/server.mjs
//   KANPAN_WEATHER=open-meteo node backend/local/server.mjs   # real weather (network)
//
// Data lives in memory only and disappears when the process stops. Nothing
// is sent anywhere: notifications land in the local sink, visible at
// GET /api/dev/outbox (local only, never deployed).

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPlatform } from '../src/platform.mjs';
import { createMemStore } from '../src/mem-store.mjs';
import { handleHttp, jsonLogger } from '../src/http.mjs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Weather = require('../src/shared/weather.cjs');

const here = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(here, '../../web');
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.ico': 'image/x-icon' };
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'geolocation=(), microphone=(), camera=(), accelerometer=(self), gyroscope=(self)',
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
};

export function createLocalScheduler(getService, log) {
  const timers = new Map();
  return {
    async schedule({ kind = 'deadline', sessionId, ver, at, suffix = '' }) {
      const name = kind + ':' + sessionId + ':' + ver + (suffix ? ':' + suffix : '');
      clearTimeout(timers.get(name));
      const wait = Math.max(0, Math.ceil(at / 1000) * 1000 + 1000 - Date.now());
      timers.set(name, setTimeout(async () => {
        timers.delete(name);
        try {
          const result = await getService().timerFired({ kind, sessionId, ver });
          log('info', 'deadline_fired', { sid: sessionId, kind, ver, result: typeof result === 'string' ? result : 'done' });
        } catch (err) {
          log('error', 'timer_failed', { sid: sessionId, kind, err: String(err && err.name || err) });
        }
      }, Math.min(wait, 2 ** 31 - 1)));
    },
    async cancel({ kind = 'deadline', sessionId, ver }) {
      const name = kind + ':' + sessionId + ':' + ver;
      clearTimeout(timers.get(name));
      timers.delete(name);
    },
    pending() { return timers.size; },
    stopAll() { timers.forEach(clearTimeout); timers.clear(); }
  };
}

export function isLoopback(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

export async function startLocal({ port = PORT, host = HOST, quiet = false, store = createMemStore(), weather = process.env.KANPAN_WEATHER || 'fixture', sweepMs = 60000, clock } = {}) {
  const log = quiet ? () => {} : jsonLogger({ fn: 'local' });
  let platform;
  const scheduler = createLocalScheduler(() => platform.service, log);
  // Weather: a labelled fixture by default (no network). Open-Meteo only when
  // explicitly asked for with KANPAN_WEATHER=open-meteo.
  const weatherProvider = weather === 'open-meteo' ? Weather.openMeteoProvider({}) : Weather.fixtureProvider(clock ? { clock } : {});
  platform = await createPlatform({ store, scheduler, log, mode: 'local', weatherProvider, ...(clock ? { clock } : {}) });
  // The local equivalent of the recurring sweeper schedule.
  const sweeper = setInterval(() => platform.service.sweep().catch(() => {}), sweepMs);
  sweeper.unref();

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://local');
    if (url.pathname.startsWith('/api/') || url.pathname === '/api') {
      const cors = { 'access-control-allow-origin': '*' };
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { ...cors, 'access-control-allow-headers': 'authorization,content-type', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-max-age': '600' });
        return res.end();
      }
      // Local-only developer endpoint: what the notification sink "sent".
      // Served only to this machine: with HOST=0.0.0.0 (phone testing on a LAN)
      // other devices must not read rider names from the sink.
      if (url.pathname === '/api/dev/outbox' && req.method === 'GET' && platform.sink) {
        if (!isLoopback(req.socket.remoteAddress)) { res.writeHead(403, { 'content-type': 'application/json' }); return res.end('{"error":"local_only"}'); }
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', ...cors });
        return res.end(JSON.stringify({ note: 'Local notification sink. Nothing here was sent to a real person.', messages: platform.sink.outbox }));
      }
      let body = '';
      let tooBig = false;
      for await (const chunk of req) { body += chunk; if (body.length > 20000) { tooBig = true; break; } }
      if (tooBig) { res.writeHead(413, { 'content-type': 'application/json', ...cors }); return res.end('{"error":"too_large"}'); }
      const out = await handleHttp({
        requestContext: { http: { method: req.method } },
        rawPath: url.pathname.slice(4) || '/',
        rawQueryString: url.search.slice(1),
        headers: Object.fromEntries(Object.entries(req.headers)),
        body
      }, platform, log);
      res.writeHead(out.statusCode, { ...out.headers, ...cors });
      return res.end(out.body);
    }
    if (url.pathname === '/config.js') {
      res.writeHead(200, { 'content-type': TYPES['.js'], 'cache-control': 'no-store', ...SECURITY_HEADERS });
      const nc = platform.escalation.config();
      return res.end(`window.KANPAN_CONFIG = { api: location.origin + '/api', backend: 'local', webPushKey: ${JSON.stringify(nc.webPush ? nc.webPush.publicKey : '')}, localSink: ${!!nc.local} };\n`);
    }
    let rel;
    try { rel = normalize(decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)).replace(/^([/\\])+/, ''); }
    catch { res.writeHead(400); return res.end(); }
    const file = join(WEB, rel);
    if (!(file === WEB || file.startsWith(WEB + sep))) { res.writeHead(403); return res.end(); }
    try {
      const data = await readFile(file);
      const headers = { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache', ...SECURITY_HEADERS };
      if (rel === 'sw.js') headers['service-worker-allowed'] = '/';
      res.writeHead(200, headers);
      res.end(data);
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Not found');
    }
  });
  server.on('close', () => { scheduler.stopAll(); clearInterval(sweeper); });
  return new Promise(r => server.listen(port, host, () => r({ server, service: platform.service, platform, scheduler, port: server.address().port })));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { port } = await startLocal();
  console.log(`Kanpan local backend on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${port}  (in-memory; notifications go to a local sink; nothing leaves this machine${process.env.KANPAN_WEATHER === 'open-meteo' ? ' except weather requests to Open-Meteo' : ''})`);
}
