import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';

test('routine saves retain bounded history without blocking uploads or displacing named states', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'webgfa-saves-'));
  process.env.WEBGFA_DB = join(dir, 'test.db');
  const { registerSaves, ACCOUNT_SAVE_LIMIT } = await import('../src/saves.ts');
  const { db, metadata, users } = await import('../src/database.ts');
  const { canonicalData, hashData, hashString } = await import('../static/assets/js/save-units.js');
  // Copies stored back when emulator downloads counted as part of a save.
  const encoded = root => ({ nodes: [], root });
  const database = name => ({ name, version: 1, stores: [{ name: 'files', keyPath: null, autoIncrement: false, indexes: [],
    records: [{ key: encoded('save'), value: encoded('x') }] }] });
  users.create({ username: 'old', password: 'unused' });
  const putOld = (game, data) => {
    const text = JSON.stringify(data);
    db.prepare("INSERT INTO game_saves (username, game, data, hash, size, updated_at, uploaded_at) VALUES ('old', ?, ?, ?, ?, 7, 8)")
      .run(game, text, hashString(canonicalData(data)), text.length);
  };
  const progress = { localStorage: { level: '50' }, cookies: {}, databases: [database('ejs-states')] };
  putOld('Emulated', { ...progress, databases: [database('ejs-roms'), database('EmulatorJS-core'), ...progress.databases] });
  putOld('Shooter', { ...progress, databases: [database('EM_PRELOAD_CACHE'), ...progress.databases] });
  // The first time this ran, it only knew the emulator ones.
  metadata.set('saves_without_emulator_downloads', 'done');
  putOld('Only a cartridge', { localStorage: {}, cookies: {}, databases: [database('ejs-roms')] });
  putOld('Other', progress);
  const app = Fastify();
  t.after(async () => {
    await app.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await app.register(cookie);
  registerSaves(app);
  await new Promise(resolve => setImmediate(resolve));
  const old = Object.fromEntries(db.prepare("SELECT * FROM game_saves WHERE username = 'old'").all().map(row => [row.game, row]));
  assert.deepEqual(JSON.parse(old.Emulated.data), progress);
  assert.equal(old.Emulated.hash, hashData(progress));
  assert.equal(old.Emulated.size, JSON.stringify(progress).length);
  assert.deepEqual([old.Emulated.updated_at, old.Emulated.uploaded_at], [7, 8]);
  assert.deepEqual([old.Shooter.data, old.Shooter.hash, old.Shooter.updated_at], [JSON.stringify(progress), hashData(progress), 7]);
  assert.equal(old.Other.hash, hashData(progress));
  assert.equal(JSON.parse(old['Only a cartridge'].data).databases.length, 1, 'nothing is emptied');
  users.delete('old');
  users.create({ username: 'player', password: 'unused', session_id: 'sample' });
  // The lists and the space total come from an index alone, without reading through every stored save.
  for (const query of [
    "SELECT username, game, hash, size, updated_at, uploaded_at, source FROM game_saves WHERE username = 'x' ORDER BY game",
    "SELECT id, game, name, hash, size, created_at, auto, source FROM save_states WHERE username = 'x' ORDER BY created_at DESC, id DESC",
    "SELECT SUM(size) FROM game_saves WHERE username = 'x'",
    "SELECT SUM(size) FROM save_states WHERE username = 'x'",
  ]) {
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + query).all().map(row => row.detail);
    assert.match(plan.join(), /COVERING INDEX/, query);
    assert.doesNotMatch(plan.join(), /TEMP B-TREE/, query);
  }
  const post = async (path, payload) => {
    const response = await app.inject({ method: 'POST', url: '/api/saves/' + path, cookies: { uid: 'sample' }, payload });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const upload = async (game, score, baseHash, force = false) => {
    const data = { localStorage: { score: String(score) } };
    const { results, usage } = await post('upload', { games: [{ game, data, baseHash, force }], source: { site: 'home' } });
    assert.ok(usage.used <= ACCOUNT_SAVE_LIMIT);
    return results[game];
  };
  const history = () => db.prepare("SELECT * FROM save_states WHERE game='A' AND auto=1 ORDER BY id DESC").all();
  const first = await upload('A', 1);
  assert.equal(first.status, 'saved');
  assert.equal((await upload('A', 1)).status, 'same');
  assert.equal((await upload('A', 2, 'invalid')).status, 'conflict');
  assert.equal(history().length, 0);
  const named = await post('states', { action: 'create', game: 'A', name: 'Keep me', from: 'account' });
  const second = await upload('A', 2, first.hash);
  assert.equal(history()[0].hash, first.hash);
  assert.equal(JSON.parse(history()[0].data).localStorage.score, '1');
  assert.equal(JSON.parse(history()[0].source).site, 'home');
  await upload('A', 3, second.hash);
  assert.equal(history().length, 1);
  let current = await upload('A', 4, 'invalid', true);
  assert.equal(history().length, 2);
  assert.equal(JSON.parse(history()[0].data).localStorage.score, '3');
  const other = await upload('B', 1);
  await upload('B', 2, other.hash);
  assert.equal(db.prepare("SELECT count(*) FROM save_states WHERE game='B' AND auto=1").pluck().get(), 1);

  for (let score = 5; score <= 11; score++) {
    db.prepare("UPDATE save_states SET created_at=created_at-? WHERE game='A'").run(4 * 60 * 60 * 1000);
    current = await upload('A', score, current.hash);
    assert.equal(JSON.parse(history()[0].data).localStorage.score, String(score - 1));
  }
  assert.equal(history().length, 5);
  assert.equal(db.prepare('SELECT name FROM save_states WHERE id=?').pluck().get(named.id), 'Keep me');

  // Simulate an account with room for its current saves and one small backup only.
  db.exec("DELETE FROM save_states WHERE auto=1 AND game='A'");
  const used = db.prepare('SELECT SUM(size) FROM game_saves').pluck().get();
  const otherSize = db.prepare("SELECT size FROM save_states WHERE game='B'").pluck().get();
  db.prepare('UPDATE save_states SET size=? WHERE id=?').run(ACCOUNT_SAVE_LIMIT - used - otherSize, named.id);
  current = await upload('A', 12, current.hash);
  assert.equal(current.status, 'saved');
  assert.equal(history().length, 0);
  assert.equal(db.prepare("SELECT count(*) FROM save_states WHERE game='B'").pluck().get(), 1);
  assert.equal((await upload('A', 'x'.repeat(2048), current.hash)).status, 'full');
  assert.equal(db.prepare("SELECT hash FROM game_saves WHERE game='A'").pluck().get(), current.hash);
  assert.equal(db.prepare("SELECT count(*) FROM save_states").pluck().get(), 2);
});
