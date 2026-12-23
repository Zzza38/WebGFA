// Run with node --import tsx --test scripts/leaderboards.test.mjs.
// Saves that try to break the parsers or the rankings, and who a public board lists.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'webgfa-leaderboards-'));
process.env.WEBGFA_DB = join(dir, 'test.db');
const { db, users } = await import('../src/database.ts');
await import('../src/saves.ts');
const { adapters, guestReport, mergeGuestProgress, saveStored } = await import('../src/leaderboards/index.ts');
const { boardData, findBoard } = await import('../src/leaderboards/boards.ts');
const { observe, restoreEntry } = await import('../src/leaderboards/store.ts');
const { haxeUnserialize } = await import('../src/leaderboards/games/run-3.ts');
const { readSol } = await import('../src/leaderboards/save-formats.ts');
const { playerKey } = await import('../src/game-activity.ts');
test.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

const save = localStorage => ({ localStorage, cookies: {}, databases: [] });
const board = (name, stat, cat) => JSON.parse(boardData(findBoard(name), stat, 'all', cat).json);
const ranking = (...args) => board(...args).rows.map(row => `${row.rank} ${row.name} ${row.value}`);
const flags = player => db.prepare('SELECT stat, status, value FROM lb_flags WHERE player = ?').all(player);

test('a Run 3 save can only hold a sensible run of nulls', () => {
  assert.deepEqual(haxeUnserialize('au3i5h'), [null, null, null, 5]);
  assert.throws(() => haxeUnserialize('au1000000000h'), /null run/);
  assert.throws(() => haxeUnserialize('au-1h'), /null run/);
  assert.throws(() => haxeUnserialize('au60000u60000h'), /null run/);
});

test('a Flash save that ends early is read up to there, whatever it claims to hold', () => {
  const header = [0, 0xbf, 0, 0, 0, 0, ...Buffer.from('TCSO'), 0, 4, 0, 0, 0, 0, 0, 1, 0x72, 0, 0, 0, 3];
  // Key "a" holds 5, then key "b" claims an object with 33 million properties.
  const fields = [3, 0x61, 4, 5, 0, 3, 0x62];
  const started = performance.now();
  assert.deepEqual(readSol(Uint8Array.from([...header, ...fields, 10, 0xff, 0xff, 0xff, 0xfb])), { name: 'r', data: { a: 5 } });
  assert.ok(performance.now() - started < 200);
  assert.deepEqual(readSol(Uint8Array.from([...header, 3, 0x61, 4, 5])), { name: 'r', data: { a: 5 } }, 'only the last filler byte is missing');
  assert.deepEqual(readSol(Uint8Array.from([...header, 3, 0x61, 4, 5, 0, 3, 0x62, 4, 7, 0])), { name: 'r', data: { a: 5, b: 7 } });
});

test("a guest's impossible score is still flagged after signing up", () => {
  for (const username of ['honest', 'cheater', 'veteran']) users.create({ username, password: 'x' });
  saveStored('honest', 'Core Ball', save({ 'core-ball-level': '20' }), 'h1', 1);
  const merge = (session, username, level) => {
    guestReport(playerKey(undefined, session), 'Core Ball', { 'core-ball-level': String(level) });
    mergeGuestProgress(session, username);
  };
  merge('GUEST-ACCOUNT-1', 'cheater', 9999);
  // Everything a guest did so far arrives at once, which isn't a suspicious jump.
  merge('GUEST-ACCOUNT-2', 'veteran', 60);
  assert.deepEqual(ranking('core-ball', 'level'), ['1 veteran 60', '2 honest 20']);
  assert.equal(flags('account:cheater')[0].status, 'flagged');
  assert.deepEqual(flags('account:veteran'), []);
});

test('approving a value only covers that value and worse ones', () => {
  const poly = adapters.get('poly-track');
  const core = adapters.get('core-ball');
  const cat = Object.fromEntries((poly.stats.find(stat => stat.id === 'time').dims ?? []).map(dim => [dim.id, 'Summer 1']));
  const version = poly.games[0].version ?? poly.games[0].name;
  users.create({ username: 'racer', password: 'x' });
  const time = value => observe(poly, 'account:racer', [{ stat: 'time', value, cat }], version);
  const state = stat => { const row = flags('account:racer').find(flag => flag.stat === stat); return [row.status, row.value]; };
  time(4900);
  assert.deepEqual(state('time'), ['flagged', 4900]);
  restoreEntry('poly-track', 'account:racer', 'Boss', poly.stats);
  assert.deepEqual(state('time'), ['approved', 4900]);
  time(1);
  assert.deepEqual(state('time'), ['flagged', 1], 'a faster time needs its own approval');

  const level = value => observe(core, 'account:racer', { level: value }, 'Core Ball');
  level(70);
  restoreEntry('core-ball', 'account:racer', 'Boss', core.stats, 'level');
  assert.deepEqual(state('level'), ['approved', 70]);
  level(65);
  assert.deepEqual(state('level'), ['approved', 70]);
  level(80);
  assert.deepEqual(state('level'), ['flagged', 80]);
});

test('public boards list accounts only, and find them without scanning every user', () => {
  users.create({ username: 'tester', password: 'x', permissions: 'test' });
  users.create({ username: 'waiting', password: 'x', creation_id: 'signup:1:2:0:x' });
  // A guest key whose tail happens to be an account's name.
  for (const player of ['account:tester', 'account:waiting', 'account:deleted', 'guest:xxhonest', 'guestxx:honest']) {
    db.prepare("INSERT INTO lb_current VALUES ('core-ball', 'level', '', ?, 50, 1, 1)").run(player);
  }
  observe(adapters.get('core-ball'), 'account:honest', { level: 21 }, 'Core Ball');
  assert.deepEqual(ranking('core-ball', 'level'), ['1 veteran 60', '2 honest 21']);
  const queries = [];
  const prepare = db.prepare;
  db.prepare = sql => { queries.push(sql); return prepare.call(db, sql); };
  try {
    for (const period of ['all', 'week']) for (const stat of adapters.get('core-ball').stats) boardData(findBoard('core-ball'), stat.id, period, '["x"]');
    observe(adapters.get('core-ball'), 'account:honest', { level: 22 }, 'Core Ball');
    boardData(findBoard('core-ball'), 'level', 'all');
  } finally { db.prepare = prepare; }
  const joins = queries.filter(sql => sql.includes('JOIN lb_public_players'));
  assert.ok(joins.length);
  for (const sql of joins) {
    const names = [...new Set(sql.match(/@\w+/g) ?? [])].map(name => [name.slice(1), 'x']);
    const values = names.length ? [Object.fromEntries(names)] : (sql.match(/\?/g) ?? []).map(() => 'x');
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...values).map(row => row.detail);
    // Reading the short list of test accounts once is fine. Looking up each player must use the index.
    assert.ok(plan.some(line => /SEARCH (?:main\.)?users USING .*INDEX/.test(line)), plan.join('\n'));
  }
});
