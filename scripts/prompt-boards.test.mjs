// Run with node --import tsx --test scripts/prompt-boards.test.mjs.
// Krillion and Unkrillion boards: results the proxy sees become stats.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';

const dir = mkdtempSync(join(tmpdir(), 'prompt-boards-'));
process.env.WEBGFA_DB = join(dir, 'test.db');
// The runs table as it was before games could be marked one player at a time.
const before = new Database(process.env.WEBGFA_DB);
before.exec(`CREATE TABLE unkrillion_runs (player TEXT NOT NULL, run_id TEXT NOT NULL, mode TEXT NOT NULL, puzzle TEXT NOT NULL,
  prompts TEXT NOT NULL DEFAULT '{}', started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER, better_than REAL,
  source TEXT NOT NULL DEFAULT 'proxy', PRIMARY KEY (player, run_id));`);
before.close();
const { db, metadata, users } = await import('../src/database.ts');
await import('../src/saves.ts');
const { clearPlayer, dataVersion, playerRows, removeEntry, restoreEntry } = await import('../src/leaderboards/store.ts');
const { mergeGuestProgress, saveStored } = await import('../src/leaderboards/index.ts');
const { boardData, findBoard } = await import('../src/leaderboards/boards.ts');
const { playerKey } = await import('../src/game-activity.ts');
const unkrillion = await import('../src/leaderboards/games/unkrillion.ts');
const krillion = await import('../src/leaderboards/games/krillion.ts');

test.after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const rows = (board, player) => Object.fromEntries(playerRows(board, player).map(row => [row.stat, Math.round(row.value * 1000) / 1000]));
const snapshots = (board, player) => db.prepare('SELECT stat, value, ref FROM lb_snapshots WHERE board = ? AND player = ? ORDER BY at, stat, ref')
  .all(board, player).map(row => `${row.stat}=${Math.round(row.value * 1000) / 1000}@${row.ref ?? ''}`);

test('Krillion records judged answers and finished games', () => {
  const player = 'guest:krillion-player';
  let at = Date.now();
  const today = krillion.krillionDay(at);
  const tiers = ['krillion', 'deepcut', 'rare', 'schooler', 'tooclever', 'plankton', null];
  const send = (path, sent, got) => krillion.observeKrillion(player, path, JSON.stringify(sent), 200, JSON.stringify(got), at++);
  // A spelling preview and a wrong guess before the real answer.
  send('/api/submit', { date: today, promptId: 'a1', runId: 'run-daily' }, { correction: 'x' });
  send('/api/submit', { date: today, promptId: 'a1', runId: 'run-daily' }, { accepted: false });
  tiers.forEach((tier, index) => send('/api/submit', { date: today, promptId: `a${index + 1}`, runId: 'run-daily' },
    tier ? { accepted: true, tier, score: 1 } : { accepted: false }));
  assert.deepEqual(rows('krillion', player), {}, 'nothing counts before the game finishes');
  send('/api/today/complete', { score: 300, runId: 'run-daily' }, { betterThan: 42 });
  // An Unlimited game, then a replay of the same puzzle that must not count.
  for (const runId of ['run-u1', 'run-u2']) {
    for (let round = 1; round <= 7; round++) send('/api/unlimited/12/submit', { round: `u${round}`, runId }, { accepted: true, tier: runId === 'run-u1' ? 'rare' : 'krillion' });
    send('/api/unlimited/12/complete', { score: 0, runId }, {});
  }
  assert.deepEqual(rows('krillion', player), {
    accuracy: 0.929, answered: 14, avg: 360, best: 420, best_streak: 1, correct: 13, games: 2, gems: 1, streak: 1,
  });
  assert.deepEqual(snapshots('krillion', player), [
    'accuracy=0.857@run-daily', 'answered=7@run-daily', 'avg=300@run-daily', 'best=300@run-daily', 'best_streak=1@run-daily',
    'correct=6@run-daily', 'game=300@run-daily', 'games=1@run-daily', 'gems=1@run-daily', 'streak=1@run-daily',
    'accuracy=0.929@run-u1', 'answered=14@run-u1', 'avg=360@run-u1', 'best=420@run-u1', 'best_streak=1@run-u1',
    'correct=13@run-u1', 'game=420@run-u1', 'games=2@run-u1', 'gems=1@run-u1',
  ]);
});

test('Unkrillion records settled rounds of daily and archive ascents', async () => {
  const unkrillion = await import('../src/leaderboards/games/unkrillion.ts');
  const player = 'guest:unkrillion-player';
  const now = Date.now();
  const today = unkrillion.unkrillionDay(now);
  let at = now;
  const observe = (path, sent, got) => unkrillion.observeUnkrillion(player, path, sent === '' ? '' : JSON.stringify(sent), 200, JSON.stringify(got), at++);
  const round = (puzzleId, roundIndex, tier, points, final) =>
    observe('/api/round/submit', { puzzleId, roundIndex, question: 'q', ...(final ? { final: true } : {}) }, { judgment: { rarity_tier: tier }, points });
  observe('/api/puzzle/today', '', { puzzle: { id: 28, answers: [], date: today }, state: 'available' });
  round(28, 0, 'miss', 0, false); // nothing landed, try again: not settled
  round(28, 0, 'unkrillion', 100, false);
  round(28, 0, 'plankton', 10, false); // a second answer for a settled round doesn't count
  for (const [index, tier] of ['deepcut', 'rare', 'schooler', 'tooclever', 'plankton'].entries()) round(28, index + 1, tier, 1, false);
  assert.deepEqual(rows('unkrillion', player), {}, 'six rounds is not a game');
  round(28, 6, 'miss', 0, true); // time ran out: a settled miss
  // An archive ascent, and a replay of today's that must not count.
  for (let index = 0; index < 7; index++) round(3, index, 'rare', 60, false);
  for (let index = 0; index < 7; index++) round(28, index, 'unkrillion', 100, false);
  assert.deepEqual(rows('unkrillion', player), {
    accuracy: 0.929, answered: 14, avg: 360, best: 420, best_streak: 1, correct: 13, games: 2, gems: 1, streak: 1,
  });
  const runs = db.prepare('SELECT run_id, mode, puzzle FROM unkrillion_runs WHERE player = ? ORDER BY run_id').all(player);
  assert.deepEqual(runs.map(run => ({ ...run })), [
    { run_id: 'puzzle:28', mode: 'daily', puzzle: `daily:${today}` },
    { run_id: 'puzzle:3', mode: 'archive', puzzle: 'archive:3' },
  ]);
  // Only today's real date is trusted for the daily puzzle number.
  observe('/api/puzzle/today', '', { puzzle: { id: 99, date: '2001-01-01' } });
  assert.equal(JSON.parse(db.prepare("SELECT value FROM metadata WHERE key = 'lb_unkrillion_today'").get().value).id, 28);
});

test('abandoned games never keep a finished one from counting', async () => {
  const { finishStaleRuns } = krillion;
  const old = Date.now() - 60 * 60_000;
  const insert = db.prepare(`INSERT INTO krillion_runs (player, run_id, mode, puzzle, prompts, started_at, updated_at) VALUES (?, ?, 'unlimited', ?, ?, ?, ?)`);
  const answers = count => JSON.stringify(Object.fromEntries(Array.from({ length: count }, (_, i) => ['p' + i, { t: 'rare', s: 60, n: 1 }])));
  for (let i = 0; i < 500; i++) insert.run('guest:abandoned', 'left' + i, 'unlimited:' + i, answers(1), old, old);
  insert.run('guest:abandoned', 'broken', 'unlimited:x', 'not json', old, old);
  insert.run('guest:closed-tab', 'done', 'unlimited:1', answers(7), old, old);
  finishStaleRuns();
  assert.equal(rows('krillion', 'guest:closed-tab').games, 1);
  assert.deepEqual(rows('krillion', 'guest:abandoned'), {});
});

// ---------- Whole games, written straight into the tables ----------

const DAY = 86_400_000;
const tiersFor = { 700: 'krillion', 420: 'rare', 210: 'schooler', 105: 'tooclever', 70: 'plankton', 0: null };
const prompts = (score, count = 7) => JSON.stringify(Object.fromEntries(Array.from({ length: count }, (_, i) => ['r' + i, { t: tiersFor[score], s: score / 7, n: 1 }])));
const run = (table, player, runId, score, at, { mode = 'archive', puzzle = runId, rounds = 7 } = {}) => db.prepare(`INSERT INTO ${table}
  (player, run_id, mode, puzzle, prompts, started_at, updated_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
  .run(player, runId, mode, puzzle, table === 'unkrillion_runs' ? prompts(score, rounds).replaceAll('"krillion"', '"unkrillion"') : prompts(score, rounds), at, at, rounds === 7 ? at : null);
const account = name => { if (!users.get(name)) users.create({ username: name, password: 'x' }); return 'account:' + name; };
// No two games finish in the same millisecond, or their order would be up to chance.
let clock = Date.now();
const tick = () => ++clock;
/** Finishes one more Unkrillion game through the proxy, which rebuilds the player's stats. */
const ascend = (player, puzzleId, tier, at = tick()) => {
  for (let i = 0; i < 7; i++) unkrillion.observeUnkrillion(player, '/api/round/submit', JSON.stringify({ puzzleId, roundIndex: i, question: 'q', final: true }), 200, JSON.stringify({ judgment: { rarity_tier: tier }, points: 1 }), at);
};
const dive = (player, path, runId, tier, extra = {}, at = tick()) => {
  for (let i = 1; i <= 7; i++) krillion.observeKrillion(player, path + '/submit', JSON.stringify({ round: 'a' + i, promptId: 'a' + i, runId, ...extra }), 200, JSON.stringify({ accepted: true, tier }), at);
  krillion.observeKrillion(player, path === '/api' ? '/api/today/complete' : path + '/complete', JSON.stringify({ score: 0, ...extra }), 200, '{}', at);
};
const ranking = (board, stat, period = 'all') => JSON.parse(boardData(findBoard(board), stat, period).json).rows.map(row => `${row.name} ${Math.round(row.value * 100) / 100}`);
const all = player => ({
  current: db.prepare('SELECT * FROM lb_current WHERE player = ? ORDER BY board, stat, cat').all(player),
  snapshots: db.prepare('SELECT board, stat, cat, player, value, at, ref FROM lb_snapshots WHERE player = ? ORDER BY board, ref, stat').all(player),
});

test("dropping one player's best game leaves everyone else's alone", () => {
  const { default: board } = unkrillion;
  const [ann, bob] = [account('ann'), account('bob')];
  for (const player of [ann, bob]) { ascend(player, 50, 'unkrillion'); ascend(player, 51, 'rare'); }
  assert.equal(board.excludeBest(ann), 700);
  ascend(bob, 52, 'plankton');
  ascend(ann, 52, 'plankton');
  assert.deepEqual([rows('unkrillion', ann).best, rows('unkrillion', bob).best], [420, 700]);
  // The next best goes the same way, and the mark follows a guest's games to an account.
  assert.equal(board.excludeBest(bob), 700);
  db.prepare('UPDATE unkrillion_runs SET player = ? WHERE player = ?').run(playerKey(undefined, 'GUEST-ACCOUNT-mark'), bob);
  clearPlayer('unkrillion', bob);
  const moved = account('moved');
  mergeGuestProgress('GUEST-ACCOUNT-mark', 'moved');
  assert.equal(rows('unkrillion', moved).best, 420);
});

test('games dropped before the marks were per player stay dropped', () => {
  const now = Date.now();
  const [old, other] = [account('old-drop'), account('other-old')];
  run('unkrillion_runs', old, 'puzzle:900', 700, now - 2);
  run('unkrillion_runs', old, 'puzzle:901', 420, now - 1);
  run('unkrillion_runs', other, 'puzzle:901', 420, now);
  metadata.set('lb_unkrillion_excluded_runs', JSON.stringify(['puzzle:900', 5, 'puzzle:none']));
  unkrillion.default.init();
  assert.equal(rows('unkrillion', old).best, 420);
  assert.deepEqual(rows('unkrillion', other), {}, 'nothing of theirs was dropped, so nothing is rebuilt');
  // The release before this one ran again and put the dropped game back into Best.
  db.prepare("UPDATE lb_current SET value = 700 WHERE board = 'unkrillion' AND player = ? AND stat = 'best'").run(old);
  unkrillion.default.init();
  assert.equal(rows('unkrillion', old).best, 420);
  // Once: a later start doesn't read the list again.
  db.prepare("UPDATE unkrillion_runs SET excluded = 0 WHERE player = ?").run(old);
  unkrillion.default.init();
  assert.equal(db.prepare("SELECT sum(excluded) FROM unkrillion_runs WHERE player = ?").pluck().get(old), 0);
  assert.ok(metadata.get('lb_unkrillion_excluded_runs'), 'the release before this one still reads it');
  // Unless that release ran again and dropped another game: only the new id is marked.
  metadata.set('lb_unkrillion_excluded_runs', JSON.stringify(['puzzle:900', 'puzzle:none', 'puzzle:901']));
  unkrillion.default.init();
  assert.deepEqual(db.prepare('SELECT run_id FROM unkrillion_runs WHERE player = ? AND excluded = 1').pluck().all(old), ['puzzle:901']);
  assert.equal(rows('unkrillion', old).best, 700);
  assert.ok(!('best' in rows('unkrillion', other)));
});

test('a dropped game only leaves Best, all-time and weekly', () => {
  const player = account('dropper');
  const start = Date.now();
  for (const [id, tier] of [[60, 'unkrillion'], [61, 'rare'], [62, 'rare']]) ascend(player, id, tier, start + id);
  const mine = (stat, period) => ranking('unkrillion', stat, period).find(row => row.startsWith('dropper '));
  const stats = () => ['all', 'week', 'month'].flatMap(period => ['best', 'avg', 'games', 'accuracy', 'gems'].map(stat => mine(stat, period)?.slice(8)));
  const rest = ['513.33', '3', '1', '7'];
  assert.deepEqual(stats(), [...['700', ...rest], ...['700', ...rest], ...['700', ...rest]]);
  unkrillion.default.excludeBest(player);
  assert.deepEqual(stats(), [...['420', ...rest], ...['420', ...rest], ...['420', ...rest]]);
});

test('without a game left for Best, the player has no Best instead of 0', () => {
  const player = account('only-one');
  ascend(player, 70, 'rare');
  unkrillion.default.excludeBest(player);
  assert.equal(rows('unkrillion', player).games, 1);
  assert.ok(!('best' in rows('unkrillion', player)));
  assert.ok(!ranking('unkrillion', 'best').some(row => row.startsWith('only-one')));
  assert.equal(unkrillion.default.excludeBest(player), null);
  const unlucky = account('unlucky');
  ascend(unlucky, 70, 'miss');
  assert.equal(rows('unkrillion', unlucky).best, 0, 'a real game can score 0');
});

test('weekly Accuracy needs 3 games in the week', () => {
  const player = account('hal');
  ascend(player, 80, 'rare');
  ascend(player, 81, 'rare');
  const week = () => ranking('unkrillion', 'accuracy', 'week').some(row => row.startsWith('hal '));
  assert.equal(week(), false);
  ascend(player, 82, 'rare');
  assert.equal(week(), true);
});

test('a guest who finishes a game the account only started keeps it', () => {
  const dan = account('dan');
  const guest = playerKey(undefined, 'GUEST-ACCOUNT-dan');
  const now = Date.now();
  run('unkrillion_runs', dan, 'puzzle:70', 700, now - 100, { rounds: 1 });
  run('unkrillion_runs', guest, 'puzzle:70', 420, now);
  run('unkrillion_runs', dan, 'puzzle:71', 210, now);
  run('unkrillion_runs', guest, 'puzzle:71', 700, now + 1); // the account finished this one first
  run('unkrillion_runs', dan, 'puzzle:72', 105, now);
  run('unkrillion_runs', guest, 'puzzle:72', 700, now, { rounds: 2 });
  mergeGuestProgress('GUEST-ACCOUNT-dan', 'dan');
  const { games, avg, best } = rows('unkrillion', dan);
  assert.deepEqual({ games, avg, best }, { games: 3, avg: 245, best: 420 });
  assert.equal(db.prepare('SELECT count(*) FROM unkrillion_runs WHERE player = ?').pluck().get(guest), 0);
});

test('logging in without guest games rewrites nothing', () => {
  const player = account('regular');
  ascend(player, 90, 'rare');
  const ids = () => db.prepare('SELECT id FROM lb_snapshots WHERE player = ?').pluck().all(player);
  const [before, version] = [ids(), dataVersion()];
  mergeGuestProgress('GUEST-ACCOUNT-nothing', 'regular');
  assert.deepEqual([ids(), dataVersion()], [before, version]);
});

test('a rebuild only touches the snapshots that changed, and ends up the same as from scratch', () => {
  const player = account('historian');
  const guest = playerKey(undefined, 'GUEST-ACCOUNT-historian');
  const now = Date.now();
  for (let i = 0; i < 6; i++) run('unkrillion_runs', player, `puzzle:${100 + i}`, [700, 420, 70][i % 3], now - (20 - i) * DAY, { mode: 'daily', puzzle: 'daily:' + unkrillion.unkrillionDay(now - (20 - i) * DAY) });
  const same = message => {
    const incremental = all(player);
    clearPlayer('unkrillion', player);
    // Finishing the last game again rebuilds the player with nothing stored.
    db.prepare('UPDATE unkrillion_runs SET completed_at = NULL WHERE player = ? AND completed_at = (SELECT max(completed_at) FROM unkrillion_runs WHERE player = ?)').run(player, player);
    unkrillion.finishStaleRuns(Date.now() + 3_600_000);
    assert.deepEqual(all(player), incremental, message);
  };
  ascend(player, 200, 'rare', now);
  same('a new game');
  const ids = new Set(db.prepare('SELECT id FROM lb_snapshots WHERE player = ?').pluck().all(player));
  ascend(player, 201, 'rare', now + 1);
  const later = db.prepare('SELECT id FROM lb_snapshots WHERE player = ?').pluck().all(player);
  assert.equal(later.filter(id => !ids.has(id)).length, 9, 'one row per stat of the new game');
  assert.equal(later.length, ids.size + 9);
  unkrillion.default.excludeBest(player);
  same('a dropped game');
  run('unkrillion_runs', guest, 'puzzle:300', 210, now - 18.5 * DAY);
  mergeGuestProgress('GUEST-ACCOUNT-historian', 'historian');
  same('an older game from a guest');
  // A row without a run (from another version) isn't part of the history.
  db.prepare("INSERT INTO lb_snapshots (board, stat, player, value, at) VALUES ('unkrillion', 'best', ?, 5, 5)").run(player);
  ascend(player, 202, 'rare', now + 2);
  same('a row without a run');
});

test('only streaks that ended are rebuilt at midnight', t => {
  // Two minutes into Monday in New York, the day after the clocks went forward: 24 hours earlier is still Saturday.
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-03-15T04:02:00Z') });
  assert.equal(krillion.krillionDay(), '2027-03-15');
  const played = { today: '2027-03-15', yesterday: '2027-03-14', saturday: '2027-03-13', replayed: '2027-03-13' };
  for (const [name, day] of Object.entries(played)) {
    const player = account('streak-' + name);
    run('krillion_runs', player, 'r', 420, Date.parse(day + 'T15:00:00Z'), { mode: 'daily', puzzle: 'daily:' + day });
    db.prepare("INSERT INTO lb_current VALUES ('krillion', 'streak', '', ?, 1, 1, 1)").run(player);
  }
  // Something else under yesterday's name isn't a daily.
  run('krillion_runs', 'account:streak-replayed', 'x', 420, Date.now(), { mode: 'pack', puzzle: 'daily:2027-03-14' });
  krillion.refreshStreaks();
  const streaks = Object.fromEntries(Object.keys(played).map(name => [name, rows('krillion', 'account:streak-' + name)]));
  assert.equal(streaks.today.streak, 1, 'still going');
  assert.deepEqual(streaks.yesterday, { streak: 1 }, 'still going: not rebuilt');
  assert.deepEqual([streaks.saturday.streak, streaks.saturday.best_streak], [0, 1]);
  assert.equal(streaks.replayed.streak, 0);
});

test('a daily finished just before its own midnight joins the streak at midnight', t => {
  // 23:57 in New York on the 10th, on devices a few minutes fast that already have the daily of the 11th.
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-11T04:57:00Z') });
  const [two, one] = [account('early-two'), account('early-one')];
  dive(two, '/api', 'early-10', 'rare', { date: '2026-12-10' }, Date.now() - 60_000);
  for (const player of [two, one]) dive(player, '/api', 'early-11', 'rare', { date: '2026-12-11' }, Date.now());
  assert.deepEqual([rows('krillion', two).streak, rows('krillion', one).streak], [1, 0]);
  t.mock.timers.setTime(Date.parse('2026-12-11T05:02:00Z'));
  krillion.refreshStreaks();
  assert.deepEqual([rows('krillion', two).streak, rows('krillion', one).streak], [2, 1]);
});

test('an Archive replay of a daily is the same puzzle', () => {
  const today = krillion.krillionDay();
  const dayNumber = Math.round((Date.parse(today) - Date.parse('2026-07-16')) / DAY) + 1;
  const player = account('replayer');
  dive(player, '/api', 'daily-run', 'schooler', { date: today });
  const before = rows('krillion', player);
  assert.equal(before.best, 210);
  dive(player, `/api/archive/${dayNumber}`, 'archive-run', 'krillion');
  assert.deepEqual(rows('krillion', player), before);
  // One never played as a daily counts, without touching the streak.
  dive(player, '/api/archive/1', 'archive-one', 'krillion');
  const { games, best, streak } = rows('krillion', player);
  assert.deepEqual({ games, best, streak }, { games: 2, best: 700, streak: 1 });
});

test('dailies from an old save need a real date, and stay gone after a reset', () => {
  metadata.set('lb_krillion_since', String(Date.parse('2026-08-10T12:00:00Z')));
  const entry = { score: 700, results: Array.from({ length: 7 }, (_, i) => ({ promptId: 'a' + (i + 1), tier: 'krillion', score: 100 })) };
  const save = (...dates) => ({ localStorage: { 'krillion:stats:v1': JSON.stringify({ history: Object.fromEntries(dates.map(date => [date, entry])) }) }, cookies: {}, databases: [] });
  const gus = account('gus');
  saveStored('gus', 'Krillion', save('1990-01-01', '2026-07-15', '2026-07-32', '2026-07-16', '2026-07-20', '2026-08-11'), 'h1', Date.now());
  assert.deepEqual(db.prepare('SELECT puzzle FROM krillion_runs WHERE player = ? ORDER BY puzzle').pluck().all(gus), ['daily:2026-07-16', 'daily:2026-07-20']);
  // What the admin page's "Reset all" runs.
  const reset = () => { krillion.default.reset(gus); clearPlayer('krillion', gus); };
  removeEntry('krillion', gus, 'Boss');
  reset();
  saveStored('gus', 'Krillion', save('2026-07-16', '2026-07-21'), 'h2', Date.now());
  assert.deepEqual(rows('krillion', gus), {});
  dive(gus, '/api/unlimited/5', 'real-run', 'rare');
  assert.equal(rows('krillion', gus).games, 1, 'games the proxy sees still count');
  assert.ok(!ranking('krillion', 'best').some(row => row.startsWith('gus ')), 'the removal outlives the reset');
  restoreEntry('krillion', gus, 'Boss', krillion.default.stats);
  assert.ok(ranking('krillion', 'best').includes('gus 420'));
});
