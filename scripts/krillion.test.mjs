// Run with node --import tsx --test scripts/krillion.test.mjs.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import { chromium } from 'playwright';

test('Krillion refreshes launcher pages without Accept while keeping Next asset validators', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'krillion-cache-'));
  process.env.WEBGFA_DB = join(dir, 'test.db');
  const app = Fastify();
  let served = 0;
  const upstream = createServer((req, res) => {
    // Adds its ad script the way Krillion's Next.js build does: a preload link, then a script tag.
    if (req.url === '/ads') {
      served++;
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<html><head></head><body><script>
        const ad = 'https://scripts.mediavine.com/tags/x.js';
        const link = document.createElement('link');
        link.setAttribute('rel', 'preload'); link.setAttribute('as', 'script'); link.setAttribute('href', ad);
        document.head.appendChild(link);
        const add = src => new Promise(done => {
          const script = document.createElement('script');
          script.onload = () => done('loaded'); script.onerror = () => done('failed');
          src(script); document.body.appendChild(script);
        });
        window.results = Promise.all([add(s => { s.src = ad; }), add(s => s.setAttribute('src', ad)), add(s => { s.src = '/_next/own.js'; })]);
      </script></body></html>`);
    } else if (req.url === '/_next/own.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' }).end('window.own = true;');
    } else if (req.headers['if-none-match'] || req.headers['if-modified-since']) {
      res.writeHead(304).end();
    } else {
      res.writeHead(200, { 'content-type': 'text/html', etag: '"page"', 'last-modified': new Date().toUTCString() });
      res.end('<html><head></head></html>');
    }
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const mock = t.mock.method(https, 'request', (options, callback) => {
    assert.equal(options.hostname, 'krillion.io');
    return request({ ...options, hostname: '127.0.0.1', port: upstream.address().port }, callback);
  });
  syncBuiltinESMExports();
  t.after(async () => {
    mock.mock.restore();
    syncBuiltinESMExports();
    await app.close();
    upstream.closeAllConnections();
    upstream.close();
    (await import('../src/database.ts')).db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { registerKrillion, PREFIX } = await import('../src/krillion.ts');
  registerKrillion(app);
  const validators = { 'if-none-match': '"page"', 'if-modified-since': new Date().toUTCString() };
  for (const [path, accept] of [['/', null], ['/unlimited/classic?round=1', '*/*'], ['/archive', 'text/html']]) {
    const headers = accept ? { ...validators, accept } : validators;
    const response = await app.inject({ url: PREFIX + path, headers });
    assert.equal(response.statusCode, 200);
    assert.match(response.body, /__webgfa-sw\.js/);
    assert.equal(response.headers.etag, undefined);
    assert.equal(response.headers['last-modified'], undefined);
  }
  const asset = await app.inject({ url: PREFIX + '/_next/static/chunks/app.js', headers: validators });
  assert.equal(asset.statusCode, 304);

  // Without the slash the page is outside its service worker's scope, and reloaded forever.
  for (const query of ['', '?x=1']) {
    const bare = await app.inject({ url: PREFIX + query });
    assert.equal(bare.statusCode, 302);
    assert.equal(bare.headers.location, PREFIX + '/' + query);
  }

  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const outside = [];
  await context.route(url => url.hostname !== '127.0.0.1', route => { outside.push(route.request().url()); return route.abort(); });
  const page = await context.newPage();
  await page.goto(origin + PREFIX + '/ads').catch(() => {});
  await page.waitForFunction(() => window.results);
  // Failing the load makes Krillion give its ad space back to the game.
  assert.deepEqual(await page.evaluate(() => window.results), ['failed', 'failed', 'loaded']);
  assert.equal(await page.evaluate(() => window.own), true);
  assert.deepEqual(outside, []);
  assert.ok(served <= 3, `the page was served ${served} times`);
});
