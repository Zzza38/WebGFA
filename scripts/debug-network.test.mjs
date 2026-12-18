// node --import tsx --test scripts/debug-network.test.mjs (set CHROME to use an existing Chromium install)
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from 'playwright';

const asset = path => readFile(new URL('../static' + path, import.meta.url), 'utf8');

test('debug menu Network tab labels how each file was delivered', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  await page.route('https://net.test/**', async route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<script src="/assets/js/panic-key.js"></script><img src="/missing.png"><button>Play</button>' });
    if (pathname.startsWith('/assets/js/')) return route.fulfill({ contentType: 'text/javascript', body: await asset(pathname) });
    if (pathname === '/api/version') return route.fulfill({ json: { version: '9.9.9', commit: 'b'.repeat(40) } });
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('https://net.test/?secret=private-value');

  const labels = await page.evaluate(async () => {
    const debug = await import('/assets/js/frame-debug.js');
    const site = 'https://net.test';
    const launcher = 'https://education-0.s3.us-east-2.amazonaws.com';
    const timing = (href, extra = {}) => ({ href, startAbs: 1000, endAbs: 1100, transfer: 900, encoded: 800, decoded: 800, status: 200, deliveryType: '', ...extra });
    const log = (href, source, extra = {}) => ({ href, source, at: 1090, status: 200, launcher: false, detail: null, ...extra });
    const file = site + '/games/demo/game.js?v=abc123';
    const kind = (entry, entries, pageOrigin = site) => debug.classifyDelivery(entry, entries, pageOrigin);
    return {
      peer: kind(timing(file), [log(file, 'peer')]),
      device: kind(timing(file), [log(file, 'device')]),
      deviceLauncher: kind(timing(launcher + '/games/demo/game.js'), [log(launcher + '/games/demo/game.js', 'device', { launcher: true })], launcher),
      launcherServer: kind(timing(launcher + '/toolbar.html'), [log(launcher + '/toolbar.html', 'server', { launcher: true })], launcher),
      launcherCdn: kind(timing(launcher + '/games/bundle-files/x/a.data'), [log(launcher + '/games/bundle-files/x/a.data', 'cdn', { launcher: true })], launcher),
      launcherUnlogged: kind(timing(launcher + '/api/version'), [], launcher),
      server: kind(timing(file), [log(file, 'server')]),
      failedLog: kind(timing(file), [log(file, 'failed', { status: 503 })]),
      failedStatus: kind(timing(file, { status: 404 }), []),
      browserCache: kind(timing(file, { transfer: 0 }), []),
      sameOrigin: kind(timing(file), []),
      cdn: kind(timing('https://cdn.ziona.dev/games/bundle-files/x/a.data', { transfer: 0, encoded: 0, decoded: 0 }), []),
      other: kind(timing('https://fonts.example/font.woff2', { transfer: 0, encoded: 0, decoded: 0 }), []),
      proxy: kind(timing(site + '/scramjet/go/https%3A%2F%2Fplay.example%2Fmall%2F'), []),
      staleLog: kind(timing(file), [log(file, 'peer', { at: 1 })]),
      closest: kind(timing(file), [log(file, 'device', { at: 1000 }), log(file, 'peer', { at: 1101 })]),
      files: [
        debug.networkFile(site + '/games/demo/game.js?v=abc123&token=secret'),
        debug.networkFile(site + '/scramjet/go/https%3A%2F%2Fplay.example%2Fmall%2F%3Fsession%3Dx'),
        debug.networkFile('https://cdn.ziona.dev/games/bundle-files/x/level 1.data?sig=abc'),
        debug.networkFile('https://tracker.example/pixel?user=someone'),
      ],
    };
  });
  assert.deepEqual(labels.peer, { type: 'peer', launcher: false, detail: null });
  assert.equal(labels.device.type, 'device');
  assert.deepEqual(labels.deviceLauncher, { type: 'device', launcher: true, detail: null });
  assert.deepEqual(labels.launcherServer, { type: 'launcher', via: 'server' });
  assert.deepEqual(labels.launcherCdn, { type: 'launcher', via: 'cdn' });
  assert.deepEqual(labels.launcherUnlogged, { type: 'launcher' });
  assert.deepEqual(labels.server, { type: 'server' });
  assert.equal(labels.failedLog.type, 'failed');
  assert.equal(labels.failedLog.status, 503);
  assert.deepEqual(labels.failedStatus, { type: 'failed', status: 404 });
  assert.deepEqual(labels.browserCache, { type: 'browser-cache' });
  assert.deepEqual(labels.sameOrigin, { type: 'server' });
  assert.deepEqual(labels.cdn, { type: 'cdn' });
  assert.deepEqual(labels.other, { type: 'other' });
  assert.equal(labels.proxy.type, 'proxy');
  assert.deepEqual(labels.staleLog, { type: 'server' });
  assert.equal(labels.closest.type, 'peer');
  assert.equal(labels.files[0], 'https://net.test/games/demo/game.js');
  assert.equal(labels.files[1], 'proxied https://play.example/mall/');
  assert.equal(labels.files[2], 'cdn.ziona.dev/games/bundle-files/x/level 1.data');
  assert.equal(labels.files[3], '[external URL hidden]');

  // The tab itself: totals, rows, the filter and search, with no query strings anywhere.
  await page.locator('button').click();
  await page.keyboard.press('Control+Alt+Shift+D');
  const menu = page.locator('#webgfa-debug-overlay');
  await menu.locator('[data-tab=network]').click();
  await page.waitForFunction(() => document.querySelectorAll('#webgfa-debug-overlay .debug-net-row').length >= 3);
  assert.match(await menu.locator('[data-net-totals]').innerText(), /^\d+ requests, /);
  const rows = await menu.locator('.debug-net-row').allInnerTexts();
  assert.ok(rows.some(row => /WebGFA's server[\s\S]*\/assets\/js\/panic-key\.js/.test(row)));
  assert.ok(rows.some(row => /Failed or blocked \(HTTP 404\)[\s\S]*\/missing\.png/.test(row)));
  assert.match(await menu.locator('[data-net-p2p]').innerText(), /^P2P: /);
  await menu.locator('[data-net-filter]').selectOption('failed');
  const failed = await menu.locator('.debug-net-row').allInnerTexts();
  assert.ok(failed.every(row => row.startsWith('Failed or blocked')));
  assert.ok(failed.some(row => /missing\.png/.test(row)));
  await menu.locator('[data-net-filter]').selectOption('');
  await menu.locator('[data-net-search]').fill('frame-debug');
  assert.ok((await menu.locator('.debug-net-row').allInnerTexts()).every(row => row.includes('frame-debug.js')));
  assert.doesNotMatch(await menu.innerText(), /private-value|secret=/);

  // The report carries totals and the list, also without query strings.
  const [download] = await Promise.all([page.waitForEvent('download'), menu.locator('[data-download]').click()]);
  const report = JSON.parse(await readFile(await download.path(), 'utf8'));
  assert.ok(report.network.totals.requests >= 3);
  assert.ok(report.network.rows.some(row => row.type === 'failed' && row.file.endsWith('/missing.png')));
  assert.doesNotMatch(JSON.stringify(report.network), /private-value|secret=/);
  assert.match(report.text, /\nNetwork \(\d+ requests/);
});
