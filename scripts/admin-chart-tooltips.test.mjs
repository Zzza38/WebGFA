// node --import tsx --test scripts/admin-chart-tooltips.test.mjs (set CHROME to use an existing Chromium install)
// Hovering any admin chart shows the exact date and values. The page runs from static/ with stubbed API answers.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';

// site.js swaps filtered words such as "games" for Cyrillic lookalikes; read them back as Latin.
const latin = text => text.replace(/[аеорсхуАВЕКМНОРСТХ]/g, c => 'aeopcxyABEKMHOPCTX'['аеорсхуАВЕКМНОРСТХ'.indexOf(c)]);
const root = resolve(import.meta.dirname, '../static');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
const day = 86400000;
// Noon UTC keeps every date the same in the browser's time zone below.
const first = Date.UTC(2026, 11, 14, 12);
const days = [...Array(7)].map((_, i) => first + i * day);

const overview = {
  days: 7, zone: 'UTC', since: first + day, sessionsSince: null,
  totals: { players: 9, accounts: 5, guests: 4, plays: 40, ms: 7200000, signups: 2, totalAccounts: 30 },
  previous: null,
  series: days.map((start, i) => ({ start, end: start + day, available: i > 0, accounts: i, guests: 2, plays: i * 3, ms: i * 600000, signups: i % 2 })),
  topByPlays: [], topByTime: [], topPlayers: [],
  heatmap: [...Array(7)].map(() => Array(24).fill(0)),
};
const hour = 3600000;
const bucketStart = Date.UTC(2026, 11, 20, 14);
const analytics = {
  since: first, toolHoursSince: first, hasEarlier: false,
  buckets: [0, 1].map(i => ({ start: bucketStart + i * hour, end: bucketStart + (i + 1) * hour, players: 3 + i, tools: [],
    games: [{ name: '**Slope**', players: 3, plays: 5, playtimeMs: 900000, url: null }, { name: '2048', players: 1, plays: 2, playtimeMs: 60000, url: null }] })),
};
const selfplay = {
  now: bucketStart, since: first,
  current: { positionsPerSec: 1, gamesPerMin: 1, activeRunners: 1, perRunnerPositionsPerSec: 1 },
  lastHour: { positions: 1, games: 1, runners: 1 }, lastDay: { positions: 1, games: 1, runners: 1, accounts: 1 },
  allTime: { positions: 1, games: 1, batches: 1, averagePositionsPerSec: 1, averagePositionsPerDay: 1, positionsPerGame: 1, rejectRate: 0, rejected: 0, peakHour: null },
  rookery: null, topAccounts: { day: [], allTime: [] },
  hourly: [...Array(48)].map((_, i) => ({ start: bucketStart - (47 - i) * hour, positions: i === 47 ? 7200 : 0, games: i === 47 ? 40 : 0, runners: i === 47 ? 2 : 0 })),
};

async function openAdmin(t, options = {}) {
  const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage({ timezoneId: 'UTC', locale: 'en-US', viewport: { width: 1200, height: 900 }, ...options });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const json = body => route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/api/get-user') return json({ user: 'owner' });
    if (url.pathname === '/api/admin-get-users') return json({ users: [
      { username: 'alex', password: 'test', permissions: '', plays: 3, coins: 20 },
      { username: 'aVeryLongUsernameForTheLayout', password: 'test', permissions: 'admin,test', plays: 42, coins: 100,
        email: 'aVeryLongUsernameForTheLayout@example.com', creationDate: first },
    ] });
    if (url.pathname === '/api/admin-selfplay-optouts') return json({ optOuts: [] });
    if (url.pathname === '/api/admin-insights-overview') return json(overview);
    if (url.pathname === '/api/admin-insights-players') return json({ rows: [], total: 0 });
    if (url.pathname === '/api/admin-player-analytics') return json(analytics);
    if (url.pathname === '/api/admin-selfplay-stats') return json(selfplay);
    if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 404, body: '' });
    let file = url.pathname.endsWith('/') ? url.pathname + 'index.html' : url.pathname;
    try {
      let body = readFileSync(join(root, file));
      // The server versions script tags, while imports inside modules keep their plain URLs.
      if (file === '/admin/index.html') body = body.toString().replace(/(src="[^"]+\.js)"/g, '$1?v=fixture"');
      return route.fulfill({ contentType: types[extname(file)] ?? 'application/octet-stream', body });
    } catch {
      return route.fulfill({ status: 404, body: '' });
    }
  });
  await page.goto('http://admin.test/admin/');
  return { page, errors };
}

test('admin charts show exact dates and values on hover', async t => {
  const { page, errors } = await openAdmin(t);
  const box = page.locator('.in-tip');
  const tip = {
    waitFor: options => box.waitFor(options),
    locator: selector => ({
      textContent: async () => latin(await box.locator(selector).first().textContent()),
      allTextContents: async () => (await box.locator(selector).allTextContents()).map(latin),
    }),
  };

  // Dashboard: stacked bars list each series, the total and the change from the day before.
  const players = page.getByRole('img', { name: 'Active players per day' });
  await players.locator('.in-hit').nth(3).hover();
  await assert.doesNotReject(tip.waitFor({ state: 'visible' }));
  assert.equal(await tip.locator('.in-tip-title').textContent(), 'Thu, Dec 17, 2026');
  assert.deepEqual(await tip.locator('.in-tip-row').allTextContents(), ['3accounts', '2guests', '5total']);
  assert.equal(await tip.locator('.in-tip-note').textContent(), '▲ 1 (+25%) vs the day before');
  // Days before tracking began say so instead of showing zeros.
  await players.locator('.in-hit').first().hover();
  assert.equal(await tip.locator('.in-tip-row').textContent(), "—Daily history wasn't recorded yet");

  // The line chart marks the hovered point.
  const time = page.getByRole('img', { name: 'Playtime per day' });
  await time.locator('.in-hit').nth(6).hover();
  assert.equal(await tip.locator('.in-tip-title').textContent(), 'Sun, Dec 20, 2026');
  assert.equal(await tip.locator('.in-tip-row').textContent(), '1h 0mplayed');
  assert.equal(await time.locator('.in-dot').getAttribute('visibility'), 'visible');
  await page.mouse.move(5, 5);
  await tip.waitFor({ state: 'hidden' });

  // Player counts: the exact hour, players, plays, playtime and the top game.
  await page.getByRole('button', { name: 'Player counts' }).click();
  const bar = page.locator('#analytics-bars button').last();
  await bar.hover();
  assert.equal(await tip.locator('.in-tip-title').textContent(), 'Sun, Dec 20, 2026 · 15:00–16:00 UTC');
  assert.deepEqual(await tip.locator('.in-tip-row').allTextContents(), ['4unique players', '7plays', '16mplayed', '2games']);
  assert.equal(await tip.locator('.in-tip-note').textContent(), 'Top game: Slope (3)');
  assert.equal(await bar.getAttribute('title'), null);

  // Self-play: the exact hour and its numbers, from the keyboard as well.
  await page.getByRole('button', { name: 'Self-play' }).click();
  await page.locator('#sp-bars .sp-col').last().focus();
  assert.equal(await tip.locator('.in-tip-title').textContent(), 'Sun, Dec 20, 2026 · 14:00–15:00 UTC');
  assert.deepEqual(await tip.locator('.in-tip-row').allTextContents(), ['7,200positions', '40games', '2runners', '2.00positions/s average']);
  assert.equal(await tip.locator('.in-tip-note').textContent(), '180 positions per game');

  assert.deepEqual(errors, []);
});

test('phone admins can read charts, switch sections and manage users without sideways scrolling', async t => {
  const { page, errors } = await openAdmin(t, { isMobile: true, hasTouch: true, viewport: { width: 320, height: 640 } });
  const fits = async selector => {
    const overflow = await page.locator(selector).evaluateAll(nodes =>
      nodes.filter(node => node.scrollWidth > node.clientWidth + 1).map(node => node.id || node.className));
    assert.deepEqual(overflow, []);
  };
  const toggle = page.locator('#sections-toggle');
  assert.equal(await page.locator('#users-tab .mobile-sort').count(), 1, 'admin initializes once');
  await page.locator('.in-hit').nth(3).tap();
  await page.locator('.in-tip').waitFor({ state: 'visible' });
  assert.equal(latin(await page.locator('.in-tip-title').textContent()), 'Thu, Dec 17, 2026');
  await toggle.tap();
  assert.equal(await page.locator('.in-tip').isVisible(), false);
  await fits('html, .tab-nav');
  await page.locator('[data-tab="users"]').tap();
  assert.equal(await page.locator('.tab-nav').isVisible(), false);
  assert.equal(await page.evaluate(() => scrollY), 0);

  const row = page.locator('#users-tbody tr').first();
  const sort = page.locator('#users-tab .mobile-sort');
  await sort.locator('select').selectOption({ label: 'Plays' });
  assert.equal(await row.locator('.in-user').textContent(), 'aVeryLongUsernameForTheLayout');
  await row.locator('.user-details').tap();
  assert.equal(await row.locator('.selfplay-cores').isVisible(), true);
  await fits('html, .users-table-container, #users-tbody tr, .row-actions, .cell-truncate');
  await row.locator('.edit-user-btn').tap();
  assert.equal(await page.locator('#edit-email').inputValue(), 'aVeryLongUsernameForTheLayout@example.com');
  await fits('#edit-user-modal .modal-content');
  await page.locator('#edit-user-modal .modal-close').tap();
  await sort.locator('button').tap();
  assert.equal(await row.locator('.in-user').textContent(), 'alex');
  await page.locator('#user-search').fill('example.com');
  await page.locator('#users-tbody tr').nth(1).waitFor({ state: 'detached' }); // the search waits for a pause in typing
  assert.equal(await page.locator('#users-tbody tr').count(), 1);

  // A saved change reloads the user list. Keep the search and expanded row.
  let adjustment;
  await page.route('**/api/add-coins', route => {
    adjustment = route.request().postDataJSON();
    return route.fulfill({ json: {} });
  });
  await row.locator('.coins-btn').tap();
  await page.locator('#coins-amount').fill('10');
  await page.locator('#manage-coins-form .primary-btn').tap();
  await page.locator('#admin-dialog-ok').tap();
  assert.equal(adjustment.targetUser, 'aVeryLongUsernameForTheLayout');
  assert.equal(adjustment.amount, 10);
  assert.equal(await page.locator('#users-tbody tr').count(), 1);
  assert.equal(await row.locator('.selfplay-cores').isVisible(), true);

  await page.setViewportSize({ width: 1200, height: 900 });
  assert.equal(await toggle.isVisible(), false);
  assert.equal(await sort.isVisible(), false);
  assert.equal(await page.locator('.tab-nav').isVisible(), true);
  assert.equal(await page.locator('#users-table th[data-sort="plays"]').getAttribute('aria-sort'), 'ascending');
  assert.deepEqual(errors, []);
});
