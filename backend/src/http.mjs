// HTTP routing for API Gateway HTTP API (payload v2) and the local server.
// Tokens travel only in the Authorization header and are never logged.
//
// Every route is reachable with or without the /v1 prefix. The original
// routes (/sessions, /sessions/{id}, /checkins, /end) keep their exact
// behaviour. See docs/openapi.yaml.
//
// `target` is either the platform (createPlatform) or, for backwards
// compatibility with the first tests, the bare core service.

import { HttpError } from './core-errors.mjs';

const MAX_BODY = 2048;
const MAX_FRAMES_BODY = 16384;
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };

const reply = (status, body) => ({ statusCode: status, headers: JSON_HEADERS, body: JSON.stringify(body) });
const notFound = () => reply(404, { error: 'not_found', message: 'No such route.' });

function bearer(headers) {
  const h = headers && (headers.authorization || headers.Authorization);
  const m = typeof h === 'string' && /^Bearer ([A-Za-z0-9_-]{16,128})$/.exec(h.trim());
  return m ? m[1] : null;
}

function parseBody(event, limit = MAX_BODY) {
  if (!event.body) return {};
  const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
  if (raw.length > limit) throw new HttpError(413, 'too_large', 'Request body too large.');
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
    return v;
  } catch {
    throw new HttpError(400, 'bad_json', 'Body must be a JSON object.');
  }
}

function queryOf(event) {
  if (event.queryStringParameters) return { ...event.queryStringParameters };
  const q = {};
  if (event.rawQueryString) for (const [k, v] of new URLSearchParams(event.rawQueryString)) q[k] = v;
  return q;
}

// Calls module.fn if the platform provides it, else 404.
function need(mod, fn) {
  if (!mod || typeof mod[fn] !== 'function') throw new HttpError(404, 'not_found', 'No such route.');
  return mod[fn].bind(mod);
}

export async function handleHttp(event, target, log = () => {}) {
  const started = Date.now();
  const p = target && target.service ? target : { service: target };
  const svc = p.service;
  const method = (event.requestContext && event.requestContext.http && event.requestContext.http.method) || event.httpMethod || 'GET';
  let path = (event.rawPath || event.path || '/').replace(/\/+$/, '') || '/';
  if (path === '/v1' || path.startsWith('/v1/')) path = path.slice(3) || '/';
  let route = 'unknown';
  let res;
  try {
    const parts = path.split('/').filter(Boolean);
    const token = bearer(event.headers);
    const q = queryOf(event);
    const is = (m, n, ...names) => method === m && parts.length === n && names.every((x, i) => x == null || parts[i] === x);

    if (is('GET', 1, 'health')) { route = 'health'; res = reply(200, { ok: true }); }
    else if (is('POST', 1, 'sessions')) { route = 'start'; res = reply(201, await svc.startSession(parseBody(event))); }
    else if (parts[0] === 'sessions' && parts.length >= 2) {
      const sid = parts[1];
      const sub = parts.slice(2).join('/');
      if (method === 'GET' && (sub === '' || sub === 'history')) { route = 'timeline'; res = reply(200, await svc.timeline(sid, token)); }
      else if (method === 'POST' && sub === 'checkins') {
        route = 'checkin';
        const out = await svc.checkIn(sid, token, parseBody(event));
        res = reply(out.status === 'recorded' ? 201 : 200, out);
      }
      else if (method === 'POST' && sub === 'end') { route = 'end'; res = reply(200, await svc.endSession(sid, token)); }
      else if (method === 'POST' && sub === 'revoke') { route = 'revoke'; res = reply(200, await svc.revokeLink(sid, token, parseBody(event))); }
      else if (method === 'POST' && sub === 'frames') { route = 'frames'; res = reply(202, await need(p.telemetry, 'frames')(sid, token, parseBody(event, MAX_FRAMES_BODY))); }
      else if (method === 'POST' && sub === 'heartbeat') { route = 'heartbeat'; res = reply(200, await need(p.telemetry, 'heartbeat')(sid, token, parseBody(event))); }
      else if (method === 'GET' && sub === 'state') { route = 'state'; res = reply(200, await need(p.telemetry, 'state')(sid, token, q)); }
      else if (method === 'GET' && sub === 'advisory') { route = 'advisory'; res = reply(200, await need(p.advisory, 'forSession')(sid, token, q)); }
      else if (method === 'POST' && (sub === 'acknowledge' || sub === 'notifications/acknowledge')) { route = 'ack'; res = reply(200, await need(p.escalation, 'acknowledge')(sid, token, parseBody(event))); }
      else if (method === 'POST' && sub === 'notifications/subscribe') { route = 'subscribe'; res = reply(201, await need(p.escalation, 'subscribe')(sid, token, parseBody(event, 4096))); }
      else if (method === 'POST' && sub === 'notifications/unsubscribe') { route = 'unsubscribe'; res = reply(200, await need(p.escalation, 'unsubscribe')(sid, token, parseBody(event))); }
      else if (method === 'POST' && sub === 'notifications/viewed') { route = 'viewed'; res = reply(200, await need(p.escalation, 'viewed')(sid, token, parseBody(event))); }
      else if (method === 'GET' && sub === 'notifications') { route = 'notifications'; res = reply(200, await need(p.escalation, 'list')(sid, token)); }
    }
    else if (is('GET', 2, 'notifications', 'config')) { route = 'notify-config'; res = reply(200, await need(p.escalation, 'config')()); }
    else if (is('GET', 1, 'zones')) { route = 'zones'; res = reply(200, await need(p.environment, 'zones')()); }
    else if (is('GET', 1, 'weather')) { route = 'weather'; res = reply(200, await need(p.environment, 'weather')(q)); }
    else if (is('GET', 1, 'exposure')) { route = 'exposure'; res = reply(200, await need(p.environment, 'exposure')(q)); }
    else if (is('GET', 1, 'waypoints')) { route = 'waypoints'; res = reply(200, await need(p.environment, 'waypoints')(q)); }
    else if (is('POST', 1, 'teams')) { route = 'team-create'; res = reply(201, await need(p.teams, 'create')(parseBody(event))); }
    else if (is('GET', 2, 'teams')) { route = 'supervisor'; res = reply(200, await need(p.teams, 'supervisor')(parts[1], token)); }
    else if (is('GET', 3, 'teams', null, 'analytics')) { route = 'analytics'; res = reply(200, await need(p.teams, 'analytics')(parts[1], token, q)); }
    else if (is('GET', 1, 'supervisor') && q.team) { route = 'supervisor'; res = reply(200, await need(p.teams, 'supervisor')(q.team, token)); }
    else if (is('GET', 1, 'analytics') && q.team) { route = 'analytics'; res = reply(200, await need(p.teams, 'analytics')(q.team, token, q)); }
    if (!res) res = notFound();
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
// Session ids are cut to 6 characters: enough to correlate, not to access.
// Fields that look like secrets are dropped defensively.
const SECRET_FIELDS = /token|secret|authorization|endpoint|auth|p256dh|email|key$/i;
export function jsonLogger(base = {}, sink = line => console.log(line)) {
  return (level, msg, fields = {}) => {
    const line = { level, msg, ...base };
    for (const [k, v] of Object.entries(fields)) if (!SECRET_FIELDS.test(k)) line[k] = v;
    if (line.sid) line.sid = String(line.sid).slice(0, 6);
    sink(JSON.stringify(line));
  };
}
