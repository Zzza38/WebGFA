// node --import tsx --test scripts/admin-insights.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'webgfa-insights-'));
process.env.WEBGFA_DB = join(dir, 'test.db');
process.env.WEBGFA_ROOKERY_PORT = '1'; // nothing listens there
const { db, users } = await import('../src/database.ts');
await import('../src/game-activity.ts');
const { games, overview, players } = await import('../src/admin-insights.ts');
const { recordBatch, selfplayReport } = await import('../src/selfplay-stats.ts');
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
  // Part of the word "guest" is not part of a name.
  assert.deepEqual(search('st'), []);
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

const hour = 3_600_000;
const addHour = db.prepare('INSERT INTO analytics_hours (bucket, player, game, plays, ms) VALUES (?, ?, ?, 1, 1000)');

test('names sort without looking at capitals, and the last activity is exact', () => {
  const now = Date.now();
  const bucket = Math.floor(now / hour) * hour;
  for (const name of ['Zed', 'alice', 'Mia', 'bob']) addHour.run(bucket, 'account:' + name, 'Slope');
  const seen = db.prepare(`INSERT INTO taste_sessions (player, game, view, visit, started_at, input_at, active_ms, last_at)
    VALUES (?, 'Slope', ?, 'visit', ?, ?, 1000, ?)`);
  const last = { Zed: bucket + 3, alice: bucket + 1, Mia: bucket + 2, bob: bucket + 4 };
  for (const [name, at] of Object.entries(last)) seen.run('account:' + name, name, at - 1, at - 1, at);
  const list = (sort, dir) => players({ days: '7', sort, dir }).rows;
  assert.deepEqual(list('name', 'asc').map(row => row.name), ['alice', 'bob', 'Mia', 'Zed']);
  assert.deepEqual(list('name', 'desc').map(row => row.name), ['Zed', 'Mia', 'bob', 'alice']);
  assert.deepEqual(Object.fromEntries(list('ms').map(row => [row.name, row.last])), last);
  assert.deepEqual(list('last', 'desc').map(row => row.name), ['bob', 'Zed', 'Mia', 'alice']);
  assert.deepEqual(list('last', 'asc').map(row => row.name), ['alice', 'Mia', 'Zed', 'bob']);
  // A session that ended before the last counted hour never lowers it.
  addHour.run(bucket, 'account:Early', 'Slope');
  seen.run('account:Early', 'Early', bucket - hour, bucket - hour, bucket - hour);
  assert.equal(list('ms').find(row => row.name === 'Early').last, bucket);
  // The order holds across pages, also when everyone was here in the same hour.
  for (let i = 0; i < 40; i++) {
    addHour.run(bucket, 'account:Busy' + i, 'Slope');
    seen.run('account:Busy' + i, 'Busy' + i, bucket, bucket, bucket + 100 + i * 7 % 40);
  }
  const pages = [0, 1].flatMap(page => players({ days: '7', sort: 'last', dir: 'desc', page }).rows.map(row => row.last));
  assert.equal(pages.length, 45);
  assert.deepEqual(pages, [...pages].sort((a, b) => b - a));
});

test('a game that left the catalog says so, even with an address from its plays', () => {
  const popular = db.prepare('INSERT INTO game_popularity (game_name, url, all_time, monthly, weekly) VALUES (?, ?, 1, 1, 1)');
  popular.run('Retired Game', '/games/retired/');
  const catalogName = Object.keys(JSON.parse(readFileSync(new URL('../games.json', import.meta.url))).games)[0];
  popular.run(catalogName, '/games/current/');
  const rows = Object.fromEntries(games({}).games.map(row => [row.name, row]));
  assert.equal(rows['Retired Game'].inCatalog, false);
  assert.equal(rows['Retired Game'].url, '/games/retired/');
  assert.equal(rows[catalogName].inCatalog, true);
});

test('guests are not an account in the self-play numbers', async () => {
  for (const runner of ['a', 'b', 'c']) recordBatch(runner, 'guest', { accepted: 3, rejected: 0, positions: 30 });
  let { lastDay, topAccounts } = await selfplayReport();
  assert.deepEqual([lastDay.runners, lastDay.accounts], [3, 0]);
  assert.deepEqual(topAccounts.day.map(row => row.account), ['guest']);
  for (const name of ['Riley', 'Hiscount']) recordBatch(name, name, { accepted: 1, rejected: 0, positions: 5 });
  ({ lastDay } = await selfplayReport());
  assert.deepEqual([lastDay.runners, lastDay.accounts], [5, 2]);
});
