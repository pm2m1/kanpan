// DynamoDB single-table store.
//
// Session partition:  pk = S#<sid>
//   sk = META          session state, version counters
//   sk = K#<key>       idempotency record for one check-in key
//   sk = E#<time>#...  timeline events, sorted by time
// Other partitions (generic item API):
//   SWEEP              timers that could not be created, and the notification
//                      outbox (kind=notify), sk = due time
//   S#<sid>  SUB#… / N#… / LIVE    notification subscriptions, deliveries, latest telemetry
//   T#<team>           team META, memberships, weekly summaries
//   W#<zone>           cached weather observation for one zone
// Every item carries `ttl`, so DynamoDB deletes it after expiry.
//
// The client and command classes are injected, so tests run without the SDK.

import { ConflictError, DuplicateKeyError } from './core-errors.mjs';

const pk = sid => 'S#' + sid;
const strip = item => {
  if (!item) return null;
  const { pk: _p, sk: _s, ttl: _t, ...rest } = item;
  return rest;
};
const isCondFail = err => err && (err.name === 'ConditionalCheckFailedException');

function setExpr(set, remove, names, values, prefix = 'f') {
  const parts = Object.entries(set).map(([k, v], i) => {
    names[`#${prefix}${i}`] = k;
    values[`:${prefix}${i}`] = v;
    return `#${prefix}${i} = :${prefix}${i}`;
  });
  const rm = remove.map((k, i) => { names[`#${prefix}r${i}`] = k; return `#${prefix}r${i}`; });
  return (parts.length ? 'SET ' + parts.join(', ') : '') + (rm.length ? ' REMOVE ' + rm.join(', ') : '');
}
function condExpr(expect, names, values) {
  if (!expect) return undefined;
  return Object.entries(expect).map(([k, v], i) => {
    names[`#c${i}`] = k;
    // null means "absent or stored as NULL": items are written with explicit
    // nulls (e.g. ackAt: null), which DynamoDB stores as the NULL type, and
    // attribute_not_exists alone would then never match.
    if (v === null) { values[`:c${i}n`] = 'NULL'; return `(attribute_not_exists(#c${i}) OR attribute_type(#c${i}, :c${i}n))`; }
    values[`:c${i}`] = v;
    return `#c${i} = :c${i}`;
  }).join(' AND ');
}

export function createDdbStore({ client, table, commands }) {
  const { GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand, DeleteCommand } = commands;

  async function queryAll(input, limit) {
    const out = [];
    let ExclusiveStartKey;
    do {
      const r = await client.send(new QueryCommand({ ...input, ExclusiveStartKey }));
      for (const it of r.Items || []) { out.push(it); if (limit && out.length >= limit) return out; }
      ExclusiveStartKey = r.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return out;
  }

  return {
    async createSession(meta, initialEvents) {
      await client.send(new TransactWriteCommand({
        TransactItems: [
          { Put: { TableName: table, Item: { pk: pk(meta.sid), sk: 'META', ...meta }, ConditionExpression: 'attribute_not_exists(pk)' } },
          ...initialEvents.map(e => ({ Put: { TableName: table, Item: { pk: pk(meta.sid), ...e, ttl: meta.ttl } } }))
        ]
      }));
    },

    async getMeta(sid) {
      const r = await client.send(new GetCommand({ TableName: table, Key: { pk: pk(sid), sk: 'META' }, ConsistentRead: true }));
      const m = strip(r.Item);
      return m ? { ...m, ttl: r.Item.ttl } : null;
    },

    async getKey(sid, key) {
      const r = await client.send(new GetCommand({ TableName: table, Key: { pk: pk(sid), sk: 'K#' + key }, ConsistentRead: true }));
      return strip(r.Item);
    },

    async listEvents(sid) {
      const items = await queryAll({
        TableName: table,
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :e)',
        ExpressionAttributeValues: { ':pk': pk(sid), ':e': 'E#' },
        ConsistentRead: true
      });
      return items.map(it => ({ ...strip(it), sk: it.sk }));
    },

    // One TransactWriteItems call: the META version check, the idempotency
    // key, the timeline events and `itemPuts` (generic items in other
    // partitions, e.g. the notification outbox entry and the escalation
    // record) succeed or fail together. Every put is put-if-absent.
    async commit(sid, expect, metaSet, keyPut, eventPuts, ttl, metaRemove = [], itemPuts = []) {
      const names = {};
      const values = { ':dv': expect.deadlineVer, ':ov': expect.overdueVer };
      const items = [{
        Update: {
          TableName: table,
          Key: { pk: pk(sid), sk: 'META' },
          UpdateExpression: setExpr(metaSet, metaRemove, names, values),
          ConditionExpression: 'deadlineVer = :dv AND overdueVer = :ov',
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values
        }
      }];
      let keyIndex = -1;
      if (keyPut) {
        keyIndex = items.length;
        items.push({ Put: { TableName: table, Item: { pk: pk(sid), sk: 'K#' + keyPut.key, ...keyPut.item, ttl }, ConditionExpression: 'attribute_not_exists(pk)' } });
      }
      for (const e of eventPuts) {
        items.push({ Put: { TableName: table, Item: { pk: pk(sid), ...e, ttl }, ConditionExpression: 'attribute_not_exists(pk)' } });
      }
      for (const it of itemPuts) {
        items.push({ Put: { TableName: table, Item: { ttl, ...it.item, pk: it.pk, sk: it.sk }, ConditionExpression: 'attribute_not_exists(pk)' } });
      }
      if (items.length > 100) throw new Error('transaction too large');
      try {
        await client.send(new TransactWriteCommand({ TransactItems: items }));
      } catch (err) {
        if (err && err.name === 'TransactionCanceledException') {
          const reasons = err.CancellationReasons || [];
          if (keyIndex >= 0 && reasons[keyIndex] && reasons[keyIndex].Code === 'ConditionalCheckFailed') throw new DuplicateKeyError('key exists');
          if (reasons.some(r => r && (r.Code === 'ConditionalCheckFailed' || r.Code === 'TransactionConflict'))) throw new ConflictError('version changed');
        }
        throw err;
      }
    },

    async putEvent(sid, event, ttl) {
      try {
        await client.send(new PutCommand({ TableName: table, Item: { pk: pk(sid), ...event, ttl }, ConditionExpression: 'attribute_not_exists(pk)' }));
        return true;
      } catch (err) {
        if (isCondFail(err)) return false;
        throw err;
      }
    },

    async updateMeta(sid, set, { remove = [], expect } = {}) {
      const names = {}, values = {};
      const update = setExpr(set, remove, names, values);
      const cond = ['attribute_exists(pk)', condExpr(expect, names, values)].filter(Boolean).join(' AND ');
      try {
        const r = await client.send(new UpdateCommand({
          TableName: table, Key: { pk: pk(sid), sk: 'META' }, UpdateExpression: update, ConditionExpression: cond,
          ExpressionAttributeNames: names, ...(Object.keys(values).length ? { ExpressionAttributeValues: values } : {}), ReturnValues: 'ALL_NEW'
        }));
        const m = strip(r.Attributes);
        return m ? { ...m, ttl: r.Attributes.ttl } : null;
      } catch (err) {
        if (isCondFail(err)) { if (expect) throw new ConflictError('condition failed'); return null; }
        throw err;
      }
    },

    // ---- generic items ----
    async get(p, sk) {
      const r = await client.send(new GetCommand({ TableName: table, Key: { pk: p, sk }, ConsistentRead: true }));
      return r.Item || null;
    },
    async put(p, sk, item, { ifAbsent = false } = {}) {
      try {
        await client.send(new PutCommand({ TableName: table, Item: { ...item, pk: p, sk }, ...(ifAbsent ? { ConditionExpression: 'attribute_not_exists(pk)' } : {}) }));
        return true;
      } catch (err) {
        if (ifAbsent && isCondFail(err)) return false;
        throw err;
      }
    },
    async update(p, sk, set, { expect, remove = [], create = false } = {}) {
      const names = {}, values = {};
      const update = setExpr(set, remove, names, values);
      const cond = [create ? null : 'attribute_exists(pk)', condExpr(expect, names, values)].filter(Boolean).join(' AND ') || undefined;
      try {
        const r = await client.send(new UpdateCommand({
          TableName: table, Key: { pk: p, sk }, UpdateExpression: update, ...(cond ? { ConditionExpression: cond } : {}),
          ExpressionAttributeNames: names, ...(Object.keys(values).length ? { ExpressionAttributeValues: values } : {}), ReturnValues: 'ALL_NEW'
        }));
        return r.Attributes || null;
      } catch (err) {
        if (isCondFail(err)) throw new ConflictError('condition failed');
        throw err;
      }
    },
    // Key conditions only (no filter after the fact), so `limit` and the order
    // are exact. DynamoDB rejects an empty string as a key value and a
    // BETWEEN whose lower bound is above its upper bound, so:
    //   prefix only      begins_with(sk, prefix)
    //   upTo only        sk <= upTo
    //   prefix and upTo  sk BETWEEN prefix AND min(upTo, prefix + U+FFFF)
    //                    (empty result without a request when upTo < prefix)
    // Sort keys in this table are ASCII, so UTF-8 byte order = string order.
    async query(p, { prefix = '', upTo, limit = 1000, reverse = false } = {}) {
      const values = { ':pk': p };
      let key = 'pk = :pk';
      if (upTo != null && prefix) {
        const ceiling = prefix + '\uffff';
        const hi = upTo < ceiling ? upTo : ceiling;
        if (hi < prefix) return [];
        key += ' AND sk BETWEEN :lo AND :hi'; values[':lo'] = prefix; values[':hi'] = hi;
      } else if (upTo != null) { key += ' AND sk <= :hi'; values[':hi'] = upTo; }
      else if (prefix) { key += ' AND begins_with(sk, :pre)'; values[':pre'] = prefix; }
      return queryAll({ TableName: table, KeyConditionExpression: key, ExpressionAttributeValues: values, ConsistentRead: true, ScanIndexForward: !reverse, Limit: Math.min(limit, 1000) }, limit);
    },
    async del(p, sk) {
      await client.send(new DeleteCommand({ TableName: table, Key: { pk: p, sk } }));
    }
  };
}
