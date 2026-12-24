// node --import tsx --test scripts/polytrack-api.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';

const SUMMER_1 = 'ef949bfd7492a8b329c30fac19713d9ea96256fb8bf1cdb65cb3727c0205b862';
const SUMMER_2 = 'cf1ceacd0e3239a44afe8e4c291bd655a80ffffe559964e9a5bc5c3e21c4cafc';

test('Poly Track in-game leaderboard comes from the WebGFA board', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'polytrack-api-'));
  process.env.WEBGFA_DB = join(dir, 'test.db');
  const { db, users } = await import('../src/database.ts');
  await import('../src/saves.ts');
  const { removeEntry, restoreEntry, touch } = await import('../src/leaderboards/store.ts');
  const { registerPolyTrackApi } = await import('../src/leaderboards/polytrack-api.ts');
  const app = Fastify();
  await app.register(cookie);
  registerPolyTrackApi(app);
  t.after(async () => { await app.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });

  const now = Date.now();
  const add = (name, ms, track = 'Summer 1') => {
    if (!users.get(name)) users.create({ username: name, password: 'synthetic' });
    db.prepare('INSERT INTO lb_current (board, stat, cat, player, value, updated_at, first_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('poly-track', 'time', JSON.stringify([track]), 'account:' + name, ms, now, now);
  };
  add('slowpoke', 41_000);
  add('speedy', 25_162);
  add('middle', 30_500);
  add('cheater', 6_000);
  add('speedy', 52_000, 'Summer 2');
  removeEntry('poly-track', 'account:cheater', 'admin');
  users.setSessionId('middle', 'session-middle');
  const recording = 'eJzLSM3JyVcozy_KSQEAGgQEXQ';
  db.prepare('INSERT INTO game_saves (username, game, data, hash, size, updated_at, uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run('speedy', 'Poly Track',
    JSON.stringify({ localStorage: { [`polytrack_v4_prod_record_0_default_${SUMMER_1}`]: JSON.stringify({ uploadId: null, tokenHash: 'x', frames: '25162', recording }) }, cookies: {}, databases: [] }),
    'h', 1, now, now);

  const get = async (url, session) => {
    const response = await app.inject({ method: 'GET', url, cookies: session ? { uid: session } : {} });
    assert.equal(response.statusCode, 200);
    assert.match(response.headers['cache-control'], /^private/);
    return response.json();
  };

  // Shape the game checks, fastest first, removed player hidden.
  const board = await get(`/api/polytrack/leaderboard?trackId=${SUMMER_1}&skip=0&amount=20&onlyVerified=false`);
  assert.equal(board.total, 3);
  assert.deepEqual(board.entries.map(entry => [entry.name, entry.frames]), [['speedy', 25_162], ['middle', 30_500], ['slowpoke', 41_000]]);
  for (const entry of board.entries) {
    assert.equal(typeof entry.id, 'number');
    assert.ok(Number.isSafeInteger(entry.id) && entry.id > 0);
    assert.equal(typeof entry.userId, 'string');
    assert.match(entry.carColors, /^[0-9a-f]{24}$/);
    assert.equal(entry.verifiedState, 0);
  }
  assert.equal(board.userEntry, null);
  assert.doesNotMatch(JSON.stringify(board), /cheater|synthetic|session|account:/);

  // The signed-in viewer gets their position, and their row carries the token hash the game sent.
  const mine = await get(`/api/polytrack/leaderboard?trackId=${SUMMER_1}&skip=0&amount=20&userTokenHash=abc123`, 'session-middle');
  assert.deepEqual(mine.userEntry, { position: 2, frames: 30_500, id: mine.entries[1].id });
  assert.equal(mine.entries[1].userId, 'abc123');
  assert.notEqual(mine.entries[0].userId, 'abc123');

  // Paging and other tracks.
  const page = await get(`/api/polytrack/leaderboard?trackId=${SUMMER_1}&skip=2&amount=20`);
  assert.deepEqual(page.entries.map(entry => entry.name), ['slowpoke']);
  assert.deepEqual((await get(`/api/polytrack/leaderboard?trackId=${SUMMER_2}`)).entries.map(entry => entry.name), ['speedy']);

  // Custom editor tracks and junk ids: an empty leaderboard, not an error.
  const empty = { total: 0, entries: [], userEntry: null };
  assert.deepEqual(await get(`/api/polytrack/leaderboard?trackId=${'a'.repeat(64)}&skip=0&amount=20`), empty);
  assert.deepEqual(await get('/api/polytrack/leaderboard?trackId=nope'), empty);

  // Ghost replays come from the player's synced save; hidden, missing and unknown ids are null.
  const cheaterId = db.prepare("SELECT rowid FROM lb_current WHERE player = 'account:cheater'").pluck().get();
  const replays = await get(`/api/polytrack/recordings?recordingIds=${board.entries[0].id},${board.entries[1].id},${cheaterId},999999`);
  assert.deepEqual(replays[0], { recording, frames: 25_162, verifiedState: 0, carColors: board.entries[0].carColors });
  assert.deepEqual(replays.slice(1), [null, null, null]);

  // One save with runs on ten tracks, asked for in every way: it's read once, and every id gets its answer in place.
  const { TRACKS } = await import('../src/leaderboards/games/poly-track.ts');
  const tracks = Object.entries(TRACKS).slice(5, 14);
  const store = (hash, offset) => db.prepare('INSERT OR REPLACE INTO game_saves (username, game, data, hash, size, updated_at, uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run('collector', 'Poly Track',
    JSON.stringify({ localStorage: Object.fromEntries(tracks.flatMap(([id], i) => [[0, 20_000 + i + offset], [1, 50_000 + i]].map(([slot, frames]) =>
      [`polytrack_v4_prod_record_${slot}_default_${id}`, JSON.stringify({ frames: String(frames), recording: `run-${frames}` })]))) }), hash, 1, now, now);
  tracks.forEach(([, name], i) => add('collector', 20_000 + i, name));
  store('c1', 0);
  touch();
  const ids = db.prepare("SELECT rowid FROM lb_current WHERE player = 'account:collector' ORDER BY value").pluck().all();
  const parse = JSON.parse;
  let saves = 0;
  JSON.parse = (text, ...rest) => { if (typeof text === 'string' && text.startsWith('{"localStorage"')) saves++; return parse(text, ...rest); };
  t.after(() => { JSON.parse = parse; });
  const runs = async list => (await get(`/api/polytrack/recordings?recordingIds=${list}`)).map(run => run && run.recording);
  assert.deepEqual(await runs(ids), ids.map((_, i) => `run-${20_000 + i}`));
  assert.deepEqual(await runs([ids[1], 999999, ids[0], ids[1], 'x', ids[1]]), ['run-20001', null, 'run-20000', 'run-20001', null, 'run-20001']);
  assert.equal(saves, 1);
  // A newer save is read again: the run closest to the ranked time counts.
  store('c2', 7);
  assert.deepEqual(await runs([ids[2]]), ['run-20009']);
  assert.equal(saves, 2);
  // Taken off the board or deleted: gone at once, whatever is remembered.
  removeEntry('poly-track', 'account:collector', 'admin');
  assert.deepEqual(await runs(ids.slice(0, 2)), [null, null]);
  restoreEntry('poly-track', 'account:collector', 'admin', []);
  assert.deepEqual(await runs([ids[2]]), ['run-20009']);
  db.prepare("DELETE FROM game_saves WHERE username = 'collector'").run();
  assert.deepEqual(await runs([ids[2]]), [null]);
});
