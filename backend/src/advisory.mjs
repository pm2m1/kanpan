// Advisory text. Deterministic templates (shared/advisory.cjs) are always
// computed first and are always the fallback. An optional Amazon Bedrock
// model may *rephrase* one template for clarity; its output is accepted only
// if it is valid JSON {title, body}, short, keeps every number, time and name
// from the template, and contains none of the forbidden claims (safe,
// diagnosis, emergency, ...). It never decides anything: what to send, to
// whom and when is decided by the deterministic code that calls this.

import { createRequire } from 'node:module';
import { HttpError } from './core-errors.mjs';

const require = createRequire(import.meta.url);
const Advisory = require('./shared/advisory.cjs');

export function checkRephrase(template, out) {
  if (!out || typeof out.title !== 'string' || typeof out.body !== 'string') return 'not_json_title_body';
  if (out.title.length > 90 || out.body.length > 420) return 'too_long';
  const text = out.title + ' ' + out.body;
  if (Advisory.FORBIDDEN.some(re => re.test(text))) return 'forbidden_claim';
  const want = Advisory.factsOf(template.title + ' ' + template.body), got = Advisory.factsOf(text);
  if (want.join('|') !== got.join('|')) return 'facts_changed';
  for (const name of template.names || []) if (name && !text.includes(name)) return 'name_missing';
  return null;
}

// Bedrock Converse adapter. `client` and `ConverseCommand` are injected
// (tests use a fake; production imports @aws-sdk/client-bedrock-runtime).
export function createBedrockRephraser({ client, ConverseCommand, modelId, timeoutMs = 3000 }) {
  if (!client || !modelId) return null;
  return async function rephrase(template) {
    const system = [{ text: 'You rewrite a short safety-app notification to be clearer for a delivery rider or family member. Keep the same language (English or Hindi). Keep every number, time and name exactly. Do not add facts, advice, diagnoses or reassurance. Never say anyone is safe, fine, ill, or in an emergency. Reply with JSON only: {"title": "...", "body": "..."}.' }];
    const messages = [{ role: 'user', content: [{ text: JSON.stringify({ lang: template.lang, title: template.title, body: template.body }) }] }];
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await client.send(new ConverseCommand({ modelId, system, messages, inferenceConfig: { maxTokens: 300, temperature: 0.2 } }), { abortSignal: ctrl.signal });
      const text = res && res.output && res.output.message && res.output.message.content && res.output.message.content.map(c => c.text || '').join('');
      return JSON.parse(String(text || '').trim().replace(/^```(?:json)?|```$/g, ''));
    } finally { clearTimeout(t); }
  };
}

export function createAdvisory({ service, rephrase = null, log = () => {} }) {
  async function compose(kind, data, lang, { allowModel = true } = {}) {
    const m = Advisory.message(kind, data, lang);
    const base = { ...m, names: [data.rider, data.contact].filter(n => n && (m.title + m.body).includes(n)) };
    if (!rephrase || !allowModel) return strip(base);
    try {
      const out = await rephrase(base);
      const bad = checkRephrase(base, out);
      if (bad) { log('warn', 'advisory_rejected', { kind, why: bad }); return strip({ ...base, modelRejected: bad }); }
      return { kind, lang: base.lang, title: out.title, body: out.body, source: 'model_rephrased', fallback: strip(base) };
    } catch (err) {
      log('warn', 'advisory_model_failed', { kind, err: String(err && err.name || err) });
      return strip({ ...base, modelFailed: true });
    }
  }
  const strip = ({ names, ...m }) => m;

  async function forSession(sid, token, q = {}) {
    const { meta } = await service.loadAuthorized(sid, token);
    const kind = String(q.kind || 'checkinRequest');
    if (!['checkinRequest', 'overdue', 'environment', 'motion'].includes(kind)) throw new HttpError(400, 'bad_kind', 'Unknown advisory kind.');
    const lang = q.lang === 'hi' ? 'hi' : meta.lang === 'hi' ? 'hi' : 'en';
    const data = { rider: meta.riderLabel, contact: meta.contactLabel, dueAt: meta.deadline, tz: meta.tz || 'Asia/Kolkata', zone: meta.zone || '' };
    return compose(kind, data, lang);
  }
  return { compose, forSession };
}
