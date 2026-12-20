// In-memory store with the same conditional semantics as the DynamoDB store.
// Used by the tests and by the local server. Every method yields to the event
// loop first, so concurrent callers interleave the way Lambda invocations do.
//
// Two layers:
//   * session methods (createSession, getMeta, getKey, listEvents, commit),
//     which the deadline ledger uses;
//   * generic item methods (get, put, update, query, del), keyed by any
//     partition key string, for everything else (sweep entries, notification
//     subscriptions, heartbeats, teams, weather cache).

import { ConflictError, DuplicateKeyError, HttpError } from './core-errors.mjs';

const tick = () => new Promise(r => setImmediate(r));
const clone = v => (v == null ? v : structuredClone(v));
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// Failure injection (tests): failOn(op, info) returns true to make that call
// throw a transient-looking error; beforeOp(op, info) runs before the call so a
// test can interleave another request at an exact point.
export function createMemStore({ beforeCommit, failOn, beforeOp } = {}) {
  const metas = new Map();
  const keys = new Map(); // sid -> Map(key -> item)
  const events = new Map(); // sid -> Map(sk -> event)
  const items = new Map(); // pk -> Map(sk -> item)
  const maybeFail = async (op, info = {}) => {
    if (beforeOp) await beforeOp(op, info);
    if (failOn && (await failOn(op, info))) throw Object.assign(new Error('injected ' + op), { name: 'InjectedFailure', transient: true });
  };

  const part = pk => { if (!items.has(pk)) items.set(pk, new Map()); return items.get(pk); };

  return {
    async createSession(meta, initialEvents) {
      await tick(); await maybeFail('createSession');
      if (metas.has(meta.sid)) throw new HttpError(500, 'id_collision', 'Session id collision.');
      metas.set(meta.sid, clone(meta));
      keys.set(meta.sid, new Map());
      events.set(meta.sid, new Map(initialEvents.map(e => [e.sk, clone(e)])));
    },
    async getMeta(sid) { await tick(); await maybeFail('getMeta', { sid }); return clone(metas.get(sid)) || null; },
    async getKey(sid, key) { await tick(); const k = keys.get(sid); return (k && clone(k.get(key))) || null; },
    async listEvents(sid) {
      await tick(); await maybeFail('listEvents', { sid });
      const ev = events.get(sid);
      return ev ? [...ev.values()].sort((a, b) => cmp(a.sk, b.sk)).map(clone) : [];
    },
    // Atomic: all or nothing, like TransactWriteItems. `itemPuts` are generic
    // items in other partitions written in the same transaction (put-if-absent).
    async commit(sid, expect, metaSet, keyPut, eventPuts, _ttl, metaRemove = [], itemPuts = []) {
      await tick(); await maybeFail('commit', { sid, items: itemPuts.map(i => i.pk + '|' + i.sk) });
      if (beforeCommit) await beforeCommit(sid);
      const meta = metas.get(sid);
      if (!meta || meta.deadlineVer !== expect.deadlineVer || meta.overdueVer !== expect.overdueVer) throw new ConflictError('version changed');
      if (keyPut && keys.get(sid).has(keyPut.key)) throw new DuplicateKeyError('key exists');
      const ev = events.get(sid);
      if (eventPuts.some(e => ev.has(e.sk))) throw new ConflictError('event exists');
      if (itemPuts.some(i => part(i.pk).has(i.sk))) throw new ConflictError('item exists');
      Object.assign(meta, clone(metaSet));
      for (const f of metaRemove) delete meta[f];
      if (keyPut) keys.get(sid).set(keyPut.key, clone(keyPut.item));
      for (const e of eventPuts) ev.set(e.sk, clone(e));
      for (const i of itemPuts) part(i.pk).set(i.sk, clone({ ...i.item, pk: i.pk, sk: i.sk }));
    },
    // Appends one timeline event if its sort key is new. Returns false if it
    // already existed (so callers can deduplicate on deterministic keys).
    async putEvent(sid, event) {
      await tick(); await maybeFail('putEvent', { sid, sk: event.sk });
      const ev = events.get(sid);
      if (!ev || ev.has(event.sk)) return false;
      ev.set(event.sk, clone(event));
      return true;
    },
    // Field update on META that never touches the version pair. Used for
    // heartbeats and settings. Returns the updated META, or null if missing.
    async updateMeta(sid, set, { remove = [], expect } = {}) {
      await tick(); await maybeFail('updateMeta', { sid });
      const meta = metas.get(sid);
      if (!meta) return null;
      if (expect) for (const [k, v] of Object.entries(expect)) if ((meta[k] ?? null) !== v) throw new ConflictError('condition failed');
      Object.assign(meta, clone(set));
      for (const f of remove) delete meta[f];
      return clone(meta);
    },

    // ---- generic items ----
    async get(pk, sk) { await tick(); await maybeFail('get', { pk, sk }); const p = items.get(pk); return (p && clone(p.get(sk))) || null; },
    async put(pk, sk, item, { ifAbsent = false } = {}) {
      await tick(); await maybeFail('put', { pk, sk, item });
      const p = part(pk);
      if (ifAbsent && p.has(sk)) return false;
      p.set(sk, clone({ ...item, pk, sk }));
      return true;
    },
    // Shallow field update. expect: { field: value } conditions (null = absent).
    async update(pk, sk, set, { expect, remove = [], create = false } = {}) {
      await tick(); await maybeFail('update', { pk, sk, set });
      const p = part(pk);
      const cur = p.get(sk);
      if (!cur && !create) throw new ConflictError('missing');
      const base = cur || { pk, sk };
      if (expect) for (const [k, v] of Object.entries(expect)) if ((base[k] ?? null) !== v) throw new ConflictError('condition failed');
      const next = { ...base, ...clone(set) };
      for (const f of remove) delete next[f];
      p.set(sk, next);
      return clone(next);
    },
    async query(pk, { prefix = '', upTo, limit = 1000, reverse = false } = {}) {
      await tick(); await maybeFail('query', { pk, prefix });
      const p = items.get(pk);
      if (!p) return [];
      let list = [...p.values()].filter(i => i.sk.startsWith(prefix) && (upTo == null || i.sk <= upTo)).sort((a, b) => cmp(a.sk, b.sk));
      if (reverse) list.reverse();
      return list.slice(0, limit).map(clone);
    },
    async del(pk, sk) { await tick(); await maybeFail('del', { pk, sk }); const p = items.get(pk); if (p) p.delete(sk); },

    // test helpers
    _dump(sid) { return { meta: clone(metas.get(sid)), keys: [...(keys.get(sid) || new Map()).keys()], events: [...(events.get(sid) || new Map()).values()].sort((a, b) => cmp(a.sk, b.sk)).map(clone) }; },
    _sessions() { return [...metas.keys()]; },
    _items(pk) { return [...(items.get(pk) || new Map()).values()].map(clone); }
  };
}
