// node --import tsx --test scripts/admin-insights.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'webgfa-insights-'));
process.env.WEBGFA_DB = join(dir, 'test.db');
const { db, users } = await import('../src/database.ts');
await import('../src/game-activity.ts');
const { overview, players } = await import('../src/admin-insights.ts');
after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

test('player search matches the shown name, not the stored key', () => {
  const id = '9d3bf7' + 'e'.repeat(58);
  const insert = db.prepare('INSERT INTO user_game_activity (player_key, game_name, plays, playtime_ms, last_counted_at) VALUES (?, ?, 1, 1, 1)');
  for (const player of ['account:Riley', 'account:kid7', 'account:Under_score', 'account:Hiscount', 'guest:' + id, 'guest:' + 'a'.repeat(64)]) insert.run(player, 'Slope');
  const search = (q, kind) => players({ days: 'all', q, kind, sort: 'name', dir: 'asc' }).rows.map(row => row.name);
  assert.deepEqual(search('count'), ['Hiscount']);
  assert.deepEqual(search('acc'), []);
  assert.deepEqual(search('RIL'), ['Riley']);
  assert.deepEqual(search('_'), ['Under_score']);
  assert.deepEqual(search('guest'), ['Guest 9d3bf7', 'Guest aaaaaa']);
  assert.deepEqual(search('guest', 'account'), []);
  for (const q of ['9d3bf7', 'Guest 9d3bf7', id]) assert.deepEqual(search(q), ['Guest 9d3bf7'], q);
  assert.equal(players({ days: 'all', q: 'guest' }).total, 2);
  assert.equal(players({ days: 'all' }).total, 6);
});

test('the account total leaves out unfinished signups, the guest row and test accounts', () => {
  const created = new Date().toISOString();
  const add = (username, extra) => users.create({ username, password: 'unused', creation_date: created, ...extra });
  add('Riley');
  add('Emailed', { creation_id: 'c0ffee00-0000-4000-8000-000000000000' });
  add('guest');
  add('Tester', { permissions: 'test' });
  for (let i = 0; i < 5; i++) add('unfinished' + i, { creation_id: `signup:123456:${Date.now() + 60_000}:0:hash` });
  assert.equal(overview({}).totals.totalAccounts, 2);
});

test('counting new accounts does not read the old backups', () => {
  const plan = db.prepare("EXPLAIN QUERY PLAN SELECT creation_date AS c FROM users WHERE creation_date >= ? AND creation_date < ?").all('a', 'b');
  assert.match(plan.map(row => row.detail).join(), /idx_users_creation_date/);
});
