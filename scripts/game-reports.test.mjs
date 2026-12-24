// node --import tsx --test scripts/game-reports.test.mjs
// What the server keeps of a game report, and which reports reach the automatic review.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as settle } from 'node:timers/promises';
import test, { after } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'webgfa-game-reports-'));
process.env.WEBGFA_DB = join(dir, 'test.db');
const { db, users } = await import('../src/database.ts');
const { addGameReport, resolveGameReport } = await import('../src/game-reports.ts');
const { startLoadFailures, deliverNextLoadFailure } = await import('../src/load-failures.ts');
after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

const endpoint = 'https://example.invalid/hook';
const report = { url: '/games/demo/', title: 'Game', note: '', reason: "Won't load" };
const row = id => db.prepare('SELECT * FROM game_reports WHERE id = ?').get(id);
const queued = id => db.prepare('SELECT * FROM load_failures WHERE report_id = ?').get(id);
const cli = (...args) => JSON.parse(execFileSync(process.execPath, ['scripts/load-failure.mjs', ...args]));
const finish = (eventId, outcome) => {
  const claim = cli('claim', eventId);
  assert.equal(claim.state, 'claimed');
  assert.equal(cli('finish', eventId, claim.lease, String(claim.revision), outcome).state, 'completed');
  return claim;
};
async function restart(t) {
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 202 }));
  process.env.WEBGFA_REPORT_WEBHOOK_URL = endpoint;
  process.env.WEBGFA_REPORT_WEBHOOK_AFTER = '0';
  startLoadFailures()();
  await settle();
}

test('a restart recovers missing reports but leaves test accounts out', async t => {
  users.create({ username: 'Tester', password: 'unused', permissions: 'test' });
  users.create({ username: 'Player', password: 'unused' });
  const [tester, player, guest] = [['Tester', false], ['Player', true], ['guest:' + 'a'.repeat(64), true]]
    .map(([reporter, queue]) => addGameReport(report, reporter, Date.now(), queue).id);
  await restart(t);
  assert.equal(queued(tester), undefined);
  assert.ok(queued(player) && queued(guest));
});

test('a report only keeps a path on this site', () => {
  const add = url => addGameReport({ ...report, url }, 'links');
  for (const url of ['https://x//evil.example/login', '/.//evil.example/login', 'https://x/\\evil.example/login', 'https://x////evil.example/login']) {
    db.exec("DELETE FROM game_reports WHERE reporter = 'links'");
    assert.equal(row(add(url).id).page_url, '/evil.example/login', url);
  }
  for (const url of ['javascript:alert(1)', 'data:text/html,x', 'about:blank']) {
    assert.deepEqual(add(url), { ok: false, status: 400, error: 'Missing page.' }, url);
  }
  assert.equal(row(add('/games/slope/?a=1').id).page_url, '/games/slope/?a=1');
  assert.deepEqual(add('https://any.host/games/slope/?a=1'), { ok: true }, 'the same page is still a repeat');
});

test('a repeated report adds the note the first one left out', () => {
  const add = note => addGameReport({ ...report, note }, 'notes');
  const { id } = add('');
  assert.deepEqual(add(''), { ok: true });
  assert.deepEqual(add('Only on level 3'), { ok: true });
  assert.equal(row(id).note, 'Only on level 3');
  assert.deepEqual(add('Something else'), { ok: true });
  assert.equal(row(id).note, 'Only on level 3');
  assert.equal(db.prepare("SELECT count(*) FROM game_reports WHERE reporter = 'notes'").pluck().get(), 1);
});

test('reopening a finished report puts it back in the review queue', async t => {
  await restart(t);
  const { id } = addGameReport(report, 'reopen');
  while (await deliverNextLoadFailure(endpoint));
  const first = queued(id);
  assert.ok(first.sent_at);
  // Undoing an accidental "Mark fixed" is not news.
  resolveGameReport(id, true);
  assert.equal(resolveGameReport(id, false), true);
  assert.deepEqual([queued(id).event_id, queued(id).sent_at], [first.event_id, first.sent_at]);

  finish(first.event_id, 'fixed');
  assert.ok(row(id).resolved_at);
  assert.equal(resolveGameReport(id, false), true);
  assert.equal(row(id).resolved_at, null);
  const again = queued(id);
  assert.notEqual(again.event_id, first.event_id);
  assert.ok(cli('pending').eventIds.includes(again.event_id));
  const send = t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 202 }));
  assert.equal(await deliverNextLoadFailure(endpoint), true);
  assert.equal(await deliverNextLoadFailure(endpoint), false);
  assert.deepEqual(send.mock.calls.map(call => JSON.parse(call.arguments[1].body).eventId), [again.event_id]);

  // Blocked leaves the report open, so there is nothing to reopen until someone marks it fixed.
  finish(again.event_id, 'blocked');
  resolveGameReport(id, false);
  assert.equal(queued(id).outcome, 'blocked');
  resolveGameReport(id, true);
  resolveGameReport(id, false);
  assert.equal(queued(id).finished_at, null);

  const unqueued = addGameReport(report, 'unqueued', Date.now(), false).id;
  resolveGameReport(unqueued, true);
  assert.equal(resolveGameReport(unqueued, false), true);
  assert.equal(queued(unqueued), undefined);
  assert.equal(resolveGameReport(999_999, false), false);
});

test('the report helper shows catalog paths and hides made-up ones', async t => {
  await restart(t);
  const { games } = JSON.parse(readFileSync(new URL('../games.json', import.meta.url)));
  const doomz = games['Doomz.io'];
  assert.match(doomz, /[a-z0-9]{20}\/index\.html$/);
  const claimed = (url, reporter) => cli('claim', queued(addGameReport({ ...report, url }, reporter).id).event_id).report.path;
  assert.equal(claimed(doomz + '?secret=typed', 'a'), doomz);
  assert.equal(claimed(doomz.replace('index.html', ''), 'b'), doomz);
  assert.equal(claimed(games["Another Gentleman's Adventure"] + '/', 'c'), games["Another Gentleman's Adventure"]);
  assert.match(claimed('/games/bundle-files/6c2dbbe3dc05245f92bb-0000/index.html', 'd'), /\[redacted\]/);
  assert.equal(claimed('/games/demo/', 'e'), '/games/demo/');
  assert.equal(claimed('/', 'f'), '/');
});
