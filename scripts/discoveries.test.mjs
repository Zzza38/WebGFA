import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'webgfa-discoveries-'));
process.env.WEBGFA_DB = join(dir, 'synthetic.db');
const { db, users } = await import('../src/database.ts');
await import('../src/game-activity.ts');
await import('../src/taste-activity.ts');
const { gamesFor } = await import('../src/catalog.ts');
const { buildFeed } = await import('../src/recommendations.ts');
const { features } = await import('../src/discovery-model.ts');
const { default: model } = await import('../src/discovery-weights.json', { with: { type: 'json' } });

test.after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('the bundled weights match the ranking inputs', () => {
  assert.deepEqual(model.features, features);
  assert.equal(model.weights.length, features.length);
  assert.ok(model.weights.every(Number.isFinite));
});

test.before(() => {
  const now = Date.now();
  const add = db.prepare(`INSERT INTO taste_sessions(player,game,view,visit,started_at,input_at,active_ms,last_at)
    VALUES (?, 'Slope', 'view', 'visit', ?, ?, 90000, ?)`);
  for (let i = 0; i < 10; i++) add.run('guest:' + i, now - 91000, now - 90000, now);
});

test('trained picks reach guests and accounts, skip played games and rotate on refresh', () => {
  const games = gamesFor(false);
  for (const player of ['guest:new', 'account:Player']) {
    const feed = buildFeed(player, games, {}, 'first');
    const picks = feed.discoveries.map(item => item.name);
    assert.equal(picks.length, 8);
    assert.equal(picks[0], 'Slope');
    assert.equal(new Set(picks).size, 8);
    assert.ok(!feed.grid.some(item => picks.includes(item.name)));
    const refresh = buildFeed(player, games, {}, 'second', picks);
    assert.equal(refresh.discoveries.length, 8);
    assert.ok(refresh.discoveries.every(item => !picks.includes(item.name)));
  }
  const returning = buildFeed('guest:0', games, {}, 'first');
  assert.equal(returning.favorites[0].name, 'Slope');
  assert.ok(!returning.discoveries.some(item => item.name === 'Slope'));
});

test('a small catalog fills the last slots with the highest ranked previous picks', () => {
  const games = { Slope: '/slope', New: '/new', Another: '/another' };
  const feed = buildFeed('guest:new', games, {}, 'small', ['Slope', 'Another']);
  assert.deepEqual(feed.discoveries.map(item => item.name), ['New', 'Slope', 'Another']);
  assert.deepEqual(feed.grid, []);
});

test('trainer reads only public input sessions, leaves out test accounts and exports no identities', () => {
  users.create({ username: 'TrainingTest', password: 'test', permissions: 'admin, test' });
  const insert = db.prepare(`INSERT INTO taste_sessions(player,game,view,visit,started_at,input_at,last_at)
    VALUES (?,?,?,'fixture',?,?,?)`);
  const now = new Date().getTime();
  db.transaction(() => {
    db.exec('DELETE FROM taste_sessions');
    for (let i = 0; i < 120; i++) {
      const at = now - 1000 + i;
      insert.run('guest:private' + i, 'Slope', 'v', at, at, at);
      insert.run('account:TrainingTest', 'Slope', String(i), at, at, at);
      insert.run('guest:private' + i, 'Slope', 'loader', at, null, at);
      insert.run('guest:private' + i, 'Roblox', 'hidden', at, at, at);
    }
  })();
  const file = join(dir, 'model.json');
  execFileSync(process.execPath, ['--import', 'tsx', 'scripts/train-discoveries.mjs', process.env.WEBGFA_DB, file]);
  const text = readFileSync(file, 'utf8');
  const fitted = JSON.parse(text);
  assert.equal(fitted.sessions, 120);
  assert.equal(fitted.examples, 120);
  assert.equal(fitted.validation.trials, 24);
  assert.equal(fitted.validation.hits, 24);
  assert.ok(fitted.weights.some(x => x > 0));
  assert.doesNotMatch(text, /private|TrainingTest|Slope/);
});
