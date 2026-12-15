// Persistent data: leaderboard, match history, artwork gallery.
// Cloud (USE_DYNAMO=true) -> DynamoDB.  Local dev -> plain Redis keys.
import { setTimeout as delay } from 'node:timers/promises';
import { redis } from './redis.js';
import { config } from './config.js';

export const T = (name) => `${config.tablePrefix}-${name}`;

let _ddb;
export async function ddb() {
  if (!_ddb) {
    const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
    const lib = await import('@aws-sdk/lib-dynamodb');
    _ddb = { client: lib.DynamoDBDocumentClient.from(new DynamoDBClient({ region: config.region })), ...lib };
  }
  return _ddb;
}

export async function saveMatch({ code, players }) {
  const ts = Date.now();
  const matchId = `${ts}-${code}`;
  if (!config.useDynamo) {
    const m = redis.multi();
    players.forEach((p, i) => {
      m.zincrby('lb:total', p.score, p.name);
      if (i === 0 && p.score > 0) m.zincrby('lb:wins', 1, p.name);
    });
    m.lpush('matches', JSON.stringify({ matchId, code, ts, players })).ltrim('matches', 0, 99);
    await m.exec();
    return;
  }
  const d = await ddb();
  await d.client.send(new d.PutCommand({ TableName: T('matches'), Item: { matchId, code, ts, players } }));
  await Promise.all(players.map((p, i) => d.client.send(new d.UpdateCommand({
    TableName: T('leaderboard'),
    Key: { name: p.name },
    UpdateExpression: 'ADD totalScore :s, games :one, wins :w',
    ExpressionAttributeValues: { ':s': p.score, ':one': 1, ':w': i === 0 && p.score > 0 ? 1 : 0 },
  }))));
}

export async function getLeaderboard(limit = 10) {
  if (!config.useDynamo) {
    const r = await redis.zrevrange('lb:total', 0, limit - 1, 'WITHSCORES');
    const out = [];
    for (let i = 0; i < r.length; i += 2) out.push({ name: r[i], totalScore: Number(r[i + 1]) });
    return out;
  }
  const d = await ddb();
  const r = await d.client.send(new d.ScanCommand({ TableName: T('leaderboard') })); // fine at class scale; add a GSI to scale
  return (r.Items || []).sort((a, b) => b.totalScore - a.totalScore).slice(0, limit)
    .map(({ name, totalScore, wins, games }) => ({ name, totalScore, wins, games }));
}

export async function addArtwork({ key, url, word, drawer, code }) {
  const item = { pk: 'gallery', ts: Date.now(), key, url, word, drawer, code };
  const pending = `art:meta:${key}`;
  if (!config.useDynamo) {
    // Only one concurrent confirmation can consume the pending upload.
    await redis.eval(`
      if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
      redis.call('LPUSH', KEYS[2], ARGV[1])
      redis.call('LTRIM', KEYS[2], 0, 99)
      return redis.call('DEL', KEYS[1])
    `, 2, pending, 'gallery', JSON.stringify(item));
    return;
  }
  await writeGalleryItem(item);
  await redis.del(pending); // Keep metadata available if DynamoDB failed.
}

async function cancellationReason(err, d, TableName, marker, slot) {
  if (err.name === 'TransactionConflictException') return 'conflict';
  if (err.name !== 'TransactionCanceledException') throw err;
  const codes = (err.CancellationReasons || []).map((r) => r?.Code);
  const incomplete = codes.length !== 2 || !codes[0] || !codes[1] || codes.every((c) => c === 'None');
  const exists = async (Key) => (await d.client.send(new d.GetCommand({ TableName, Key, ConsistentRead: true }))).Item;
  if (incomplete ? await exists(marker) : codes[0] === 'ConditionalCheckFailed') return 'duplicate';
  if (codes.includes('TransactionConflict')) return 'conflict';
  if (codes.some((c) => c && c !== 'None' && c !== 'ConditionalCheckFailed')) throw err;
  if (incomplete ? await exists(slot) : codes[1] === 'ConditionalCheckFailed') return 'collision';
  throw err;
}

// Same two keys and transaction order as gallery-writer, including during rollout.
async function writeGalleryItem(item) {
  const d = await ddb();
  const TableName = T('gallery');
  const marker = { pk: `artwork#${item.key}`, ts: 0 };
  for (let attempt = 0; attempt < 10; attempt++) {
    const items = [{ ...marker, galleryTs: item.ts }, { ...item }];
    try {
      await d.client.send(new d.TransactWriteCommand({
        TransactItems: items.map((Item) => ({ Put: { TableName, Item, ConditionExpression: 'attribute_not_exists(pk)' } })),
      }));
      return;
    } catch (err) {
      const reason = await cancellationReason(err, d, TableName, marker, { pk: item.pk, ts: item.ts });
      if (reason === 'duplicate') return;
      if (reason === 'collision') item.ts++;
      else await delay(Math.random() * Math.min(200, 10 * 2 ** attempt));
    }
  }
  throw new Error('Gallery transaction exhausted 10 attempts');
}

export async function listArtworks(limit = 24) {
  if (!config.useDynamo) return (await redis.lrange('gallery', 0, limit - 1)).map((s) => JSON.parse(s));
  const d = await ddb();
  const r = await d.client.send(new d.QueryCommand({
    TableName: T('gallery'),
    KeyConditionExpression: 'pk = :p',
    ExpressionAttributeValues: { ':p': 'gallery' },
    ScanIndexForward: false,
    Limit: limit,
  }));
  return r.Items || [];
}
