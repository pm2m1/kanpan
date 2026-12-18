// Local stand-in for the AWS stack, for development and LAN demos.
// Same service code, in-memory store, setTimeout instead of EventBridge
// Scheduler. Serves web/ and the API under /api on one port.
//
//   node backend/local/server.mjs            # http://localhost:8787
//   PORT=9000 HOST=0.0.0.0 node backend/local/server.mjs
//
// Data lives in memory only and disappears when the process stops.

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createService } from '../src/core.mjs';
import { createMemStore } from '../src/mem-store.mjs';
import { handleHttp, jsonLogger } from '../src/http.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(here, '../../web');
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon' };

export function createLocalScheduler(getService, log) {
  const timers = new Map();
  return {
    async schedule({ sessionId, ver, at }) {
      const name = sessionId + ':' + ver;
      clearTimeout(timers.get(name));
      const wait = Math.max(0, Math.ceil(at / 1000) * 1000 + 1000 - Date.now());
      timers.set(name, setTimeout(async () => {
        timers.delete(name);
        const result = await getService().deadlineFired({ sessionId, ver });
        log('info', 'deadline_fired', { sid: sessionId, ver, result });
      }, Math.min(wait, 2 ** 31 - 1)));
    },
    async cancel({ sessionId, ver }) {
      const name = sessionId + ':' + ver;
      clearTimeout(timers.get(name));
      timers.delete(name);
    },
    stopAll() { timers.forEach(clearTimeout); timers.clear(); }
  };
}

export function startLocal({ port = PORT, host = HOST, quiet = false } = {}) {
  const log = quiet ? () => {} : jsonLogger({ fn: 'local' });
  let svc;
  const scheduler = createLocalScheduler(() => svc, log);
  svc = createService({ store: createMemStore(), scheduler, log });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://local');
    if (url.pathname.startsWith('/api/') || url.pathname === '/api') {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization,content-type', 'access-control-allow-methods': 'GET,POST,OPTIONS' });
        return res.end();
      }
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 4096) break; }
      const out = await handleHttp({
        requestContext: { http: { method: req.method } },
        rawPath: url.pathname.slice(4) || '/',
        headers: Object.fromEntries(Object.entries(req.headers)),
        body
      }, svc, log);
      res.writeHead(out.statusCode, { ...out.headers, 'access-control-allow-origin': '*' });
      return res.end(out.body);
    }
    if (url.pathname === '/config.js') {
      res.writeHead(200, { 'content-type': TYPES['.js'], 'cache-control': 'no-store' });
      return res.end("window.KANPAN_CONFIG = { api: location.origin + '/api', backend: 'local' };\n");
    }
    const rel = normalize(decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)).replace(/^([/\\])+/, '');
    const file = join(WEB, rel);
    if (!file.startsWith(WEB)) { res.writeHead(403); return res.end(); }
    try {
      const data = await readFile(file);
      res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
      res.end(data);
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Not found');
    }
  });
  server.on('close', () => scheduler.stopAll());
  return new Promise(r => server.listen(port, host, () => r({ server, service: svc, port: server.address().port })));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { port } = await startLocal();
  console.log(`Kanpan local backend on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${port}  (in-memory; nothing leaves this machine)`);
}
