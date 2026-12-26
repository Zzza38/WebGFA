// Run with node --import tsx --test scripts/launcher-repair.test.mjs after pnpm exec playwright install chromium.
// CHROME can point to an existing Chromium executable.
// Runs the bucket's launcher page and workers in a browser, with a site that is down for some of its files.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { chromium } from 'playwright';

const source = path => readFile(new URL('../' + path, import.meta.url), 'utf8');

async function serve(t, answer) {
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://x');
    const headers = { 'access-control-allow-origin': request.headers.origin ?? '*', 'access-control-allow-credentials': 'true' };
    const [status, type, body] = await answer(url);
    response.writeHead(status, { 'content-type': type, ...headers }).end(body);
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return 'http://127.0.0.1:' + server.address().port;
}

test('the launcher repairs a worker that was installed while the site was down', async t => {
  let down = [], installs = [];
  const site = await serve(t, async ({ pathname }) => {
    if (down.includes(pathname)) return [502, 'text/plain', 'gateway page'];
    if (pathname.startsWith('/assets/sw/')) return [200, 'text/javascript', (await source('static' + pathname)).replaceAll('https://webgfa.ziona.dev', site)];
    return pathname === '/toolbar.html' ? [200, 'text/html', '<!doctype html><title>Toolbar</title>Toolbar'] : [404, 'text/plain', 'missing'];
  });
  const bucket = await serve(t, async ({ pathname, search }) => {
    const localize = async file => (await source(file)).replaceAll('https://webgfa.ziona.dev', site);
    if (pathname === '/sw.js') return installs.push(search), [200, 'text/javascript', await localize('s3/sw.js')];
    if (pathname === '/index.html') return [200, 'text/html', await localize('s3/index.html')];
    return [404, 'text/plain', 'missing'];
  });
  const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
  t.after(() => browser.close());

  for (const missing of ['/assets/sw/launcher.js', '/assets/sw/offline.js', null]) {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.addInitScript(() => { window.open = () => null; });
    // Opens the launcher and says whether its worker is complete once the page has prepared it.
    const launch = async () => {
      installs = [];
      await page.goto(bucket + '/index.html');
      const started = Date.now();
      await page.evaluate(() => prepareWorker(document));
      const took = Date.now() - started;
      const full = await page.evaluate(async () => {
        const registration = await navigator.serviceWorker.getRegistration('/');
        const ask = worker => new Promise(done => {
          const { port1, port2 } = new MessageChannel();
          port1.onmessage = () => done(true);
          setTimeout(done, 1500, false);
          worker.postMessage({ type: 'webgfa-network-log' }, [port2]);
        });
        // The launch may have installed a new worker, and the one it replaces never answers.
        for (;;) {
          const { active } = registration;
          if (await ask(active)) return true;
          if (active === registration.active) return false;
        }
      });
      return { full, took, retried: installs.some(search => /launcher=%2Findex\.html&retry=\d+$/.test(search)) };
    };
    down = missing ? [missing] : [];
    const first = await launch();
    assert.equal(first.full, !missing, String(missing));
    assert.ok(first.took < 9000, 'a site that stays down does not hold the launch');
    down = [];
    if (missing) {
      const repaired = await launch();
      assert.deepEqual([repaired.full, repaired.retried], [true, true], missing);
    }
    const next = await launch();
    assert.deepEqual([next.full, next.retried], [true, false], 'a complete worker is not installed again');
    assert.ok(next.took < 1500, `${next.took} ms`);
    // A complete worker survives an update during an outage.
    down = ['/assets/sw/launcher.js', '/assets/sw/offline.js'];
    await page.evaluate(() => navigator.serviceWorker.register('/sw.js?launcher=%2Findex.html&other=1', { scope: '/', updateViaCache: 'none' }).catch(() => {}));
    await page.waitForTimeout(500);
    assert.equal((await launch()).full, true);
    await context.close();
  }
});
