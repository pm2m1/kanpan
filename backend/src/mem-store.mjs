// In-memory store with the same conditional semantics as the DynamoDB store.
// Used by the tests and by the local server. Every method yields to the event
// loop first, so concurrent callers interleave the way Lambda invocations do.

import { ConflictError, DuplicateKeyError, HttpError } from './core.mjs';

const tick = () => new Promise(r => setImmediate(r));
const clone = v => (v == null ? v : structuredClone(v));

export function createMemStore({ beforeCommit } = {}) {
  const metas = new Map();
  const keys = new Map(); // sid -> Map(key -> item)
  const events = new Map(); // sid -> Map(sk -> event)

  return {
    async createSession(meta, initialEvents) {
      await tick();
      if (metas.has(meta.sid)) throw new HttpError(500, 'id_collision', 'Session id collision.');
      metas.set(meta.sid, clone(meta));
      keys.set(meta.sid, new Map());
      events.set(meta.sid, new Map(initialEvents.map(e => [e.sk, clone(e)])));
    },
    async getMeta(sid) { await tick(); return clone(metas.get(sid)) || null; },
    async getKey(sid, key) { await tick(); const k = keys.get(sid); return (k && clone(k.get(key))) || null; },
    async listEvents(sid) {
      await tick();
      const ev = events.get(sid);
      return ev ? [...ev.values()].sort((a, b) => (a.sk < b.sk ? -1 : a.sk > b.sk ? 1 : 0)).map(clone) : [];
    },
    // Atomic: all or nothing, like TransactWriteItems.
    async commit(sid, expect, metaSet, keyPut, eventPuts) {
      await tick();
      if (beforeCommit) await beforeCommit(sid);
      const meta = metas.get(sid);
      if (!meta || meta.deadlineVer !== expect.deadlineVer || meta.overdueVer !== expect.overdueVer) throw new ConflictError('version changed');
      if (keyPut && keys.get(sid).has(keyPut.key)) throw new DuplicateKeyError('key exists');
      const ev = events.get(sid);
      if (eventPuts.some(e => ev.has(e.sk))) throw new ConflictError('event exists');
      Object.assign(meta, clone(metaSet));
      if (keyPut) keys.get(sid).set(keyPut.key, clone(keyPut.item));
      for (const e of eventPuts) ev.set(e.sk, clone(e));
    },
    // test helpers
    _dump(sid) { return { meta: clone(metas.get(sid)), keys: [...(keys.get(sid) || new Map()).keys()], events: [...(events.get(sid) || new Map()).values()].map(clone) }; },
    _sessions() { return [...metas.keys()]; }
  };
}
