// Run with node --import tsx --test scripts/account-guest-merge.test.mjs.
// What a guest did in this browser moves to the account it logs in to, including a game still open in another tab.
import assert from 'node:assert/strict';
import { copyFileSync, cpSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';

const root = resolve(import.meta.dirname, '..');
const dir = mkdtempSync(join(tmpdir(), 'webgfa-guest-merge-'));
cpSync(join(root, 'src'), join(dir, 'src'), { recursive: true });
for (const name of ['package.json', 'games.json']) copyFileSync(join(root, name), join(dir, name));
copyFileSync(join(root, 'default-config.json'), join(dir, 'config.json'));
for (const name of ['node_modules', 'static']) symlinkSync(join(root, name), join(dir, name), 'dir');
process.env.WEBGFA_DB = join(dir, 'synthetic.db');
const load = file => import(pathToFileURL(join(dir, 'src', file)));
const { db, users } = await load('database.ts');
const { handleLogin } = await load('api.ts');
const { playerKey, recordGameView, recordGameActivity, recordToolView, recordToolActivity } = await load('game-activity.ts');
const { recordTasteSignal } = await load('taste-activity.ts');
const { recordFeedback } = await load('recommendations.ts');
const { inheritGuestTaste } = await load('recommendation-api.ts');
const { mergeGuestProgress } = await load('leaderboards/index.ts');
const app = Fastify();
await app.register(cookie);
app.post('/login', handleLogin);
test.after(async () => { await app.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });

const login = (username, session, password = 'pw') => app.inject({ method: 'POST', url: '/login', cookies: { uid: session }, payload: { username, password } });
const allTime = player => db.prepare('SELECT coalesce(sum(playtime_ms), 0) FROM user_game_activity WHERE player_key = ?').pluck().get(player);
const hourly = player => db.prepare('SELECT coalesce(sum(ms), 0) FROM analytics_hours WHERE player = ?').pluck().get(player);
const count = (table, column, player) => db.prepare(`SELECT count(*) FROM ${table} WHERE ${column} = ?`).pluck().get(player);

/** A game page that sends the same signals as static/assets/js/game-activity.js, handled the way src/server.ts does. */
function openGame(player, at) {
  const view = recordGameView(player, '2048', '/games/2048/', at);
  let seq = 0, now = at;
  const signal = (kind, as) => {
    const who = recordGameActivity(as, '2048', view, kind, now, ++seq);
    if (who) recordTasteSignal(who, '2048', view, 'visit', kind, now, seq);
  };
  signal('open', player); signal('start', player); signal('input', player);
  return { play(ms, as) { for (const end = now + ms; now < end;) { now += 5000; signal('tick', as); } } };
}

for (const how of ['login', 'signup']) {
  test(`a game left open keeps counting for the account after a ${how}`, async () => {
    const name = how + 'Player', session = 'GUEST-ACCOUNT-' + how;
    const guest = playerKey(undefined, session), account = 'account:' + name;
    users.create({ username: name, password: 'pw' });
    const start = Date.now() - 3_600_000;
    const tab = openGame(guest, start);
    tab.play(60_000, guest);
    const tool = recordToolView(guest, 'Soundboard', start);
    if (how === 'login') assert.equal((await login(name, session)).statusCode, 200);
    else { inheritGuestTaste(session, name); mergeGuestProgress(session, name); }
    tab.play(300_000, account);
    assert.equal(allTime(account), 360_000);
    assert.equal(hourly(account), 360_000);
    for (const [table, column] of [['user_game_activity', 'player_key'], ['active_game_play', 'player_key'], ['analytics_hours', 'player'], ['taste_sessions', 'player']]) {
      assert.equal(count(table, column, guest), 0, table);
    }
    // An open tool page's time never moves to a login.
    const before = db.prepare('SELECT coalesce(sum(ms), 0) FROM tool_hours').pluck().get();
    recordToolActivity(account, tool, 'start', 1, start + 400_000);
    recordToolActivity(account, tool, 'tick', 2, start + 405_000);
    assert.equal(db.prepare('SELECT coalesce(sum(ms), 0) FROM tool_hours').pluck().get(), before);
  });
}

test('logging in brings the recommendation history along once, and a wrong password brings nothing', async () => {
  const session = 'GUEST-ACCOUNT-history', guest = playerKey(undefined, session), account = 'account:Returning';
  users.create({ username: 'Returning', password: 'pw' });
  openGame(guest, Date.now() - 600_000).play(60_000, guest);
  recordFeedback(guest, 'similar', 'Slope', '');
  recordToolView(guest, 'Soundboard', Date.now() - 500_000);
  const moved = player => ['taste_sessions', 'rec_feedback', 'rec_tools', 'tool_hours'].map(table => count(table, 'player', player));
  assert.equal((await login('Returning', session, 'wrong')).statusCode, 401);
  assert.deepEqual(moved(account), [0, 0, 0, 0]);
  for (let i = 0; i < 2; i++) {
    assert.equal((await login('Returning', session)).statusCode, 200);
    assert.deepEqual(moved(account), [1, 1, 1, 1]);
    assert.deepEqual(moved(guest), [0, 0, 0, 0]);
    assert.equal(hourly(account), 60_000);
    assert.equal(db.prepare('SELECT opens FROM rec_tools WHERE player = ?').pluck().get(account), 1);
  }
});
