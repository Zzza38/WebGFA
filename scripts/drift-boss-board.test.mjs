// Run with node --import tsx --test scripts/drift-boss-board.test.mjs.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'drift-boss-board-'));
process.env.WEBGFA_DB = join(dir, 'test.db');
const { db, users } = await import('../src/database.ts');
const { default: adapter } = await import('../src/leaderboards/games/drift-boss.ts');
const boards = await import('../src/leaderboards/index.ts');
test.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

const KEY = 'mjs-drift-boss-game-v1.0.1-dailyreward';
// Shaped like real synced saves: the best run is a float, and other keys sit next to it.
const save = (fields, extra = {}) => ({
  localStorage: {
    [KEY]: JSON.stringify({ sound: 0.7, music: 0.3, score: 0, hasShownTutorial: true, collectedCoin: 0, cars: [0], currentCar: 0,
      currentTip: 0, booster1: 1, booster2: 1, booster3: 1, ko: 0, hasShownBoosterTutorial: true, ...fields }),
    'mjs-drift-boss-dailyreward': 'eyJsYXN0Q29sbGVjdFRpbWUiOjEsImRheUNvdW50IjoxfQ==', _secure__ls__metadata: 'x', keac7u: 'x', ...extra,
  },
  cookies: {}, databases: [],
});

test('Drift Boss reads the best distance and the cars bought', () => {
  assert.deepEqual(adapter.fromSave(save({ score: 5179.060000002433, cars: [0, 7, 6, 5, 4], collectedCoin: 215 }), { game: 'Drift Boss', version: '' }),
    [{ stat: 'best', value: 5179 }, { stat: 'cars', value: 5 }]);
  assert.deepEqual(adapter.fromSave(save({ score: 164.98000000000945 }), { game: 'Drift Boss', version: '' }), [{ stat: 'best', value: 165 }],
    'only the free car: nothing to rank for cars');
  assert.equal(adapter.fromSave(save({ score: 0, hasShownTutorial: false }), { game: 'Drift Boss', version: '' }), null, 'no run yet');
  assert.equal(adapter.fromSave({ localStorage: {}, cookies: {}, databases: [] }, { game: 'Drift Boss', version: '' }), null);
  assert.equal(adapter.fromSave({ localStorage: { [KEY]: 'not json' }, cookies: {}, databases: [] }, { game: 'Drift Boss', version: '' }), null);
  // Duplicate and unknown car ids don't count; the lootbox cars aren't in this list.
  assert.deepEqual(adapter.fromSave(save({ score: 10, cars: [0, 3, 3, 99, -1, 'x'] }), { game: 'Drift Boss', version: '' }),
    [{ stat: 'best', value: 10 }, { stat: 'cars', value: 2 }]);
});

test('a synced save puts the player on the board, and impossible numbers are flagged', () => {
  users.create({ username: 'drifter', password: 'synthetic' });
  users.create({ username: 'cheater', password: 'synthetic' });
  boards.saveStored('drifter', 'Drift Boss', save({ score: 757.7000000000437, cars: [0, 1] }), 'h1', Date.now());
  const rows = Object.fromEntries(db.prepare("SELECT stat, value FROM lb_current WHERE board = 'drift-boss' AND player = 'account:drifter'").all().map(r => [r.stat, r.value]));
  assert.deepEqual(rows, { best: 758, cars: 2 });
  // A later, worse run can't lower a best.
  boards.saveStored('drifter', 'Drift Boss', save({ score: 100, cars: [0, 1] }), 'h2', Date.now());
  assert.equal(db.prepare("SELECT value FROM lb_current WHERE board = 'drift-boss' AND stat = 'best' AND player = 'account:drifter'").get().value, 758);
  boards.saveStored('cheater', 'Drift Boss', save({ score: 9_999_999 }), 'h3', Date.now());
  assert.ok(db.prepare("SELECT 1 FROM lb_flags WHERE board = 'drift-boss' AND player = 'account:cheater'").get(), 'flagged');
  // Guests' saves are read by key too.
  const matches = boards.guestKeyMatcher('Drift Boss');
  assert.equal(matches(KEY), true);
  assert.equal(matches('keac7u'), false);
});
