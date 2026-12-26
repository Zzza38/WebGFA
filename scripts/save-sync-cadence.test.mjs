// node --import tsx --test scripts/save-sync-cadence.test.mjs (set CHROME to use an existing Chromium install)
// Save sync runs inside every game, so its background checks must stay cheap while someone plays.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from 'playwright';

test('save sync checks storage rarely while a game is visible', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('https://saves.test/**', async route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/games/demo/') {
      return route.fulfill({ contentType: 'text/html', body: '<canvas></canvas><script type="module" src="/assets/js/save-sync.js" data-save-game="Demo"></script>' });
    }
    if (pathname.startsWith('/assets/js/')) return route.fulfill({ contentType: 'text/javascript', body: await readFile(new URL('../static' + pathname, import.meta.url)) });
    if (pathname === '/api/getGames') return route.fulfill({ json: { base: { Demo: '/games/demo/' } } });
    if (pathname === '/api/get-user') return route.fulfill({ json: { user: null } });
    return route.fulfill({ status: 404, json: {} });
  });
  // A player who has played a lot: some game data in localStorage, and count how often save sync reads it
  // and how often it lists every IndexedDB database (a full scan).
  await page.addInitScript(() => {
    for (let i = 0; i < 20; i++) localStorage.setItem('seeded-game-' + i, 'x'.repeat(2000));
    window.__reads = 0;
    window.__scans = 0;
    const getItem = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      if (String(key).startsWith('seeded-game-')) window.__reads++;
      return getItem.call(this, key);
    };
    const databases = IDBFactory.prototype.databases;
    IDBFactory.prototype.databases = function () {
      window.__scans++;
      return databases.call(this);
    };
  });
  await page.goto('https://saves.test/games/demo/');
  await page.waitForTimeout(4000); // past the first full scan
  const before = await page.evaluate(() => ({ reads: window.__reads, scans: window.__scans }));
  await page.waitForTimeout(5000);
  const after = await page.evaluate(() => ({ reads: window.__reads, scans: window.__scans }));
  const reads = after.reads - before.reads;
  const scans = after.scans - before.scans;
  // Checking every animation frame read all 20 entries about 60 times a second (about 6,000 reads here).
  // Twice a second is at most about 200.
  assert.ok(reads <= 400, `localStorage values read ${reads} times in 5 seconds`);
  assert.ok(reads > 0, 'still checks for changes');
  // A small scan used to repeat every second while playing. Now not within 20 seconds of the last one.
  assert.equal(scans, 0, `full scans in 5 seconds of play: ${scans}`);
  // Looking away runs one soon, so changes the rarer scans would miss don't wait long.
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(2500);
  assert.ok(await page.evaluate(() => window.__scans) > after.scans, 'hiding the page scans soon');
});

test('ordinary pages scan once on load, then once a minute, and not again in the toolbar around them', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const scans = { '/toolbar.html': 0, '/page': 0 };
  const frames = { '/toolbar.html': 0, '/page': 0 };
  await context.exposeFunction('countScan', path => { scans[path]++; });
  await context.exposeFunction('countFrame', path => { frames[path]++; });
  await context.route('https://saves.test/**', async route => {
    const { pathname } = new URL(route.request().url());
    const script = '<script type="module" src="/assets/js/save-sync.js"></script>';
    if (pathname === '/page') return route.fulfill({ contentType: 'text/html', body: `<!doctype html><meta name="webgfa-user" content="member"><body>${script}` });
    if (pathname === '/toolbar.html') return route.fulfill({ contentType: 'text/html', body: `<!doctype html><meta name="webgfa-user" content="member"><iframe id="webgfa-page" src="/page"></iframe>${script}` });
    if (pathname.startsWith('/assets/js/')) return route.fulfill({ contentType: 'text/javascript', body: await readFile(new URL('../static' + pathname, import.meta.url)) });
    if (pathname === '/api/getGames') return route.fulfill({ json: { base: { Demo: '/games/demo/' } } });
    if (pathname === '/api/saves') return route.fulfill({ json: { user: 'member', games: [], states: [], owners: {}, usage: { used: 0, limit: 1 } } });
    return route.fulfill({ status: 404, json: {} });
  });
  await context.addInitScript(() => {
    localStorage.setItem('webgfa.saves', localStorage.getItem('webgfa.saves') ?? JSON.stringify({ v: 1, baselineAt: 1, linked: { member: 1 }, synced: { member: {} } }));
    const databases = IDBFactory.prototype.databases;
    IDBFactory.prototype.databases = function () { window.countScan(location.pathname); return databases.call(this); };
    const request = window.requestAnimationFrame;
    window.requestAnimationFrame = work => { window.countFrame(location.pathname); return request.call(window, work); };
  });
  const page = await context.newPage();
  await page.clock.install();
  await page.goto('https://saves.test/toolbar.html');
  await page.clock.runFor(5000);
  await page.waitForTimeout(500);
  assert.deepEqual(scans, { '/toolbar.html': 0, '/page': 1 }, 'one scan when a page opens');
  for (let i = 0; i < 20; i++) await page.clock.runFor(6000);
  await page.waitForTimeout(500);
  assert.equal(scans['/toolbar.html'], 0);
  assert.ok(scans['/page'] >= 2 && scans['/page'] <= 3, `${scans['/page']} scans in two minutes`);
  assert.deepEqual(frames, { '/toolbar.html': 0, '/page': 0 }, 'no animation frames');
  // On a page that doesn't scan, the toolbar does it.
  await page.evaluate(() => { document.getElementById('webgfa-page').src = 'about:blank'; });
  for (let i = 0; i < 4; i++) await page.clock.runFor(20_000);
  await page.waitForTimeout(500);
  assert.ok(scans['/toolbar.html'] >= 1);
});
