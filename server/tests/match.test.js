import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import express from 'express';
import Redis from 'ioredis';

// Set TEST_REDIS_PORT only for a disposable local Redis (saveMatch writes history).
const port = process.env.TEST_REDIS_PORT;
const connect = Redis.prototype.connect;
if (port) process.env.REDIS_URL = `redis://127.0.0.1:${Number(port)}`;
else Redis.prototype.connect = async () => {};
process.env.USE_DYNAMO = 'false';
process.env.S3_BUCKET = '';
process.env.ROUNDS = '1';
const game = await import('../src/game.js');
const { initWords } = await import('../src/words.js');
const { redis, sub } = await import('../src/redis.js');
Redis.prototype.connect = connect;

// Keep the room and player hashes. Scores, history and broadcasts are irrelevant here.
function mockRedis() {
  const hashes = new Map();
  const hash = (key) => {
    if (!hashes.has(key)) hashes.set(key, {});
    return hashes.get(key);
  };
  redis.hgetall = async (key) => ({ ...hash(key) });
  redis.hset = (key, field, value) => {
    const fields = typeof field === 'object' ? field : { [field]: value };
    for (const [k, v] of Object.entries(fields)) hash(key)[k] = String(v);
  };
  redis.hsetnx = async (key, field, value) => {
    if (field in hash(key)) return 0;
    redis.hset(key, field, value);
    return 1;
  };
  redis.casPhase = async (key, from, to) => {
    if (hash(key).phase !== from) return 0;
    hash(key).phase = to;
    return 1;
  };
  redis.exists = async (key) => hashes.has(key);
  redis.hexists = async (key, field) => field in hash(key);
  redis.hlen = async (key) => Object.keys(hash(key)).length;
  redis.ownLock = redis.scard = async () => 1;
  redis.smembers = redis.zrange = async () => [];
  redis.publish = async () => {};
  redis.multi = redis.pipeline = () => {
    const batch = {
      hset(...args) { redis.hset(...args); return batch; },
      hdel(key, ...fields) { for (const field of fields) delete hash(key)[field]; return batch; },
      async exec() {},
    };
    for (const op of ['expire', 'del', 'zadd', 'sadd', 'zincrby', 'lpush', 'ltrim']) batch[op] = () => batch;
    return batch;
  };
}

test('concurrent starts, reconnects, turn changes and lobby resets preserve match boundaries', async (t) => {
  let presign;
  if (port) {
    t.after(() => { redis.disconnect(); sub.disconnect(); });
    assert.equal(await redis.dbsize(), 0, 'Use an empty disposable Redis');
    const { apiRouter } = await import('../src/api.js');
    const server = express().use(express.json(), apiRouter()).listen(0, '127.0.0.1');
    t.after(() => { server.close(); });
    await once(server, 'listening');
    presign = (code, playerId) => fetch(`http://127.0.0.1:${server.address().port}/artwork/presign`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, playerId }),
    });
  } else mockRedis();
  await initWords();
  const code = await game.createRoom();
  const uuid = t.mock.method(crypto, 'randomUUID');
  const key = game.K.room(code);
  const players = ['a', 'b', 'c'];
  for (const id of players) await game.joinPlayer(code, id, id);
  const advance = async () => {
    await redis.hset(key, 'phaseEndsAt', 0);
    await game.tick(code);
    return redis.hgetall(key);
  };
  const ids = new Set();
  const reservations = [];
  for (let match = 0; match < 3; match++) {
    await Promise.all(players.map(() => game.handleStart(code)));
    const { matchId } = await redis.hgetall(key);
    assert.match(matchId, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    assert.ok(!ids.has(matchId));
    ids.add(matchId);
    await game.markLeft(code, 'a');
    await game.joinPlayer(code, 'a', 'a');
    await game.handleStart(code);
    assert.equal(uuid.mock.callCount(), match + 1);
    for (let turn = 0; turn < players.length; turn++) {
      const room = await redis.hgetall(key);
      assert.equal(room.phase, 'DRAWING');
      assert.equal(room.turn, String(turn));
      assert.equal(room.matchId, matchId);
      assert.equal(room.lastGuessed, '0');
      if (port) await game.handleGuess(code, players.find((id) => id !== room.drawerId), room.word);
      assert.equal((await advance()).phase, 'ROUND_END');
      if (port) {
        const once = `art:once:${code}:${matchId}:${turn}`;
        const reserve = (id, n) => redis.reserveArtwork(key, once, id, n, room.drawerId, 3600);
        assert.equal(await reserve('stale', turn), -1);
        assert.equal(await reserve(matchId, turn + 1), -1);
        const results = await Promise.all(players.map(() => presign(code, room.drawerId)));
        assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409]);
        assert.ok([3599, 3600].includes(await redis.ttl(once)));
        reservations.push(once);
      }
      await advance();
    }
    assert.equal((await redis.hgetall(key)).phase, 'MATCH_END');
    const lobby = await advance();
    assert.equal(lobby.phase, 'LOBBY');
    assert.equal(lobby.turn, '0');
    assert.equal(lobby.matchId, undefined);
  }
  if (port) assert.equal(await redis.exists(...reservations), reservations.length);
});
