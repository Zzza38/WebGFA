// node --test scripts/leaderboard-pages.test.mjs (set CHROME to use an existing Chromium install)
// The leaderboard pages, the change log and the error pages, served from static/ with made-up API answers.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { chromium } from 'playwright';

const base = 'https://site.test';
const root = resolve(import.meta.dirname, '../static');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
const pause = ms => new Promise(done => setTimeout(done, ms));
let browser;
before(async () => { browser = await chromium.launch({ executablePath: process.env.CHROME || undefined }); });
after(() => browser?.close());

// api(url) returns JSON, a status number or undefined (404).
async function open(t, path, api = () => undefined, external = route => route.abort()) {
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, serviceWorkers: 'block' });
  t.after(() => context.close());
  const requests = [], errors = [];
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) return external(route, url);
    if (url.pathname.startsWith('/api/')) {
      requests.push(url.pathname + url.search);
      const answer = await api(url) ?? 404;
      return route.fulfill(typeof answer === 'number' ? { status: answer, json: {} } : { json: answer });
    }
    let file = url.pathname.endsWith('/') ? url.pathname + 'index.html' : url.pathname;
    if (/^\/leaderboards\/[a-z0-9-]+\/index\.html$/.test(file)) file = '/leaderboards/board.html';
    file = join(root, file);
    if (!existsSync(file)) return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ contentType: types[extname(file)] ?? 'application/octet-stream', body: readFileSync(file) });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(base + path, { waitUntil: 'commit' });
  return { page, requests, errors };
}

const stats = ['best', 'cars'].map(id => ({ id, label: id, format: 'int', type: 'count', sort: 'desc', description: '', periods: true, qualify: null }));
/** A board answer. `rows` are [name, value], best first. */
const board = (stat, rows, more = {}) => ({
  board: 'demo', slug: 'demo', title: 'Demo', summary: '', art: null, games: [], stats, primary: 'best', dims: [], selection: [],
  stat: stats.find(entry => entry.id === stat), period: 'all', periodStart: null, total: rows.length, progression: [],
  histogram: [{ from: 0, to: 10, count: 1 }, { from: 10, to: 20, count: rows.length }],
  rows: rows.map(([name, value], index) => ({ rank: index + 1, name, value, spark: [] })), ...more,
});
const guest = { guest: true, name: null, stats: [] };

/** Serves the board pages. `me` and `answer(params)` can change between requests. */
const boardApi = (me, answer) => async url => {
  if (url.pathname === '/api/leaderboards/public/board') return answer(url.searchParams);
  if (url.pathname === '/api/leaderboards/me') return me();
};

test('scores that differ by a rounding error cannot hang a board', async t => {
  const big = { ...stats[0], format: 'big' };
  const near = 300.00000000000006;
  const { page, errors } = await open(t, '/leaderboards/demo/', boardApi(() => guest, () => board('best', [['ann', near], ['ben', 300]], {
    stat: big, stats: [big], progression: [{ name: 'ann', points: [[1, near], [2, near]] }, { name: 'ben', points: [[1, 300], [2, 300]] }],
  })));
  await page.locator('#lb-progression svg').waitFor();
  assert.ok(await page.locator('#lb-progression .lb-grid text').count() < 10);
  assert.doesNotMatch(await page.locator('#lb-progression').innerHTML(), /NaN|undefined/);
  assert.deepEqual(errors, []);
  // Ties at any size, and ordinary ranges.
  const labels = async points => page.evaluate(points => {
    const host = document.createElement('div');
    LB.lineChart(host, [{ name: 'a', points }], { stat: { format: 'int' }, zero: false });
    return [host.querySelectorAll('.lb-grid text').length, /NaN/.test(host.innerHTML)];
  }, points);
  for (const [from, to] of [[0, 0], [5, 5], [1, 5], [1e300, 1e300], [1e15, 1e15 + 2000], [300, 300 + 4e-10], [5, 900]]) {
    const [count, broken] = await labels([[1, from], [2, to]]);
    assert.ok(count >= 2 && count <= 7 && !broken, `${from} to ${to}: ${count} ticks`);
  }
});

test('big numbers move to the next name when they round up to it', async t => {
  const { page } = await open(t, '/leaderboards/demo/', boardApi(() => guest, () => board('best', [['ann', 1]])));
  await page.locator('#lb-rows tr').waitFor();
  const shown = (...values) => page.evaluate(values => values.map(([value, short]) => LB.big(value, short)), values);
  const log = Math.log10;
  assert.deepEqual(await shown([log(999_600)], [log(999.7e6)], [6], [log(999_499)], [log(999.4)], [log(999_600), true], [log(999.9) + 63], [log(9.996) + 70], [log(9.96) + 70, true], [70.5]),
    ['1 million', '1 billion', '1 million', '999 thousand', '999', '1M', '1.00e66', '1.00e71', '1.0e71', '3.16e70']);
});

test('a stat that failed to load can be clicked again', async t => {
  let down = false;
  const { page, requests } = await open(t, '/leaderboards/demo/', boardApi(() => guest, params => down ? 503 : board(params.get('stat') || 'best', [['ann', 1]], { period: params.get('period') })));
  await page.locator('#lb-rows tr').waitFor();
  const asked = text => requests.filter(url => url.includes(text)).length;
  for (const [button, text] of [['[data-stat=cars]', 'stat=cars'], ['[data-period=week]', 'period=week']]) {
    down = true;
    await page.click(button);
    await page.getByText("The board couldn't load.").waitFor();
    const before = asked(text);
    down = false;
    await page.click(button);
    await page.locator('#lb-rows-empty').waitFor({ state: 'hidden' });
    assert.equal(asked(text) - before, 1, text);
  }
  assert.equal(await page.locator('[data-stat=cars]').getAttribute('aria-selected'), 'true');
});

test('after a failed load, clicking the choice still on screen loads it again and clears the message', async t => {
  let down = false;
  const map = { id: 'map', label: 'Map', all: false, options: [{ value: 'A', players: 1 }, { value: 'B', players: 1 }], selected: 'B' };
  const { page, requests } = await open(t, '/leaderboards/demo/?cat=%5B%22B%22%5D', boardApi(() => guest, params => down ? 503 : board(params.get('stat') || 'best', [['ann', 1]], { dims: [map], selection: ['B'] })));
  await page.locator('#lb-rows tr').waitFor();
  const boards = () => requests.filter(url => url.includes('/public/board'));
  const pick = async value => {
    await page.click('#lb-dims .wg-select__trigger');
    await page.click(`#lb-dims [data-value=${value}]`);
  };
  for (const [name, again] of [['tab', () => page.click('[data-stat=best]')], ['time range', () => page.click('[data-period=all]')], ['category', () => pick('B')]]) {
    down = true;
    await page.click('[data-stat=cars]');
    await page.getByText("The board couldn't load.").waitFor();
    down = false;
    const before = boards().length;
    await again();
    await page.locator('#lb-rows-empty').waitFor({ state: 'hidden' });
    assert.equal(boards().length - before, 1, name);
    assert.equal(new URLSearchParams(boards().at(-1).split('?')[1]).get('cat'), '["B"]', `${name} keeps the category`);
    await again();
    assert.equal(boards().length - before, 1, `${name}: nothing to load once the board is back`);
  }
});

test('a stat tab chosen with the keyboard keeps the focus', async t => {
  const { page } = await open(t, '/leaderboards/demo/', boardApi(() => guest, params => board(params.get('stat') || 'best', [['ann', 1]])));
  await page.locator('#lb-rows tr').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.tagName), 'BODY', 'loading a board takes no focus');
  await page.focus('[data-stat=cars]');
  await page.keyboard.press('Enter');
  await page.locator('[data-stat=cars][aria-selected=true]').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.dataset.stat), 'cars');
  // A mouse click shows no focus ring, as before.
  await page.reload();
  await page.click('[data-stat=best]');
  await page.locator('[data-stat=best][aria-selected=true]').waitFor();
  assert.equal(await page.evaluate(() => document.querySelector('#lb-tabs :focus-visible')), null);
});

test('a guest board is drawn once, and a player past the first 100 finds their own bar', async t => {
  let answerMe;
  const load = async (me, more) => {
    const waiting = new Promise(done => { answerMe = () => done(me); });
    const rows = Array.from({ length: 100 }, (_, i) => ['player' + i, 200 - i]);
    const opened = await open(t, '/leaderboards/demo/', boardApi(() => waiting, () => board('best', rows, { total: 105, ...more })));
    await opened.page.locator('#lb-rows tr').first().waitFor();
    await opened.page.evaluate(() => { document.querySelector('#lb-rows tr').dataset.first = '1'; });
    answerMe();
    await opened.page.waitForFunction(() => !document.getElementById('lb-you').hidden);
    return [await opened.page.locator('[data-first]').count(), await opened.page.locator('#lb-histogram .is-own').count()];
  };
  assert.deepEqual(await load(guest), [1, 0]);
  const own = rank => ({ guest: false, name: 'late', stats: [{ ...stats[0], value: 5, rank, of: 105 }] });
  assert.deepEqual(await load(own(104)), [0, 1]);
  assert.deepEqual(await load(own(null)), [0, 0], 'a hidden score marks nothing');
  assert.deepEqual(await load(own(104), { period: 'week' }), [0, 0], 'the card is about all time');
});

test('tied players share a rank and a medal on the list of boards', async t => {
  const entry = top => ({ slug: 'demo', title: 'Demo', summary: '', art: null, players: 3, stat: stats[0], top });
  for (const [ranks, expected] of [[[1, 1, 3], ['is-gold 1', 'is-gold 1', 'is-bronze 3']], [[], ['is-gold 1', 'is-silver 2', 'is-bronze 3']]]) {
    const { page } = await open(t, '/leaderboards/', url => url.pathname.endsWith('/index')
      ? { featured: [entry(['ann', 'ben', 'cat'].map((name, i) => ({ name, value: 20, rank: ranks[i] })))], games: [] } : guest);
    await page.locator('.lb-mini li').first().waitFor();
    assert.deepEqual(await page.locator('.lb-mini li').evaluateAll(rows => rows.map(row => row.className + ' ' + row.querySelector('.lb-mini-rank').textContent)), expected);
  }
});

test('error pages show before the font host answers, and use the fonts once it does', async t => {
  for (const name of ['403', '404', '500']) {
    let release;
    const held = new Promise(done => { release = done; });
    const { page } = await open(t, `/${name}.html`, undefined, async (route, url) => {
      if (url.hostname !== 'fonts.googleapis.com') return route.abort();
      await held;
      return route.fulfill({ contentType: 'text/css', body: 'html { --font-host: up }' });
    });
    // A stylesheet that holds up the page holds up its first frame too.
    const drawn = page.evaluate(() => new Promise(done => { requestAnimationFrame(() => done(true)); }));
    assert.equal(await Promise.race([drawn, pause(4000)]), true, name + ' stayed blank');
    release();
    await page.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue('--font-host').trim() === 'up');
  }
});

test('the change log lays out only the releases near the screen, with the same spacing', async t => {
  const { page } = await open(t, '/changeLog/');
  await page.locator('.release').nth(5).waitFor();
  await pause(300);
  const height = () => page.evaluate(() => [...document.querySelectorAll('.release')].slice(0, 4).map(entry => entry.getBoundingClientRect().height));
  const before = await height();
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('.release')].at(-1).lastElementChild.checkVisibility({ contentVisibilityAuto: true })), false);
  await page.addStyleTag({ content: '.release { content-visibility: visible !important }' });
  assert.deepEqual(await height(), before);
});
