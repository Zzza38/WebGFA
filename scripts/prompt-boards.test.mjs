// Run with node --import tsx --test scripts/prompt-boards.test.mjs.
// Krillion and Unkrillion boards: results the proxy sees become stats.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'prompt-boards-'));
process.env.WEBGFA_DB = join(dir, 'test.db');
const { db } = await import('../src/database.ts');
const { playerRows } = await import('../src/leaderboards/store.ts');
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
  const today = krillion.krillionDay();
  const tiers = ['krillion', 'deepcut', 'rare', 'schooler', 'tooclever', 'plankton', null];
  let at = Date.now() - 60_000;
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
  let at = now - 60_000;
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
