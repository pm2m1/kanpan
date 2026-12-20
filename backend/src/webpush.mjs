// Standards-based Web Push on node:crypto, no dependencies.
//   RFC 8291  Message Encryption for Web Push (aes128gcm, RFC 8188)
//   RFC 8292  VAPID (ES256 JWT in the Authorization header)
//   RFC 8030  Generic Event Delivery Using HTTP Push (TTL, Urgency, Topic)
//
// The push service (Apple, Google, Mozilla) only ever sees ciphertext; the
// payload is readable only by the subscribed browser. A 201 from the push
// service means it *accepted* the message, not that anyone saw it.

import { createECDH, createHmac, createCipheriv, createDecipheriv, createPrivateKey, sign, randomBytes } from 'node:crypto';

const b64u = buf => Buffer.from(buf).toString('base64url');
const unb64u = s => Buffer.from(String(s), 'base64url');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();

export function generateVapidKeys() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { publicKey: b64u(ecdh.getPublicKey()), privateKey: b64u(ecdh.getPrivateKey()) };
}

// Push services of the browsers Kanpan supports. In production the server
// only POSTs to these, so a subscription cannot point the Lambda at an
// arbitrary URL (server-side request forgery).
export const PUSH_SERVICE_HOSTS = Object.freeze([
  'fcm.googleapis.com',            // Chrome, Edge (Android), Samsung Internet
  'updates.push.services.mozilla.com', // Firefox
  'push.apple.com',                // Safari / iOS Home Screen apps (web.push.apple.com)
  'notify.windows.com'             // Edge on Windows (WNS)
]);

function hostAllowed(host, allowedHosts) {
  return allowedHosts.some(h => host === h || host.endsWith('.' + h));
}

// Validates a PushSubscription JSON from the browser. `allowedHosts`, when
// given, restricts endpoints to those push services (and their subdomains).
export function validateSubscription(sub, { allowedHosts = null } = {}) {
  if (!sub || typeof sub !== 'object') return 'missing';
  let url;
  try { url = new URL(sub.endpoint); } catch { return 'bad_endpoint'; }
  if (url.protocol !== 'https:' || String(sub.endpoint).length > 1024) return 'bad_endpoint';
  if (url.username || url.password || url.port) return 'bad_endpoint';
  const host = url.hostname.toLowerCase();
  // Never an IP literal, a single-label name or a private-looking name.
  if (/^[\d.]+$/.test(host) || host.includes(':') || host.startsWith('[') || !host.includes('.') ||
      /(^|\.)(localhost|local|internal|localdomain|home|lan)$/.test(host)) return 'bad_endpoint';
  if (allowedHosts && !hostAllowed(host, allowedHosts)) return 'unknown_push_service';
  const keys = sub.keys || {};
  let p, a;
  try { p = unb64u(keys.p256dh); a = unb64u(keys.auth); } catch { return 'bad_keys'; }
  if (p.length !== 65 || p[0] !== 4 || a.length !== 16) return 'bad_keys';
  return null;
}

// RFC 8291 §3.4 encryption of one record. `salt` and `asPrivate` are
// injectable only for the RFC's test vector.
export function encrypt({ payload, p256dh, auth, salt = randomBytes(16), asPrivate, rs = 4096 }) {
  const uaPublic = unb64u(p256dh), authSecret = unb64u(auth);
  const ecdh = createECDH('prime256v1');
  if (asPrivate) ecdh.setPrivateKey(unb64u(asPrivate)); else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(uaPublic);
  const prkKey = hmac(authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = hmac(prkKey, Buffer.concat([keyInfo, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);
  const plain = Buffer.concat([Buffer.from(payload), Buffer.from([2])]);
  if (plain.length + 16 > rs) throw new Error('payload too large for one record');
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  Buffer.from(salt).copy(header, 0);
  header.writeUInt32BE(rs, 16);
  header[20] = asPublic.length;
  return Buffer.concat([header, asPublic, ct]);
}

// Inverse, used only by tests (the browser does this in real life).
export function decrypt({ body, uaPrivate, auth }) {
  const salt = body.subarray(0, 16), idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen), ct = body.subarray(21 + idlen);
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(unb64u(uaPrivate));
  const uaPublic = ecdh.getPublicKey();
  const prkKey = hmac(unb64u(auth), ecdh.computeSecret(asPublic));
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);
  const d = createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  let end = plain.length - 1;
  while (end >= 0 && plain[end] === 0) end--;
  if (plain[end] !== 2) throw new Error('bad padding delimiter');
  return plain.subarray(0, end).toString('utf8');
}

// RFC 8292 VAPID Authorization header value.
export function vapidAuthorization({ endpoint, subject, publicKey, privateKey, now = Date.now(), ttlS = 12 * 3600 }) {
  if (!/^(mailto:|https:)/.test(subject || '')) throw new Error('VAPID subject must be mailto: or https:');
  const pub = unb64u(publicKey);
  const jwk = { kty: 'EC', crv: 'P-256', d: privateKey, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) };
  const key = createPrivateKey({ key: jwk, format: 'jwk' });
  const header = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64u(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + ttlS, sub: subject }));
  const sig = sign('sha256', Buffer.from(`${header}.${claims}`), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${header}.${claims}.${b64u(sig)}, k=${publicKey}`;
}

// A notification channel that sends through Web Push. `fetch` is injected.
export function createWebPushChannel({ publicKey, privateKey, subject, fetch: f = globalThis.fetch, timeoutMs = 8000, clock = () => Date.now() }) {
  if (!publicKey || !privateKey || !subject) return null;
  return {
    name: 'webpush',
    publicKey,
    async send(sub, message) {
      const body = encrypt({ payload: JSON.stringify(message), p256dh: sub.keys.p256dh, auth: sub.keys.auth });
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeoutMs);
      let res;
      try {
        res = await f(sub.endpoint, {
          method: 'POST', signal: ctrl.signal,
          headers: {
            authorization: vapidAuthorization({ endpoint: sub.endpoint, subject, publicKey, privateKey, now: clock() }),
            'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream',
            ttl: String(message.ttlS || 3600), urgency: message.urgency || 'high',
            ...(message.topic ? { topic: String(message.topic).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) } : {})
          },
          body
        });
      } catch (err) {
        throw Object.assign(new Error('push network error'), { transient: true, code: 'network' });
      } finally { clearTimeout(t); }
      if (res.status === 201 || res.status === 202 || res.status === 200) return { status: 'accepted', providerId: res.headers && res.headers.get ? res.headers.get('location') : null };
      if (res.status === 404 || res.status === 410) throw Object.assign(new Error('subscription gone'), { gone: true, code: 'gone_' + res.status });
      if (res.status === 429 || res.status >= 500) throw Object.assign(new Error('push service busy'), { transient: true, code: 'http_' + res.status });
      throw Object.assign(new Error('push rejected'), { code: 'http_' + res.status });
    }
  };
}
