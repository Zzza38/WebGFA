import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { chromium } from 'playwright';

const local = { host: '127.0.0.1', port: 0 };
const read = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8');

test('launcher captures toolbar and home fetches without relying on a working WebGFA document', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wg-debug-'));
  process.env.WEBGFA_DB = join(dir, 'debug.db');
  const site = Fastify(), bucket = Fastify();
  let upstream, browser, db;
  t.after(async () => {
    await browser?.close();
    await Promise.all([site.close(), bucket.close()]);
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const source = name => read(name).replaceAll('https://webgfa.ziona.dev', upstream).replaceAll('https://hwps.schoology.com', upstream + '/departed');
  bucket.get('/index.html', (_, reply) => reply.type('text/html').send(source('s3/index.html')));
  bucket.get('/sw.js', (_, reply) => reply.type('text/javascript').send(source('s3/sw.js')));
  const launcher = (await bucket.listen(local)).replace('127.0.0.1', 'bucket.s3.localhost');
  process.env.WEBGFA_LAUNCHER_ORIGIN = launcher;
  const { registerLauncher } = await import('../src/launcher.ts');
  const { registerDebugReports } = await import('../src/debug-reports.ts');
  ({ db } = await import('../src/database.ts'));
  registerLauncher(site);
  await site.register(cookie);
  let broken, mode, uploads;
  site.addHook('preHandler', async (request, reply) => {
    if (request.url !== '/api/debug-reports') return;
    uploads.push(request.body);
    if (uploads.length === 1) return reply.code(502).send('gateway unavailable');
  });
  registerDebugReports(site);
  for (const path of ['/assets/sw/launcher.js', '/assets/sw/offline.js']) {
    site.get(path, (_, reply) => reply.type('text/javascript').send(source('static' + path)));
  }
  site.get('/departed', () => 'departed');
  for (const path of ['/toolbar.html', '/']) {
    site.get(path, (request, reply) => {
      if (broken === path) {
        if (mode === 'network') { reply.hijack(); reply.raw.destroy(); return; }
        return reply.code(502).header('cf-ray', 'abcdef0123456789-ABC')
          .header('x-private', 'secret-header').type('text/html').send('private-gateway-body');
      }
      return reply.type('text/html').send(path === '/' ? '<p>Home</p>' :
        '<iframe id="webgfa-page" src="/"></iframe>');
    });
  }
  upstream = await site.listen(local);
  browser = await chromium.launch({ executablePath: process.env.CHROME || undefined, args: ['--no-proxy-server', '--host-resolver-rules=MAP bucket.s3.localhost 127.0.0.1, EXCLUDE 127.0.0.1, MAP * ~NOTFOUND'] });
  for (const [path, failure, saved] of [['/toolbar.html', 'http'], ['/', 'http'], ['/toolbar.html', 'network'], ['/', 'http', true]]) {
    await t.test(path + ' ' + failure + (saved ? ' saved' : ''), async sub => {
      broken = path;
      mode = failure;
      uploads = [];
      const context = await browser.newContext();
      sub.after(() => context.close());
      context.setDefaultTimeout(8500);
      const opener = await context.newPage();
      if (saved) {
        await opener.goto(launcher + '/before');
        await opener.evaluate(async () => {
          await (await caches.open('webgfa-offline-files-v1')).put('/', new Response('<p>Saved library</p>', { headers: { 'Content-Type': 'text/html' } }));
        });
      }
      const popup = context.waitForEvent('page');
      await opener.goto(launcher + '/index.html', { waitUntil: 'commit' });
      const page = await popup;
      const toolbar = page.frameLocator('#site-frame');
      const target = path === '/' ? toolbar.frameLocator('#webgfa-page') : toolbar;
      if (saved) {
        await target.getByText('Saved library').waitFor();
        const trace = await target.locator('body').evaluate(() => performance.getEntriesByType('navigation')[0].serverTiming.map(t => t.description).join());
        assert.match(trace, /Home fetch: upstream HTTP 502, headers \d+ ms, fetch \d+ ms, saved copy/);
        return;
      }
      await page.locator('body[data-startup$="failed"]').waitFor();
      await page.keyboard.press('Control+Shift+Alt+d');
      const report = page.locator('#webgfa-debug-overlay');
      const retry = report.getByText('Retry upload');
      await retry.waitFor();
      const text = await report.locator('textarea').inputValue();
      assert.match(text, path === '/' ? /Home fetch:/ : /Toolbar fetch:/);
      assert.match(text, failure === 'network' ? /TypeError before HTTP response/ : /upstream HTTP 502, headers \d+ ms, fetch \d+ ms, no saved copy, retry page, CF-Ray abcdef0123456789-ABC/);
      assert.doesNotMatch(text, /private-gateway-body|secret-header/);
      assert.match(await report.innerText(), /Upload failed: HTTP 502/);
      assert.equal(uploads.length, 1);
      if (process.env.WG_DEBUG_SCREENSHOT) await page.screenshot({ path: process.env.WG_DEBUG_SCREENSHOT });
      await retry.click();
      await report.getByText(/Uploaded to WebGFA/).waitFor();
      assert.deepEqual(uploads, [text, text]);
      if (path === '/toolbar.html' && failure === 'http') {
        // Simulate a lost receipt after the server committed the upload.
        const first = await report.innerText();
        const receipt = await site.inject({ method: 'POST', url: '/api/debug-reports', headers: { 'content-type': 'text/plain', origin: launcher }, payload: text });
        assert.equal(receipt.statusCode, 201);
        assert.ok(first.includes(receipt.json().id));
        assert.equal(db.prepare("SELECT count(*) FROM debug_reports").pluck().get(), 1);
      }
      await report.getByText('Close').click();
      broken = null;
      await target.getByText('Try again').click();
      await page.locator('body[data-startup="page ready"]').waitFor();
      assert.equal(await page.locator('#launch-progress').count(), 0);
    });
  }
  await t.test('standalone worker error page can upload without an outer launcher monitor', async sub => {
    broken = '/toolbar.html';
    mode = 'http';
    uploads = [];
    const context = await browser.newContext();
    sub.after(() => context.close());
    context.setDefaultTimeout(6000);
    const page = await context.newPage();
    await page.goto(launcher + '/before');
    await page.evaluate(async () => {
      await navigator.serviceWorker.register('/sw.js?launcher=/index.html');
      await navigator.serviceWorker.ready;
    });
    await page.goto(launcher + '/toolbar.html?secret=private-value');
    await page.keyboard.press('Control+Shift+Alt+d');
    await page.getByText('Upload failed. HTTP 502.').waitFor();
    const report = await page.locator('textarea').inputValue();
    assert.match(report, /Toolbar fetch: upstream HTTP 502/);
    assert.doesNotMatch(report, /private-gateway-body|secret-header|private-value/);
    await page.getByText('Retry upload').click();
    await page.getByText(/Uploaded to WebGFA/).waitFor();
    assert.deepEqual(uploads, [report, report]);
  });

});
