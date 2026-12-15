// Exercise the real Express routes and AWS presigner without Redis or AWS access.
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import Redis from 'ioredis';

process.env.AWS_ACCESS_KEY_ID = 'testing';
process.env.AWS_SECRET_ACCESS_KEY = 'testing';
process.env.AWS_EC2_METADATA_DISABLED = 'true';
delete process.env.AWS_PROFILE;
delete process.env.GALLERY_LAMBDA_ENABLED;
const connect = Redis.prototype.connect;
Redis.prototype.connect = async () => {};
const { apiRouter } = await import('../src/api.js');
Redis.prototype.connect = connect;
const { redis } = await import('../src/redis.js');
const { config } = await import('../src/config.js');
const { ddb } = await import('../src/store.js');
const defaultEnabled = config.galleryLambdaEnabled;
const d = await ddb();
const app = express();
app.use('/api', express.json(), apiRouter());
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
const dir = await mkdtemp(path.join(tmpdir(), 'teayrub-art-'));
after(async () => {
  server.close();
  await rm(dir, { recursive: true, force: true });
});

const code = 'ABCDE', playerId = 'artist', word = 'ផ្ទះ', drawer = 'សុខា 🌟';
const pending = new Map(), gallery = [], rows = new Map();
let room;
const id = ({ pk, ts }) => JSON.stringify([pk, ts]);
function transact(command) {
  if (command instanceof d.GetCommand) {
    assert.equal(command.input.ConsistentRead, true);
    return { Item: rows.get(id(command.input.Key)) };
  }
  assert.ok(command instanceof d.TransactWriteCommand);
  const items = command.input.TransactItems.map(({ Put }) => {
    assert.equal(Put.TableName, 'teayrub-gallery');
    assert.equal(Put.ConditionExpression, 'attribute_not_exists(pk)');
    return Put.Item;
  });
  assert.equal(items.length, 2);
  const reasons = items.map((item) => ({ Code: rows.has(id(item)) ? 'ConditionalCheckFailed' : 'None' }));
  if (reasons.some((r) => r.Code !== 'None')) {
    throw Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException', CancellationReasons: reasons });
  }
  for (const item of items) rows.set(id(item), item);
}

beforeEach(() => {
  Object.assign(config, { s3Bucket: 'test-artwork', useDynamo: true, tablePrefix: 'teayrub',
    region: 'ap-southeast-1', galleryLambdaEnabled: defaultEnabled, dataDir: dir });
  pending.clear();
  rows.clear();
  gallery.length = 0;
  room = { phase: 'ROUND_END', turn: '0', drawerId: playerId, lastGuessed: '1', word };
  redis.hgetall = async (key) => {
    if (key === 'room:{ABCDE}' || key === 'room:{FGHIJ}') return { ...room };
    if (key === 'room:{ABCDE}:players') return { [playerId]: JSON.stringify({ name: drawer }) };
    return {};
  };
  redis.set = async (key, value, ...opts) => {
    if (opts.includes('NX') && pending.has(key)) return null;
    pending.set(key, value);
    return 'OK';
  };
  redis.reserveArtwork = async (roomKey, key, matchId, turn, artist, ttl) => {
    assert.equal(ttl, 3600);
    const current = await redis.hgetall(roomKey);
    if ((current.matchId || '') !== matchId || current.turn !== turn || current.phase !== 'ROUND_END'
      || current.drawerId !== artist || !(Number(current.lastGuessed) > 0)) return -1;
    return (await redis.set(key, 1, 'EX', ttl, 'NX')) ? 1 : 0;
  };
  redis.get = async (key) => pending.get(key);
  redis.del = async (key) => pending.delete(key);
  redis.exists = async (key) => pending.has(key);
  redis.eval = async (script, count, key, list, item) => {
    assert.equal(count, 2);
    assert.equal(list, 'gallery');
    if (pending.delete(key)) gallery.unshift(JSON.parse(item));
  };
  d.client.send = transact;
});

const post = (route, body) => fetch(base + '/api/artwork/' + route, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const presign = async () => {
  const res = await post('presign', { code, playerId, word: 'fake', drawer: 'fake', writer: 'fake' });
  assert.equal(res.status, 200);
  return res.json();
};
const confirm = (key) => post('confirm', { key, writer: 'server' });

for (const lambda of [false, true]) {
  test(`turn zero gets a fresh link each match (Lambda enabled: ${lambda})`, async () => {
    config.galleryLambdaEnabled = lambda;
    for (const matchId of ['first', 'second', 'third']) {
      room.matchId = matchId;
      const upload = await presign();
      assert.equal(upload.confirmRequired, !lambda);
      assert.equal((await post('presign', { code, playerId, matchId: 'fake' })).status, 409);
    }
    for (const matchId of ['first', 'second', 'third']) {
      assert.ok(pending.has(`art:once:${code}:${matchId}:0`));
    }
  });
}

test('local reservations isolate rooms and turns and admit one concurrent request', async () => {
  Object.assign(config, { s3Bucket: '', useDynamo: false });
  room.matchId = 'shared';
  const results = await Promise.all(Array.from({ length: 8 }, () => post('presign', { code, playerId })));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409, 409, 409, 409, 409, 409]);
  assert.equal((await post('presign', { code: 'FGHIJ', playerId })).status, 200);
  room.turn = '1';
  await presign();
  assert.ok(pending.has('art:once:ABCDE:shared:1'));
});

test('legacy reservations survive rollout and do not block the next match', async () => {
  pending.set('art:once:ABCDE:0', 1);
  assert.equal((await post('presign', { code, playerId, matchId: 'fake' })).status, 409);
  room.turn = '1';
  await presign();
  assert.ok(pending.has('art:once:ABCDE:1'));
  room.matchId = 'new';
  room.turn = '0';
  await presign();
  assert.ok(pending.has('art:once:ABCDE:0'));
});

test('a match or turn change during presign consumes no reservation', async () => {
  room.matchId = 'old';
  const reserve = redis.reserveArtwork;
  for (const change of [{ matchId: 'new' }, { turn: '1' }]) {
    redis.reserveArtwork = (...args) => {
      Object.assign(room, change);
      return reserve(...args);
    };
    assert.equal((await post('presign', { code, playerId })).status, 403);
    assert.equal(pending.size, 0);
  }
});

test('signs the exact browser headers, trusted Khmer values and create-only PUT for 300 seconds', async () => {
  config.galleryLambdaEnabled = true;
  const { key, uploadUrl, headers, confirmRequired } = await presign();
  assert.match(key, /^artwork\/ABCDE-0-[a-f0-9]{8}\.png$/);
  assert.equal(confirmRequired, false);
  assert.equal(headers['Content-Type'], 'image/png');
  assert.equal(headers['If-None-Match'], '*');
  assert.equal(headers['x-amz-meta-gallery-writer'], 'lambda');
  for (const [name, expected] of Object.entries({ code, word, drawer })) {
    assert.equal(Buffer.from(headers['x-amz-meta-' + name], 'base64').toString(), expected);
  }
  const query = new URL(uploadUrl).searchParams;
  assert.equal(query.get('X-Amz-Expires'), '300');
  assert.ok(query.get('X-Amz-Signature'));
  assert.deepEqual(query.get('X-Amz-SignedHeaders').split(';').sort(),
    ['host', ...Object.keys(headers).map((h) => h.toLowerCase())].sort());
  assert.ok(![...query.keys()].some((k) => /^x-amz-(meta-|checksum-)/i.test(k)));
});

test('only the drawer after a successful round gets one link', async () => {
  assert.equal((await post('presign', { code, playerId: 'other' })).status, 403);
  room.phase = 'DRAWING';
  assert.equal((await post('presign', { code, playerId })).status, 403);
  room.phase = 'ROUND_END';
  room.lastGuessed = '0';
  assert.equal((await post('presign', { code, playerId })).status, 403);
  room.lastGuessed = '1';
  await presign();
  assert.equal((await post('presign', { code, playerId })).status, 409);
});

test('default AWS server upload survives flag activation and older metadata', async () => {
  const { key, headers, confirmRequired } = await presign();
  assert.equal(confirmRequired, true);
  assert.equal(headers['x-amz-meta-gallery-writer'], 'server');
  config.galleryLambdaEnabled = true;
  assert.equal((await confirm(key)).status, 200);
  assert.ok(rows.has(id({ pk: 'artwork#' + key, ts: 0 })));
  assert.equal([...rows.values()].find((item) => item.pk === 'gallery').word, word);
  pending.set('art:meta:legacy', JSON.stringify({ word, drawer, code }));
  assert.equal((await confirm('legacy')).status, 200);
  assert.equal(rows.size, 4);
});

test('legacy confirmation of a Lambda upload stays a no-op across rollback', async () => {
  config.galleryLambdaEnabled = true;
  const { key } = await presign();
  assert.equal((await confirm(key)).status, 200);
  config.galleryLambdaEnabled = false;
  assert.equal((await confirm(key)).status, 200);
  assert.equal(rows.size, 0);
  room.turn = '1';
  const next = await presign();
  assert.equal(next.confirmRequired, true);
  assert.equal((await confirm(next.key)).status, 200);
  assert.equal(rows.size, 2);
});

test('failed DynamoDB write preserves metadata for retry', async (t) => {
  const { key } = await presign();
  const meta = pending.get('art:meta:' + key);
  t.mock.method(console, 'error', () => {});
  d.client.send = async () => { throw new Error('throttled'); };
  assert.equal((await confirm(key)).status, 500);
  assert.equal(pending.get('art:meta:' + key), meta);
  d.client.send = transact;
  assert.equal((await confirm(key)).status, 200);
  assert.equal(rows.size, 2);
  assert.ok(!pending.has('art:meta:' + key));
});

test('overlapping confirmations are idempotent even without cancellation reasons', async () => {
  const { key } = await presign();
  let release;
  const both = new Promise((resolve) => { release = resolve; });
  let writes = 0;
  d.client.send = async (cmd) => {
    if (cmd instanceof d.TransactWriteCommand) {
      if (++writes === 2) release();
      await both;
    }
    try { return transact(cmd); } catch (err) { delete err.CancellationReasons; throw err; }
  };
  const results = await Promise.all([confirm(key), confirm(key)]);
  assert.deepEqual(results.map((r) => r.status), [200, 200]);
  assert.equal(rows.size, 2);
});

test('same millisecond preserves both server-owned uploads', async (t) => {
  const first = await presign();
  room.turn = '1';
  const second = await presign();
  const ts = Date.now();
  t.mock.method(Date, 'now', () => ts);
  assert.equal((await confirm(first.key)).status, 200);
  assert.equal((await confirm(second.key)).status, 200);
  assert.equal(rows.get(id({ pk: 'gallery', ts })).key, first.key);
  assert.equal(rows.get(id({ pk: 'gallery', ts: ts + 1 })).key, second.key);
});

test('local disk and Redis confirmation remain enabled with the flag set', async () => {
  Object.assign(config, { s3Bucket: '', useDynamo: false, galleryLambdaEnabled: true });
  const { key, uploadUrl, headers, confirmRequired } = await presign();
  assert.equal(confirmRequired, true);
  assert.deepEqual(headers, { 'Content-Type': 'image/png' });
  const body = Buffer.from('local test');
  const put = await fetch(base + uploadUrl, { method: 'PUT', headers, body });
  assert.equal(put.status, 204);
  assert.deepEqual(await readFile(path.join(dir, key)), body);
  assert.equal((await confirm(key)).status, 200);
  assert.equal((await confirm(key)).status, 404);
  assert.equal(gallery.length, 1);
  assert.equal(gallery[0].drawer, drawer);
  assert.equal(rows.size, 0);
});
