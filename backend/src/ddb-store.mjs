// DynamoDB single-table store. One partition per session:
//   pk = S#<sid>   sk = META          session state, version counters
//                  sk = K#<key>       idempotency record for one check-in key
//                  sk = E#<time>#...  timeline events, sorted by time
// Every item carries `ttl`, so DynamoDB deletes the whole shift after expiry.
//
// The client and command classes are injected, so tests run without the SDK.

import { ConflictError, DuplicateKeyError } from './core.mjs';

const pk = sid => 'S#' + sid;
const strip = item => {
  if (!item) return null;
  const { pk: _p, sk: _s, ttl: _t, ...rest } = item;
  return rest;
};

export function createDdbStore({ client, table, commands }) {
  const { GetCommand, PutCommand, QueryCommand, TransactWriteCommand } = commands;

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
      const out = [];
      let ExclusiveStartKey;
      do {
        const r = await client.send(new QueryCommand({
          TableName: table,
          KeyConditionExpression: 'pk = :pk AND begins_with(sk, :e)',
          ExpressionAttributeValues: { ':pk': pk(sid), ':e': 'E#' },
          ConsistentRead: true,
          ExclusiveStartKey
        }));
        for (const it of r.Items || []) out.push({ ...strip(it), sk: it.sk });
        ExclusiveStartKey = r.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return out;
    },

    async commit(sid, expect, metaSet, keyPut, eventPuts, ttl) {
      const names = {};
      const values = { ':dv': expect.deadlineVer, ':ov': expect.overdueVer };
      const sets = Object.entries(metaSet).map(([k, v], i) => {
        names['#f' + i] = k;
        values[':v' + i] = v;
        return `#f${i} = :v${i}`;
      });
      const items = [{
        Update: {
          TableName: table,
          Key: { pk: pk(sid), sk: 'META' },
          UpdateExpression: 'SET ' + sets.join(', '),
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
    }
  };
}
