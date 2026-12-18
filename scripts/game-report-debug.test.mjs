// Run with node --import tsx --test scripts/game-report-debug.test.mjs.
// A game report from the toolbar brings a debug report with it, linked by the report's id.
import assert from 'node:assert/strict';
import { copyFileSync, cpSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { chromium } from 'playwright';

test('a game report sends a linked debug report and a short CPU sample', async t => {
  const root = resolve(import.meta.dirname, '..');
  const dir = mkdtempSync(join(tmpdir(), 'webgfa-report-debug-'));
  cpSync(join(root, 'src'), join(dir, 'src'), { recursive: true });
  for (const name of ['package.json', 'games.json']) copyFileSync(join(root, name), join(dir, name));
  copyFileSync(join(root, 'default-config.json'), join(dir, 'config.json'));
  for (const name of ['node_modules', 'static']) symlinkSync(join(root, name), join(dir, name), 'dir');
  process.env.WEBGFA_DB = join(dir, 'synthetic.db');
  const load = file => import(pathToFileURL(join(dir, 'src', file)));
  const { db, users } = await load('database.ts');
  const { handleApiRequest } = await load('api.ts');
  const { registerDebugReports } = await load('debug-reports.ts');
  users.create({ username: 'Reporter', password: 'synthetic-pw', session_id: 'reporter-session', creation_date: new Date().toISOString() });
  users.create({ username: 'Tester', password: 'synthetic-pw', permissions: 'test', session_id: 'tester-session', creation_date: new Date().toISOString() });

  const app = Fastify();
  await app.register(cookie);
  registerDebugReports(app);
  app.get('/api/version', (_, reply) => reply.send({ version: '9.9.9', commit: 'f'.repeat(40) }));
  app.all('/api/*', handleApiRequest);
  // A stand-in for the toolbar and a game in its frame, on one origin like the real site.
  app.get('/toolbar-test.html', (_, reply) => reply.type('text/html').send('<iframe id="webgfa-page" src="/games/demo/"></iframe>'));
  app.get('/games/demo/', (_, reply) => reply.type('text/html').send('<title>Demo</title><canvas></canvas><script>console.error("demo game failed to start")</script>'));
  await app.register(fastifyStatic, { root: join(root, 'static/assets'), prefix: '/assets/', decorateReply: false, index: false });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
  t.after(async () => { await browser.close(); await app.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });

  async function toolbar(session) {
    const context = await browser.newContext();
    await context.addCookies([{ name: 'uid', value: session, url: origin }]);
    const page = await context.newPage();
    await page.goto(origin + '/toolbar-test.html');
    await page.frameLocator('#webgfa-page').locator('canvas').waitFor({ state: 'attached' });
    return page;
  }
  // What the toolbar's report form does: save the report, then hand the ticket to the debug module without waiting.
  const fileReport = (page, reason, sampleMs = 600) => page.evaluate(async ({ reason, sampleMs }) => {
    const response = await fetch('/api/report-game', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: '/games/demo/?secret=1', title: 'Demo', reason, note: 'it froze' }) });
    const data = await response.json();
    const debug = await import('/assets/js/frame-debug.js');
    const result = await debug.sendWithGameReport({ ticket: data.debugTicket, report: data.report, page: '/games/demo/', reason, sampleMs })
      .catch(error => ({ sent: false, error: String(error) }));
    return { status: response.status, data, result };
  }, { reason, sampleMs });

  const page = await toolbar('reporter-session');
  const first = await fileReport(page, 'Crashes or freezes');
  assert.equal(first.status, 200);
  assert.match(first.data.debugTicket, /^[a-f0-9]{32}$/);
  assert.equal(first.result.sent, true);
  assert.equal(first.result.profile, 'sample', 'no recording existed, so a short sample was added');

  const linked = db.prepare('SELECT id, username, report FROM debug_reports WHERE game_report_id = ?').get(first.data.report);
  assert.equal(linked.id, first.result.id);
  assert.equal(linked.username, 'Reporter');
  assert.match(linked.report, /^WebGFA debug report/);
  assert.match(linked.report, new RegExp(`Sent automatically with game report #${first.data.report}: "Crashes or freezes" on \\S*/games/demo/`));
  assert.match(linked.report, /\/games\/demo\//, 'the game frame is in the report');
  assert.match(linked.report, /Network/);
  assert.match(linked.report, /Short CPU sample taken after game report/);
  assert.match(linked.report, /main thread busy per second/);
  assert.doesNotMatch(linked.report, /secret=1|reporter-session|synthetic-pw/);
  // The admin list and the read-only lookup both find it from the game report.
  const listed = (await app.inject({ url: '/api/game-reports', cookies: { uid: 'reporter-session' } }));
  assert.equal(listed.statusCode, 403, 'the list stays admin-only');
  const lookup = JSON.parse(execFileSync(process.execPath, [join(root, 'scripts/report-debug.mjs'), String(first.data.report), '--id-only'],
    { env: { ...process.env, WEBGFA_DB: process.env.WEBGFA_DB } }).toString());
  assert.deepEqual([lookup.state, lookup.debugReport], ['found', linked.id]);

  // A ticket is good for one debug report and one addition only.
  const reuse = await page.evaluate(ticket => fetch('/api/debug-reports', { method: 'POST', headers: { 'Content-Type': 'text/plain', 'X-WebGFA-Game-Report': ticket }, body: 'again' }).then(r => r.status), first.data.debugTicket);
  assert.equal(reuse, 409);

  // A failed debug upload never costs the report itself.
  await page.route('**/api/debug-reports', route => route.abort());
  const second = await fileReport(page, "Won't load");
  assert.equal(second.status, 200);
  assert.equal(second.result.sent, false);
  assert.ok(db.prepare("SELECT 1 FROM game_reports WHERE id = ? AND reason = 'Won''t load'").get(second.data.report));
  assert.equal(db.prepare('SELECT count(*) FROM debug_reports WHERE game_report_id = ?').pluck().get(second.data.report), 0);

  // Another session can't use someone else's ticket.
  const other = await toolbar('tester-session');
  const stolen = await other.evaluate(ticket => fetch('/api/debug-reports', { method: 'POST', headers: { 'Content-Type': 'text/plain', 'X-WebGFA-Game-Report': ticket }, body: 'x' }).then(r => r.status), second.data.debugTicket);
  assert.equal(stolen, 409);

  // Test accounts' reports never reach the outside notification queue.
  const { startLoadFailures } = await load('load-failures.ts');
  process.env.WEBGFA_REPORT_WEBHOOK_URL = 'https://webhook.invalid/x';
  const stop = startLoadFailures();
  try {
    const testReport = await fileReport(other, 'No sound', 300);
    assert.equal(db.prepare('SELECT count(*) FROM load_failures WHERE report_id = ?').pluck().get(testReport.data.report), 0);
    await page.unroute('**/api/debug-reports');
    const real = await fileReport(page, 'No sound', 300);
    assert.equal(db.prepare('SELECT count(*) FROM load_failures WHERE report_id = ?').pluck().get(real.data.report), 1);
  } finally { stop?.(); }
});
