// node --import tsx --test scripts/recommendations.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'webgfa-recommendations-'));
process.env.WEBGFA_DB = join(dir, 'test.db');
const { db } = await import('../src/database.ts');
await import('../src/game-activity.ts');
const { recordTasteSignal, mergeTasteActivity } = await import('../src/taste-activity.ts');
const { buildFeed, mergePreferences, recordImpressions } = await import('../src/recommendations.ts');
after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

const games = Object.fromEntries(Array.from({ length: 400 }, (_, i) => ['Game ' + i, '/games/' + i + '/']));
const guest = 'guest:' + 'a'.repeat(64);

test('the grid keeps its order while a visit loads it in slices', () => {
  const popular = db.prepare('INSERT INTO game_popularity (game_name, url, all_time, weekly, monthly) VALUES (?, ?, ?, ?, ?)');
  Object.keys(games).forEach((name, i) => { if (i % 3) popular.run(name, games[name], i % 97, i % 11, i % 31); });
  for (let visit = 0; visit < 5; visit++) {
    const seed = 'visit-' + visit;
    const first = buildFeed(guest, games, {}, seed);
    const shown = first.grid.slice(0, 108).map(item => item.name);
    recordImpressions(guest, [...first.discoveries.map(item => item.name), ...shown.slice(0, 60)], seed);
    for (let offset = 108; offset < first.grid.length; offset += 180) {
      shown.push(...buildFeed(guest, games, {}, seed).grid.slice(offset, offset + 180).map(item => item.name));
    }
    assert.deepEqual(shown, first.grid.map(item => item.name), seed);
  }
  // The next visit does count them.
  const rank = seed => buildFeed(guest, games, {}, seed).grid.findIndex(item => item.name === seen);
  const seen = buildFeed(guest, games, {}, 'fixed').grid[0].name;
  for (const visit of ['x', 'y', 'z']) recordImpressions(guest, [seen], visit);
  assert.ok(rank('fixed') > 0);
});

test('the shared model is reused for ten minutes, also when a guest makes an account', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 3_600_000 });
  const prepare = t.mock.method(db, 'prepare');
  const reads = () => prepare.mock.calls.filter(call => /FROM counted_taste_sessions WHERE input_at/.test(call.arguments[0])).length;
  buildFeed(guest, games, {}, 'a');
  assert.equal(reads(), 1);
  recordTasteSignal(guest, 'Game 1', 'view', 'visit', 'input', Date.now());
  recordTasteSignal(guest, 'Game 1', 'view', 'visit', 'tick', Date.now() + 25_000);
  recordTasteSignal(guest, 'Game 1', 'view', 'visit', 'tick', Date.now() + 50_000);
  recordTasteSignal(guest, 'Game 1', 'view', 'visit', 'tick', Date.now() + 75_000);
  mergeTasteActivity(guest, 'account:new');
  mergePreferences(guest, 'account:new');
  t.mock.timers.tick(9 * 60_000);
  // The player's own history is still read fresh.
  assert.deepEqual(buildFeed('account:new', games, {}, 'b').favorites.map(item => item.name), ['Game 1']);
  assert.equal(reads(), 1);
  t.mock.timers.tick(2 * 60_000);
  buildFeed('account:new', games, {}, 'c');
  assert.equal(reads(), 2);
});
