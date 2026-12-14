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
  const { db, users } = await import('../src/database.ts');
  const app = Fastify();
  t.after(async () => {
    await app.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await app.register(cookie);
  registerSaves(app);
  await new Promise(resolve => setImmediate(resolve));
  users.create({ username: 'player', password: 'unused', session_id: 'sample' });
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
