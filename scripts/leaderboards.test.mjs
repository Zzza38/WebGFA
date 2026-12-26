// Run with node --import tsx --test scripts/leaderboards.test.mjs.
// Saves that try to break the parsers or the rankings, and who a public board lists.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';

const dir = mkdtempSync(join(tmpdir(), 'webgfa-leaderboards-'));
process.env.WEBGFA_DB = join(dir, 'test.db');
const { db, users } = await import('../src/database.ts');
await import('../src/saves.ts');
const { adapters, guestReport, mergeGuestProgress, saveStored } = await import('../src/leaderboards/index.ts');
const { boardData, boardIndex, findBoard, ownStats, periodStart, profileData } = await import('../src/leaderboards/boards.ts');
const { listFlags, clearPlayer, dataVersion, observe, removeEntry, resetStat, restoreEntry, touch } = await import('../src/leaderboards/store.ts');
const { haxeUnserialize } = await import('../src/leaderboards/games/run-3.ts');
const { registerLeaderboards } = await import('../src/leaderboards/routes.ts');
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

const rows = player => db.prepare('SELECT stat, cat, value FROM lb_current WHERE player = ? ORDER BY stat, cat').all(player).map(row => ({ ...row }));
const history = (player, stat) => db.prepare('SELECT value, at FROM lb_snapshots WHERE player = ? AND stat = ? ORDER BY at, id').all(player, stat).map(row => [row.at, row.value]);
const guestKey = session => playerKey(undefined, session);
const DAY = 86_400_000;

test('one player can only have so many categories, and boards with far more still load', () => {
  const brotato = adapters.get('brotato');
  const waves = (from, count, value = 20) => Array.from({ length: count }, (_, i) => ({ stat: 'wave', value, cat: { character: 'Potato ' + (from + i), danger: '0' } }));
  users.create({ username: 'inventor', password: 'x' });
  observe(brotato, 'account:inventor', waves(0, 700), 'Brotato');
  observe(brotato, 'account:inventor', waves(700, 700), 'Brotato');
  observe(brotato, 'account:inventor', waves(5000, 5000), 'Brotato');
  assert.equal(rows('account:inventor').length, 1000);
  observe(brotato, 'account:inventor', waves(0, 1, 44), 'Brotato');
  assert.equal(ownStats(findBoard('brotato'), 'account:inventor').stats[0].value, 44, 'known categories keep updating');

  // Stored before there was a limit.
  users.create({ username: 'hoarder', password: 'x' });
  db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 150000)
    INSERT INTO lb_current SELECT 'brotato', 'wave', json_array('Potato ' || i, '1'), 'account:hoarder', 20, 1, 1 FROM n`).run();
  touch();
  assert.ok(JSON.parse(boardIndex().json).featured.some(entry => entry.board === 'brotato'));
  assert.deepEqual(ranking('brotato', 'wave', '["*","1"]'), ['1 hoarder 20']);
  removeEntry('brotato', 'account:hoarder', 'Boss');
  restoreEntry('brotato', 'account:hoarder', 'Boss', brotato.stats);
  clearPlayer('brotato', 'account:hoarder');
});

test('logging in with an older guest score changes neither the gains nor the chart', () => {
  const run2 = adapters.get('run-2');
  const start = periodStart('week');
  const level = (player, value, at) => observe(run2, player, { levels: value }, 'Run 2', at);
  for (const username of ['eve', 'fay']) {
    users.create({ username, password: 'x' });
    level(`account:${username}`, 25, start - 22 * DAY);
    level(`account:${username}`, 50, start - 21 * DAY);
  }
  level(guestKey('GUEST-ACCOUNT-eve'), 2, start - 2 * DAY);
  mergeGuestProgress('GUEST-ACCOUNT-eve', 'eve');
  for (const username of ['eve', 'fay']) level(`account:${username}`, 51, Date.now());
  const week = JSON.parse(boardData(findBoard('run-2'), 'levels', 'week').json);
  assert.deepEqual(week.rows.map(row => [row.name, row.value]), [['eve', 1], ['fay', 1]]);
  assert.deepEqual(board('run-2', 'levels').progression.find(line => line.name === 'eve').points.map(point => point[1]), [25, 50, 50, 51]);

  // Lower is better: a slow guest lap doesn't lift the line either.
  users.create({ username: 'driver', password: 'x' });
  const lap = (player, value, at) => observe(adapters.get('poly-track'), player, [{ stat: 'time', value, cat: { track: 'Winter 5' } }], 'Poly Track', at);
  lap('account:driver', 20_000, Date.now() - 3 * DAY);
  lap(guestKey('GUEST-ACCOUNT-driver'), 90_000, Date.now() - DAY);
  mergeGuestProgress('GUEST-ACCOUNT-driver', 'driver');
  assert.deepEqual(board('poly-track', 'time', '["Winter 5"]').progression[0].points.map(point => point[1]), [20_000, 20_000]);

  // An average has no best to keep, so the account's own history stands alone.
  users.create({ username: 'guesser', password: 'x' });
  const globle = (player, wins, guesses, at) => observe(adapters.get('globle'), player, { wins, guesses }, 'Globle', at);
  globle('account:guesser', 3, 4, Date.now() - 3 * DAY);
  globle('account:guesser', 4, 6, Date.now() - 2 * DAY);
  globle(guestKey('GUEST-ACCOUNT-guesser'), 1, 30, Date.now() - DAY);
  mergeGuestProgress('GUEST-ACCOUNT-guesser', 'guesser');
  assert.deepEqual(history('account:guesser', 'guesses').map(point => point[1]), [4, 6]);
  assert.equal(rows('account:guesser').find(row => row.stat === 'guesses').value, 6);
});

test('a score an admin reset does not come back through a guest session', () => {
  const save2048 = best => save({ bestScore: String(best) });
  users.create({ username: 'bob', password: 'x' });
  saveStored('bob', '2048', save2048(390_000), 'b1', 1);
  resetStat('2048', 'account:bob', 'best');
  const session = 'GUEST-ACCOUNT-bob';
  const report = best => guestReport(guestKey(session), '2048', { bestScore: String(best) });
  report(390_000);
  mergeGuestProgress(session, 'bob');
  assert.deepEqual(rows('account:bob'), []);
  assert.deepEqual(history('account:bob', 'best'), []);
  assert.deepEqual([rows(guestKey(session)), history(guestKey(session), 'best')], [[], []]);
  // A real guest score counts, and the old save is still ignored after it.
  report(1200);
  mergeGuestProgress(session, 'bob');
  assert.equal(rows('account:bob')[0].value, 1200);
  saveStored('bob', '2048', save2048(390_000), 'b2', 2);
  assert.equal(rows('account:bob')[0].value, 1200);
  saveStored('bob', '2048', save2048(391_000), 'b3', 3);
  assert.equal(rows('account:bob')[0].value, 391_000);
});

test('a best that rises all day adds one snapshot an hour', () => {
  const cookies = adapters.get('cookie-clicker');
  const bake = (value, at) => observe(cookies, 'account:baker', { baked: value }, 'Cookie Clicker', at);
  users.create({ username: 'baker', password: 'x' });
  const week = periodStart('week');
  const hour = week - 3_600_000;
  bake(5, hour + 60_000);
  bake(6, hour + 120_000);
  bake(7, hour + 3_599_999);
  bake(8, week);
  bake(9, week + 60_000);
  assert.deepEqual(history('account:baker', 'baked'), [[hour + 60_000, 7], [week, 9]]);
  bake(10, week + 30_000); // a save from another device, a little older
  assert.deepEqual(history('account:baker', 'baked').at(-1), [week, 10]);
  bake(11, hour + 200_000);
  assert.deepEqual(history('account:baker', 'baked'), [[hour + 60_000, 7], [hour + 200_000, 11], [week, 10]]);
  // An impossible value never replaces a real one.
  observe(cookies, 'account:baker', { baked: 400 }, 'Cookie Clicker', week + 90_000);
  assert.deepEqual(history('account:baker', 'baked').slice(-2), [[week, 10], [week + 90_000, 400]]);
  // The latest value isn't a best, so every change is kept.
  users.create({ username: 'counter', password: 'x' });
  for (const [guesses, at] of [[9, week], [4, week + 1]]) observe(adapters.get('globle'), 'account:counter', { guesses }, 'Globle', at);
  assert.equal(history('account:counter', 'guesses').length, 2);
});

test('guest scores leave the public boards cached', () => {
  const session = 'GUEST-ACCOUNT-cache';
  const before = dataVersion();
  assert.equal(guestReport(guestKey(session), 'Core Ball', { 'core-ball-level': '7' }), true);
  assert.equal(dataVersion(), before);
  users.create({ username: 'cached', password: 'x' });
  mergeGuestProgress(session, 'cached');
  assert.ok(dataVersion() > before);
  assert.ok(ranking('core-ball', 'level').includes('3 cached 7'), ranking('core-ball', 'level').join());
  const merged = dataVersion();
  saveStored('cached', 'Core Ball', save({ 'core-ball-level': '8' }), 'c1', 1);
  assert.ok(dataVersion() > merged);
});

test('removed and flagged players count nowhere on a board', () => {
  const btd2 = adapters.get('btd2');
  const medal = (username, difficulty, round = 50) => {
    users.create({ username, password: 'x' });
    observe(btd2, `account:${username}`, [{ stat: 'round', value: round, cat: { difficulty } }], 'BTD2');
  };
  medal('jon', 'Easy');
  medal('kim', 'Hard');
  medal('forger', 'Medium', 999);
  removeEntry('btd2', 'account:jon', 'Boss');
  const card = () => { const entry = JSON.parse(boardIndex().json).featured.find(entry => entry.board === 'btd2'); return [entry.players, entry.top.map(row => row.name)]; };
  let shown = board('btd2', 'round');
  assert.deepEqual([shown.dims[0].options, shown.selection, shown.rows.map(row => row.name)], [[{ value: 'Hard', players: 1 }], ['Hard'], ['kim']]);
  assert.deepEqual(card(), [2, ['kim']]);
  restoreEntry('btd2', 'account:jon', 'Boss', btd2.stats);
  shown = board('btd2', 'round');
  assert.deepEqual(shown.dims[0].options.map(option => option.value), ['Easy', 'Hard']);
});

test("a player's rank is in the category their value comes from", () => {
  const poly = adapters.get('poly-track');
  const lap = (username, track, value) => {
    if (!users.get(username)) users.create({ username, password: 'x' });
    observe(poly, `account:${username}`, [{ stat: 'time', value, cat: { track } }], 'Poly Track');
  };
  lap('ann', 'Summer 1', 30_000);
  lap('ben', 'Summer 1', 31_000);
  lap('cat', 'Summer 1', 90_000);
  lap('cat', 'Winter 1', 12_000);
  lap('dan', 'Winter 1', 11_000);
  const tile = (name, slug = 'poly-track') => { const { value, rank, of, scope } = JSON.parse(profileData(findBoard(slug), name).json).stats[0]; return [value, rank, of, scope]; };
  assert.deepEqual(tile('cat'), [12_000, 2, 2, 'Winter 1']);
  assert.deepEqual(tile('dan'), [11_000, 1, 2, 'Winter 1']);
  assert.equal(ownStats(findBoard('poly-track'), 'account:cat').stats[0].rank, 2);
  assert.equal(ownStats(findBoard('poly-track'), 'account:cat').stats[0].breakdown.length, 2);
  // Any character counts together, a danger level doesn't.
  users.create({ username: 'spud', password: 'x' });
  observe(adapters.get('brotato'), 'account:spud', [['Ranger', '5', 20], ['Mage', '5', 60], ['Mage', '0', 30]]
    .map(([character, danger, value]) => ({ stat: 'wave', value, cat: { character, danger } })), 'Brotato');
  assert.deepEqual(tile('spud', 'brotato'), [60, 1, 1, 'Danger 5']);
  assert.deepEqual(tile('honest', 'core-ball').slice(-1), [''], 'no categories, no label');
});

test('a perfect score is in the 90% to 100% bar', () => {
  const pack = adapters.get('bloons-player-pack');
  for (const [i, value] of [.05, .95, 1, 1].entries()) {
    users.create({ username: 'popper' + i, password: 'x' });
    observe(pack, 'account:popper' + i, [{ stat: 'best', value, cat: { level: '1' } }], pack.games[0].name);
  }
  const bins = board('bloons-player-pack', 'best', '["1"]').histogram;
  assert.deepEqual(bins.map(bin => bin.count), [1, 0, 0, 0, 0, 0, 0, 0, 0, 3]);
});

test('whole numbers get whole bars, and tied players share a rank on the list', () => {
  const drift = adapters.get('drift-boss');
  const cars = values => {
    for (const [i, value] of values.entries()) {
      if (!users.get('drifter' + i)) users.create({ username: 'drifter' + i, password: 'x' });
      observe(drift, 'account:drifter' + i, { cars: value }, 'Drift Boss');
    }
    return board('drift-boss', 'cars').histogram.map(bin => [bin.from, bin.to, bin.count]);
  };
  assert.deepEqual(cars([1]), [[1, 2, 1], [2, 3, 0]]);
  assert.deepEqual(cars([1, 2]), [[1, 2, 1], [2, 3, 1]]);
  for (const name of ['tie1', 'tie2', 'tie3']) {
    users.create({ username: name, password: 'x' });
    observe(adapters.get('stickman-hook'), 'account:' + name, { [adapters.get('stickman-hook').primary]: 20 }, 'Stickman Hook');
  }
  const { top } = JSON.parse(boardIndex().json).featured.find(entry => entry.board === 'stickman-hook');
  assert.deepEqual(top.map(row => row.rank), [1, 1, 1]);
});

test('a much faster lap is an honest improvement, an impossible one is flagged', () => {
  const lap = (value, track) => observe(adapters.get('poly-track'), 'account:idler', [{ stat: 'time', value, cat: { track } }], 'Poly Track');
  users.create({ username: 'idler', password: 'x' });
  lap(660_000, 'Desert 1');
  lap(31_000, 'Desert 1');
  assert.deepEqual(flags('account:idler'), []);
  assert.deepEqual(ranking('poly-track', 'time', '["Desert 1"]'), ['1 idler 31000']);
  lap(4_000, 'Desert 1');
  assert.equal(flags('account:idler')[0].status, 'flagged');
});

test('an admin removes a player by any spelling of the name, and an unknown name is refused', async t => {
  users.create({ username: 'LapQueen', password: 'x' });
  users.create({ username: 'chief', password: 'x', permissions: 'admin', session_id: 'chief-session' });
  observe(adapters.get('poly-track'), 'account:LapQueen', [{ stat: 'time', value: 4_000, cat: { track: 'Desert 1' } }], 'Poly Track');
  const app = Fastify();
  t.after(() => app.close());
  await app.register(cookie);
  registerLeaderboards(app);
  const act = (action, name) => app.inject({ method: 'POST', url: '/api/leaderboards/admin', cookies: { uid: 'chief-session' }, payload: { action, name, board: 'poly-track' } });
  const listed = () => listFlags().filter(flag => flag.player === 'account:LapQueen').map(flag => flag.status);
  assert.deepEqual(listed(), ['flagged']);
  assert.equal((await act('remove', 'nobody-here')).statusCode, 404);
  assert.equal((await act('remove', 'lapqueen')).statusCode, 200);
  assert.deepEqual(listed(), ['removed'], 'the flagged value is not listed next to the removal');
  // An entry left by a deleted account can still be handled.
  users.delete('LapQueen');
  assert.equal((await act('restore', 'LapQueen')).statusCode, 200);
  assert.deepEqual(listed(), []);
});

test('an unchanged board answers 304 after a rebuild, and a start reads only saves that changed', async t => {
  const level = value => JSON.stringify(save({ 'core-ball-level': String(value) }));
  const put = db.prepare('INSERT INTO game_saves (username, game, data, hash, size, updated_at, uploaded_at) VALUES (?, ?, ?, ?, 1, ?, 1)');
  for (const username of ['same', 'changed', 'new']) users.create({ username, password: 'x' });
  for (const username of ['same', 'changed']) saveStored(username, 'Core Ball', JSON.parse(level(3)), 'old', 1);
  put.run('same', 'Core Ball', 'not even read', 'old', 2);
  put.run('changed', 'Core Ball', level(5), 'newer', 2);
  put.run('new', 'Core Ball', level(6), 'first', 2);
  const parse = JSON.parse;
  const parsed = [];
  JSON.parse = text => { parsed.push(text); return parse(text); };
  const app = Fastify();
  t.after(() => app.close());
  try {
    await app.register(cookie);
    registerLeaderboards(app);
    await app.ready();
    await new Promise(resolve => setTimeout(resolve, 20));
  } finally { JSON.parse = parse; }
  assert.deepEqual(['same', 'changed', 'new'].map(name => rows(`account:${name}`)[0].value), [3, 5, 6]);
  assert.ok(!parsed.includes('not even read'));

  for (const url of ['/api/leaderboards/public/index', '/api/leaderboards/public/board?board=core-ball']) {
    const first = await app.inject(url);
    await new Promise(resolve => setTimeout(resolve, 5));
    touch();
    const again = await app.inject({ url, headers: { 'if-none-match': first.headers.etag } });
    assert.deepEqual([first.statusCode, again.statusCode], [200, 304], url);
    assert.equal(first.headers['cache-control'], 'public, max-age=30', 'no old ranking next to a new score');
  }
});
