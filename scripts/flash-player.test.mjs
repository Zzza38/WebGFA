// The Flash page with a stand-in Ruffle that records how each game is loaded.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from 'playwright';

const file = path => readFile(new URL('../static/games/flash/' + path, import.meta.url), 'utf8');

test('Bloons TD 5 cannot open ninjakiwi.com tabs, other Flash games load as before', async t => {
  const [html, offline] = await Promise.all([file('index.html'), file('offline-apis.js')]);
  const ruffle = `window.RufflePlayer = { newest: () => ({ createPlayer() {
    const player = document.createElement('div');
    player.load = options => { window.loaded = { options }; };
    return player;
  } }) };`;
  const browser = await chromium.launch({ executablePath: process.env.CHROME });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.route('**/*', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/games/flash/') return route.fulfill({ contentType: 'text/html', body: html });
    if (pathname === '/games/flash/offline-apis.js') return route.fulfill({ contentType: 'text/javascript', body: offline });
    if (pathname.endsWith('/ruffle.js')) return route.fulfill({ contentType: 'text/javascript', body: ruffle });
    return route.fulfill({ status: 404 });
  });

  await page.goto('https://test.invalid/games/flash/?game=bloons-td-5');
  await page.waitForFunction(() => window.loaded);
  assert.deepEqual(await page.evaluate(() => window.loaded.options),
    { url: 'files/bloons-td-5.swf', openUrlMode: 'deny' });

  await page.goto('https://test.invalid/games/flash/?game=age-of-war');
  await page.waitForFunction(() => window.loaded);
  assert.equal(await page.evaluate(() => window.loaded.options), 'files/age-of-war.swf');
});
