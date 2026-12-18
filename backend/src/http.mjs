// HTTP routing for API Gateway HTTP API (payload v2) and the local server.
// Tokens travel only in the Authorization header and are never logged.

import { HttpError } from './core.mjs';

const MAX_BODY = 2048;
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };

const reply = (status, body) => ({ statusCode: status, headers: JSON_HEADERS, body: JSON.stringify(body) });

function bearer(headers) {
  const h = headers && (headers.authorization || headers.Authorization);
  const m = typeof h === 'string' && /^Bearer ([A-Za-z0-9_-]{16,128})$/.exec(h.trim());
  return m ? m[1] : null;
}

function parseBody(event) {
  if (!event.body) return {};
  const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
  if (raw.length > MAX_BODY) throw new HttpError(413, 'too_large', 'Request body too large.');
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
    return v;
  } catch {
    throw new HttpError(400, 'bad_json', 'Body must be a JSON object.');
  }
}

export async function handleHttp(event, service, log = () => {}) {
  const started = Date.now();
  const method = (event.requestContext && event.requestContext.http && event.requestContext.http.method) || event.httpMethod || 'GET';
  const path = (event.rawPath || event.path || '/').replace(/\/+$/, '') || '/';
  let route = 'unknown';
  let res;
  try {
    const parts = path.split('/').filter(Boolean);
    if (method === 'GET' && path === '/health') {
      route = 'health';
      res = reply(200, { ok: true });
    } else if (method === 'POST' && path === '/sessions') {
      route = 'start';
      res = reply(201, await service.startSession(parseBody(event)));
    } else if (parts[0] === 'sessions' && parts.length >= 2) {
      const sid = parts[1];
      const token = bearer(event.headers);
      if (method === 'GET' && parts.length === 2) {
        route = 'timeline';
        res = reply(200, await service.timeline(sid, token));
      } else if (method === 'POST' && parts[2] === 'checkins' && parts.length === 3) {
        route = 'checkin';
        const out = await service.checkIn(sid, token, parseBody(event));
        res = reply(out.status === 'recorded' ? 201 : 200, out);
      } else if (method === 'POST' && parts[2] === 'end' && parts.length === 3) {
        route = 'end';
        res = reply(200, await service.endSession(sid, token));
      }
    }
    if (!res) res = reply(404, { error: 'not_found', message: 'No such route.' });
  } catch (err) {
    if (err instanceof HttpError) {
      res = reply(err.status, { error: err.code, message: err.message });
    } else {
      log('error', 'unhandled', { route, err: String(err && err.name || 'Error'), code: err && (err.code || err.Code) || null, detail: String(err && err.message || '').slice(0, 200) });
      res = reply(500, { error: 'internal', message: 'Something went wrong on Kanpan’s side. Your check-in is still saved on your phone; try again.' });
    }
  }
  log('info', 'request', { route, method, status: res.statusCode, ms: Date.now() - started });
  return res;
}

// One JSON line per log entry. CloudWatch Logs Insights can query these.
export function jsonLogger(base = {}) {
  return (level, msg, fields = {}) => {
    const line = { level, msg, ...base, ...fields };
    if (line.sid) line.sid = String(line.sid).slice(0, 6); // enough to correlate, not to access
    console.log(JSON.stringify(line));
  };
}
