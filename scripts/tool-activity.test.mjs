import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';

test('tool activity has one foreground clock, separate hourly history and admin totals', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'webgfa-tools-'));
  process.env.WEBGFA_DB = join(dir, 'synthetic.db');
  const { db, users } = await import('../src/database.ts');
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const { recordToolView, recordToolActivity, recordGameView, recordGameActivity, playerKey } = await import('../src/game-activity.ts');
  const { mergePreferences } = await import('../src/recommendations.ts');
  const { intervalReport } = await import('../src/player-analytics.ts');
  const { player, players, games } = await import('../src/admin-insights.ts');
  users.create({ username: 'Student', password: 'unused' });
  users.create({ username: 'Excluded', permissions: 'test', password: 'unused' });
  const key = 'account:Student';
  const guest = playerKey(undefined, 'synthetic');
  const now = Date.now();
  assert.equal(recordToolView('account:Excluded', 'Soundboard', now), undefined);
  const a = recordToolView(key, 'Soundboard', now);
  const b = recordToolView(key, 'Soundboard', now + 1);
  recordToolActivity(key, a, 'start', 1, now);
  recordToolActivity(key, a, 'tick', 2, now + 5000);
  recordToolActivity(key, a, 'stop', 1, now + 6000);
  recordToolActivity(guest, a, 'stop', 3, now + 7000);
  recordToolActivity(key, b, 'tick', 1, now + 8000);
  recordToolActivity(key, a, 'stop', 3, now + 10000);
  const game = recordGameView(key, '2048', '/games/2048', now + 10000);
  recordGameActivity(key, '2048', game, 'start', now + 10000, 1);
  recordToolActivity(key, game, 'tick', 2, now + 11000);
  recordGameActivity(key, '2048', game, 'tick', now + 15000, 2);
  recordToolActivity(key, b, 'start', 2, now + 16000);
  recordGameActivity(key, '2048', game, 'stop', now + 19000, 3);
  recordToolActivity(key, b, 'stop', 3, now + 20000);
  assert.equal(player({ key }).totals.ms, 5000);
  assert.deepEqual(player({ key }).tools, [{ name: 'Soundboard', opens: 1, last: now, ms: 14000 }]);
  assert.deepEqual(games({}).games.map(row => row.name), ['2048']);
  assert.equal(games({}).tools[0].opens, 1);
  const c = recordToolView(guest, 'Messaging', now);
  recordToolActivity(guest, c, 'start', 1, now);
  recordToolActivity(guest, c, 'tick', 2, now + 100000);
  assert.equal(player({ key: guest }).tools[0].ms, 30000);
  assert.equal(players({ days: 'all', sort: 'toolMs' }).rows[0].player, guest);
  assert.equal(players({ days: '7', sort: 'opens' }).total, 2);
  mergePreferences(guest, key);
  mergePreferences(guest, key);
  assert.equal(player({ key: guest }), null);
  assert.equal(players({ days: 'all' }).rows[0].toolMs, 44000);
  const report = intervalReport('hour', now + 100000);
  const edge = (Math.floor(now / 3600000) + 1) * 3600000;
  const split = recordToolView(key, 'Quasar', edge - 2500);
  recordToolActivity(key, split, 'start', 1, edge - 2500);
  recordToolActivity(key, split, 'stop', 2, edge + 4500);
  assert.deepEqual(db.prepare("SELECT opens,ms FROM tool_hours WHERE name='Quasar' ORDER BY bucket").all(),
    [{ opens: 1, ms: 2500 }, { opens: 0, ms: 4500 }]);
  assert.equal(report.buckets.flatMap(b => b.tools).reduce((n, r) => n + r.ms, 0), 44000);
  assert.equal(report.buckets.flatMap(b => b.games).length, 0);
  db.prepare("UPDATE users SET permissions='test' WHERE username='Student'").run();
  assert.equal(games({}).tools.length, 0);
  assert.equal(players({ days: 'all' }).total, 0);
  assert.equal(player({ key }).tools.length, 0);
});

test('tool page sends only focus signals and never includes the page URL', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.clock.install();
  const posts = [];
  await page.route('**/*', async route => {
    const req = route.request();
    if (req.url().endsWith('/tool-activity.js')) return route.fulfill({ contentType: 'text/javascript',
      body: readFileSync(new URL('../static/assets/js/tool-activity.js', import.meta.url), 'utf8') });
    if (req.url().endsWith('/api/tool-activity')) {
      posts.push({ body: req.postDataJSON(), referrer: req.headers().referer });
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ contentType: 'text/html', body: '<script defer src="/tool-activity.js" data-tool-view="test"></script><input>' });
  });
  await page.goto('https://site.test/tools/sample/?private=example');
  await page.locator('input').fill('not for analytics');
  await page.clock.fastForward(5500);
  await page.evaluate(() => dispatchEvent(new PageTransitionEvent('pagehide')));
  await page.clock.fastForward(6000);
  await page.waitForLoadState('networkidle');
  assert.deepEqual(posts, ['start', 'tick', 'stop'].map((signal, i) => ({
    body: { view: 'test', signal, seq: i + 1 }, referrer: undefined,
  })));
});
