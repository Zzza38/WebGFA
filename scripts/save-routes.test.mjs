// node --import tsx --test scripts/save-routes.test.mjs
// Account save routes and the old whole-account backup, with large and odd input.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';

const dir = mkdtempSync(join(tmpdir(), 'webgfa-save-routes-'));
process.env.WEBGFA_DB = join(dir, 'test.db');
const { registerSaves, legacyAccountBackup, ACCOUNT_SAVE_LIMIT } = await import('../src/saves.ts');
const { db, users } = await import('../src/database.ts');
const { buildMatcher, cleanData, groupData, hashData, listUnits, mergeData, pickUnits, stableStringify } = await import('../static/assets/js/save-units.js');
const app = Fastify();
before(async () => { await app.register(cookie); registerSaves(app); await app.ready(); });
after(async () => { await app.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });

const save = value => ({ localStorage: { score: String(value) } });
const encoded = root => ({ nodes: [], root });
const record = (key, value = 1) => ({ key: encoded(key), value: encoded(value) });
const store = (name, records) => ({ name, keyPath: null, autoIncrement: false, indexes: [], records });

let count = 0;
function player() {
  const username = 'player' + ++count;
  users.create({ username, password: 'unused', session_id: 'session-' + username });
  const send = (path, payload) => app.inject({ method: 'POST', url: '/api/saves/' + path, cookies: { uid: 'session-' + username }, payload });
  const post = async (path, payload) => {
    const response = await send(path, payload);
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  return {
    username, send, post,
    overview: async () => (await app.inject({ url: '/api/saves', cookies: { uid: 'session-' + username } })).json(),
    upload: async (game, data, extra) => (await post('upload', { games: [{ game, data, ...extra }] })).results[game],
    stored: game => JSON.parse(db.prepare('SELECT data FROM game_saves WHERE username = ? AND game = ?').pluck().get(username, game) ?? 'null'),
  };
}

test('deleting an account save always keeps a copy, even when the account is nearly full', async () => {
  const { username, post, upload, overview } = player();
  const small = await upload('Small', save(1));
  await upload('Small', save(2), { baseHash: small.hash });
  const hashes = {};
  for (const game of ['A', 'B', 'C', 'D']) hashes[game] = (await upload(game, save(game.repeat(9 * 1024 * 1024)))).hash;
  const before = await overview();
  assert.equal(before.states.length, 1);
  assert.deepEqual(await post('delete', { games: ['A', 'A', 'Missing'] }), { deleted: ['A'], kept: [] });
  const after = await overview();
  assert.equal(after.usage.used, before.usage.used, 'the copy takes the space the save had');
  assert.deepEqual(after.states.map(state => [state.game, state.hash, state.auto]),
    [['A', hashes.A, true], ['Small', small.hash, true]], 'nothing else is dropped to make room');

  // An account over its limit has no room for the copy, so the save stays.
  db.prepare("INSERT INTO save_states (username, game, name, data, hash, size, created_at) VALUES (?, 'B', 'Mine', '{}', 'x', ?, 1)").run(username, ACCOUNT_SAVE_LIMIT);
  assert.deepEqual(await post('delete', { games: ['B', 'Missing'] }), { deleted: [], kept: ['B'] });
  const full = await overview();
  assert.equal(full.games.find(entry => entry.game === 'B').hash, hashes.B);
});

test('replacing an account save by choice keeps the old copy, or changes nothing', async () => {
  const { username, upload, overview, post } = player();
  const first = await upload('A', save('a'.repeat(9 * 1024 * 1024)));
  for (const game of ['B', 'C', 'D']) await upload(game, save(game.repeat(9 * 1024 * 1024)));
  const other = save('z'.repeat(9 * 1024 * 1024));
  const before = await overview();
  assert.deepEqual((await post('upload', { games: [{ game: 'A', data: other, baseHash: 'x', force: true }] })).results, { A: { status: 'full' } });
  assert.deepEqual({ ...await overview(), now: 0 }, { ...before, now: 0 });
  // Uploads nobody was asked about still go through without a copy.
  assert.equal((await upload('B', other, { baseHash: before.games.find(({ game }) => game === 'B').hash, force: true })).status, 'saved');
  assert.equal((await upload('C', other, { baseHash: 'x', updatedAt: Date.now() + 1000 })).status, 'saved');
  // With room, the copy is kept.
  db.prepare("DELETE FROM game_saves WHERE username = ? AND game = 'D'").run(username);
  assert.equal((await upload('A', other, { baseHash: 'x', force: true })).status, 'saved');
  assert.deepEqual((await overview()).states.map(({ game, hash }) => [game, hash]), [['A', first.hash]]);
});

test('an old page that counts an emulator download as a change does not replace newer progress', async () => {
  for (const name of ['ejs-roms', 'EM_PRELOAD_CACHE']) {
    const { upload, stored } = player();
    const withDownload = value => ({ ...save(value), databases: [{ name, version: 1, stores: [store('files', [record('rom')])] }] });
    const first = await upload('A', save(1), { updatedAt: 1000 });
    const newer = await upload('A', save(50), { baseHash: first.hash, updatedAt: 2000 });
    // The old page found the download untracked, so its old progress carries the current time.
    assert.equal((await upload('A', withDownload(1), { baseHash: first.hash, updatedAt: 3000 })).status, 'conflict');
    assert.equal(stored('A').localStorage.score, '50');
    // In step with the account, or when the player chose this copy, it still goes up.
    const next = await upload('A', withDownload(51), { baseHash: newer.hash, updatedAt: 4000 });
    assert.equal(next.status, 'saved');
    assert.equal((await upload('A', withDownload(2), { baseHash: first.hash, updatedAt: 5000, force: true })).status, 'saved');
    assert.deepEqual(stored('A').databases, []);
  }
});

test('a copy that holds only an emulator download is never handed out', async () => {
  const { username, post, upload } = player();
  await upload('Real', save(1));
  const data = JSON.stringify({ localStorage: {}, cookies: {}, databases: [{ name: 'ejs-roms', version: 1, stores: [store('files', [record('rom')])] }] });
  db.prepare("INSERT INTO game_saves (username, game, data, hash, size, updated_at, uploaded_at) VALUES (?, 'Cartridge', ?, 'x', 1, 1, 1)").run(username, data);
  const { lastInsertRowid } = db.prepare("INSERT INTO save_states (username, game, name, data, hash, size, created_at) VALUES (?, 'Cartridge', 'Mine', ?, 'x', 1, 1)").run(username, data);
  assert.deepEqual(Object.keys((await post('download', { games: ['Cartridge', 'Real'] })).games), ['Real']);
  const state = await app.inject({ url: '/api/saves/state?id=' + lastInsertRowid, cookies: { uid: 'session-' + username } });
  assert.equal(state.statusCode, 404);
  assert.match(state.json().error, /no game progress/);
});

test('named save states are never dropped, and a 31st is refused', async () => {
  const { post, send, upload, overview } = player();
  let current = await upload('A', save(0));
  current = await upload('A', save(1), { baseHash: current.hash });
  for (let i = 1; i <= 30; i++) await post('states', { action: 'create', game: 'A', name: 'Named ' + i, from: 'account' });
  const refused = await send('states', { action: 'create', game: 'A', name: 'Named 31', from: 'account' });
  assert.equal(refused.statusCode, 409);
  assert.equal(refused.json().error, 'You already have 30 save states for this game. Delete one first.');
  const named = async () => (await overview()).states.filter(state => !state.auto).map(state => state.name).sort();
  assert.equal((await named()).length, 30);
  assert.ok((await named()).includes('Named 1'));
  assert.equal((await overview()).states.filter(state => state.auto).length, 1, 'a refused state drops nothing');
  // Another game has its own 30, and automatic copies don't count.
  await upload('B', save(1));
  assert.ok((await post('states', { action: 'create', game: 'B', name: 'Other game', from: 'account' })).id);
  assert.ok((await post('states', { action: 'create', game: 'A', name: 'Before loading', from: 'account', auto: true })).id);
  // Renaming an automatic state makes 31 or more. A later automatic backup must leave them all.
  const auto = (await overview()).states.find(state => state.auto);
  await post('states', { action: 'rename', id: auto.id, name: 'Kept by me' });
  for (let i = 2; i < 9; i++) current = await upload('A', save(i), { baseHash: 'other', force: true });
  assert.equal(current.status, 'saved');
  assert.equal((await named()).length, 32);
  assert.ok((await named()).includes('Named 1') && (await named()).includes('Kept by me'));
  assert.equal((await overview()).states.filter(state => state.auto).length, 5);
});

test('a game repeated in one request is handled once', async t => {
  const { post, stored } = player();
  for (const game of ['Big', '__proto__']) {
    const entries = [1, 2, 3].map(value => ({ game, data: save(value), force: true }));
    await post('upload', { games: entries });
    assert.deepEqual(stored(game).localStorage, { score: '1' }, game);
  }
  const text = JSON.stringify(cleanData(save(1)));
  const parse = t.mock.method(JSON, 'parse');
  const { games } = await post('download', { games: Array(2000).fill('Big') });
  assert.equal(parse.mock.calls.filter(call => call.arguments[0] === text).length, 1);
  parse.mock.restore();
  assert.deepEqual(Object.keys(games), ['Big']);
  assert.deepEqual(games.Big.data.localStorage, { score: '1' });
});

test('too many save state ids are refused before anything is deleted', async () => {
  const { post, send, upload, overview } = player();
  await upload('A', save(1));
  const first = await post('states', { action: 'create', game: 'A', name: 'One', from: 'account' });
  const second = await post('states', { action: 'create', game: 'A', name: 'Two', from: 'account' });
  const refused = await send('states', { action: 'delete', ids: [first.id, ...Array(5000).fill(0)] });
  assert.equal(refused.statusCode, 400);
  assert.equal((await overview()).states.length, 2);
  assert.deepEqual((await post('states', { action: 'delete', ids: [first.id] })).states.map(state => state.name), ['Two']);
  assert.deepEqual((await post('states', { action: 'delete', id: second.id })).states, []);
});

test('a choice from a fast clock gives way to a later correction', async () => {
  const { username, post } = player();
  const day = 24 * 60 * 60 * 1000;
  const choose = async (game, at) => (await post('owners', { owners: { 'ls:key': { game, how: 'manual', at } } })).owners['ls:key'];
  const wrong = await choose('Wrong', Date.now() + day);
  assert.equal(wrong.game, 'Wrong');
  assert.ok(wrong.at <= Date.now());
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await choose('Right', Date.now())).game, 'Right');
  assert.equal((await choose('Old', Date.now() - day)).game, 'Right');
  // Stored by the version that took any time.
  db.prepare("UPDATE save_owners SET game = 'Wrong', updated_at = ? WHERE username = ?").run(Date.now() + day, username);
  assert.equal((await choose('Right', Date.now())).game, 'Right');
});

test('choices are dated by the clock of the device that sends them', async () => {
  const { username, post, overview } = player();
  const hour = 60 * 60 * 1000;
  const send = async (game, at, now) => (await post('owners', { owners: { 'ls:key': { game, how: 'manual', at } }, now })).owners['ls:key'];
  const stored = (game, at) => db.prepare(`INSERT OR REPLACE INTO save_owners (username, unit_id, game, how, updated_at)
    VALUES (?, 'ls:key', ?, 'manual', ?)`).run(username, game, at);
  const now = Date.now();
  assert.ok(Math.abs((await overview()).now - now) < hour);
  stored('Right', now - 2 * hour);
  // The device is a day ahead: made 25 hours ago, though it says 1 hour ago.
  assert.equal((await send('Wrong', now - hour, now + 24 * hour)).game, 'Right');
  // Made 1 hour ago by the same device.
  const newer = await send('Newer', now + 23 * hour, now + 24 * hour);
  assert.equal(newer.game, 'Newer');
  assert.ok(Math.abs(newer.at - (now - hour)) < 60_000);
  // A future time on a device with a correct clock was copied from another device.
  assert.equal((await send('Copied', now + 5 * hour, now)).game, 'Newer');
});

// What groupData() did before it handed everything out in one pass.
function groupOneByOne(data, ownerOf) {
  const units = listUnits(data);
  const under = unit => units.filter(other => other !== unit && other.kind === 'db' && other.db === unit.db && other.store === unit.store
    && other.group.startsWith(unit.group + '/'));
  const ids = new Map(), real = new Set();
  const give = (game, id) => ids.set(game, [...ids.get(game) ?? [], id]);
  for (const unit of units) {
    const shared = unit.kind === 'db' && unit.group !== '*' && unit.group.split('/').length === 2 && under(unit).length > 0;
    assert.equal(Boolean(unit.shared), shared, unit.id);
    if (!shared) { give(ownerOf(unit) || '', unit.id); real.add(ownerOf(unit) || ''); }
    else for (const game of new Set(under(unit).map(other => ownerOf(other) || ''))) give(game, unit.id);
  }
  return new Map([...real].map(game => [game, pickUnits(data, ids.get(game))]));
}

test('splitting a save by game gives the same pieces as picking each game on its own', () => {
  let seed = 7;
  const random = limit => (seed = seed * 48271 % 2147483647) % limit;
  const keys = ['/', '/idbfs', '/other', '/idbfs/a', '/idbfs/a/main', '/idbfs/b/main', '/other/c', 'plain', 5];
  for (let round = 0; round < 300; round++) {
    const data = {
      localStorage: Object.fromEntries(Array.from({ length: random(8) }, () => ['key' + random(9), 'value'])),
      cookies: { ['cookie' + random(3)]: '1' },
      databases: ['/idbfs', 'db'].map(name => ({ name, version: 1, stores: ['FILE_DATA', 'more'].map(name =>
        store(name, Array.from({ length: random(9) }, (_, i) => record(keys[random(keys.length)], i)))) })),
    };
    const ownerOf = unit => [null, 'One', 'Two'][unit.id.charCodeAt(unit.id.length - 3) % 3];
    assert.equal(JSON.stringify([...groupData(data, ownerOf)]), JSON.stringify([...groupOneByOne(data, ownerOf)]));
  }
});

test('a huge old backup is split in seconds', () => {
  const databases = [{ name: '/idbfs', version: 1, stores: [store('FILE_DATA',
    Array.from({ length: 25_000 }, (_, i) => [record('/' + i), record(`/${i}/save`)]).flat())] }];
  const start = performance.now();
  const groups = groupData({ localStorage: {}, cookies: {}, databases }, unit => 'Game ' + unit.group.length);
  assert.equal([...groups.values()].flatMap(data => data.databases[0].stores[0].records).length, 50_000);
  const matcher = buildMatcher({ Slope: '/games/slope/', 'Snake (old)': '/games/snake/' });
  assert.equal(matcher('('.repeat(300_000)), null);
  assert.equal(matcher('my (first) slope('), 'Slope');
  assert.equal(matcher('sna(first)ke) data('), 'Snake (old)');
  assert.equal(matcher('(slope)'), null);
  assert.ok(performance.now() - start < 6000, `took ${performance.now() - start} ms`);
});

test('the old whole-account backup merges every save the same way as before', async () => {
  const { username, post } = player();
  const database = (name, version, ...stores) => ({ name, version, stores });
  const saves = {
    A: { localStorage: { both: 'a', a: '1', 7: 'x' }, cookies: { c: 'a' }, databases: [
      database('/idbfs', 21, store('FILE_DATA', [record('/idbfs', 'a'), record('/idbfs/a/x', 'a'), record('/idbfs/a/x', 'twice')]), store('only a', [record(1)])),
    ] },
    B: { localStorage: { b: '1', both: 'b' }, cookies: {}, databases: [
      database('second', 1, store('s', [record({ nested: [1] })])),
      database('/idbfs', 22, { ...store('FILE_DATA', [record('/idbfs', 'b'), record('/idbfs/b/x', 'b')]), autoIncrement: true }, store('only b', [record(2)])),
    ] },
    C: { localStorage: { both: 'c' }, cookies: { c: 'c' }, databases: [
      database('/idbfs', 20, store('FILE_DATA', [record('/idbfs/c/x', 'c'), record('/idbfs', 'c'), record('/idbfs/a/x', 'c')])),
    ] },
  };
  await post('upload', { games: Object.entries(saves).map(([game, data], i) => ({ game, data, updatedAt: 1000 + i })) });
  const expected = Object.values(saves).reduce((merged, data) => mergeData(merged, cleanData(data)), { localStorage: {}, cookies: {}, databases: [] });
  const { savedAt, ...merged } = legacyAccountBackup(username);
  assert.equal(savedAt, new Date(1002).toISOString());
  assert.equal(JSON.stringify(merged), JSON.stringify(expected));
  assert.equal(hashData(merged), hashData(expected));
  assert.equal(stableStringify(legacyAccountBackup(player().username)), '{}');

  const many = player();
  const insert = db.prepare("INSERT INTO game_saves (username, game, data, hash, size, updated_at, uploaded_at) VALUES (?, ?, ?, 'h', 1, 1, 1)");
  db.transaction(() => {
    for (let i = 0; i < 10_000; i++) insert.run(many.username, 'Game ' + i, JSON.stringify(cleanData({ localStorage: { ['key' + i]: '1' },
      databases: [database('/idbfs', 1, store('FILE_DATA', [record('/idbfs'), record(`/idbfs/${i}/x`)]))] })));
  })();
  const start = performance.now();
  const all = legacyAccountBackup(many.username);
  assert.ok(performance.now() - start < 5000, `took ${performance.now() - start} ms`);
  assert.equal(Object.keys(all.localStorage).length, 10_000);
  assert.equal(all.databases[0].stores[0].records.length, 10_001);
});
