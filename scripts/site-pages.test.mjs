// node --import tsx --test scripts/site-pages.test.mjs (set CHROME to use an existing Chromium install)
// The site's own pages, served from static/ with stubbed API answers.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { chromium } from 'playwright';

const base = 'https://site.test';
const root = resolve(import.meta.dirname, '../static');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.mp3': 'audio/mpeg' };
const pause = ms => new Promise(done => setTimeout(done, ms));
let browser;
before(async () => { browser = await chromium.launch({ executablePath: process.env.CHROME || undefined }); });
after(() => browser?.close());

// api(url, body) returns JSON, { status, text | json }, 'abort' or undefined (404). `posts` collects request bodies by path.
async function open(t, path, { api = () => undefined, external = route => route.abort(), html = text => text, waitUntil, ...options } = {}) {
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, serviceWorkers: 'block', ...options });
  t.after(() => context.close());
  const requests = [], posts = [], errors = [];
  await context.addInitScript(() => { window.open = () => null; window.config = { email: { enabled: true }, defaultColors: {} }; });
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    requests.push(url.href);
    if (url.origin !== base) return external(route, url);
    if (url.pathname.startsWith('/api/')) {
      const body = request.method() === 'POST' ? request.postDataJSON() : null;
      if (body) posts.push([url.pathname, body]);
      const answer = await api(url, body);
      if (answer === 'abort') return route.abort();
      if (answer === undefined) return route.fulfill({ status: 404, body: '' });
      if (!answer.status) return route.fulfill({ json: answer });
      return route.fulfill(answer.json ? { status: answer.status, json: answer.json }
        : { status: answer.status, contentType: answer.type ?? 'text/plain; charset=utf-8', body: answer.text });
    }
    let file = url.pathname.endsWith('/') ? url.pathname + 'index.html' : url.pathname;
    if (/^\/leaderboards\/[a-z0-9-]+\/index\.html$/.test(file)) file = '/leaderboards/board.html';
    file = join(root, decodeURIComponent(file));
    if (!existsSync(file)) return route.fulfill({ status: 404, body: '' });
    const body = readFileSync(file);
    return route.fulfill({ contentType: types[extname(file)] ?? 'application/octet-stream', body: file.endsWith('.html') ? html(body.toString()) : body });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(base + path, { waitUntil });
  return { page, requests, posts, errors, sent: path => posts.filter(([name]) => name === path).map(([, body]) => body) };
}

// ---------- Admin ----------

const users = [{ username: 'alex', password: 'x', permissions: '', plays: 3, coins: 20, email: '' }];
const overview = days => ({
  days, zone: 'UTC', since: 0, sessionsSince: null, previous: null, series: [], topByPlays: [], topByTime: [], topPlayers: [],
  totals: { players: days, accounts: 1, guests: 1, plays: days * 100, ms: 0, signups: 0, totalAccounts: 1 },
  heatmap: [...Array(7)].map(() => Array(24).fill(0)),
});
const games = days => ({ tools: [], slots: [], since: 0, sessionsSince: null, toolHoursSince: 0,
  games: [{ name: '**Slope**', windowPlays: days * 100, windowMs: 1, windowPlayers: 1, trendMs: [], trendPlays: [], sessions: 0 }] });
const admin = (t, api = () => undefined, options) => open(t, '/admin/', { ...options, api: async (url, body) => {
  const own = await api(url, body);
  if (own !== undefined) return own;
  const days = Number(url.searchParams.get('days'));
  switch (url.pathname) {
  case '/api/get-user': return { user: 'owner' };
  case '/api/admin-get-users': return { users };
  case '/api/admin-selfplay-optouts': return { optOuts: [] };
  case '/api/admin-insights-overview': return overview(days);
  case '/api/admin-insights-games': return games(days);
  case '/api/admin-insights-players': return { rows: [], total: 0 };
  }
} });
const message = page => page.locator('#admin-dialog.active #admin-dialog-message').innerText();

test('the username filter saves only lists that loaded', async t => {
  let answer = { status: 500, text: 'x' };
  const { page, sent } = await admin(t, (url, body) => {
    if (url.pathname !== '/api/admin-username-filter') return;
    return body ? { ...body, matches: [], rejected: [] } : answer;
  });
  await page.click('[data-tab=users]');
  const save = page.locator('#name-filter-form [type=submit]');
  for (answer of [{ status: 500, text: 'x' }, { status: 200, text: 'not json' }]) {
    await page.click('#name-filter summary');
    await page.getByText("The filter lists couldn't load.").waitFor();
    assert.equal(await save.isDisabled(), true);
    await page.click('#name-filter summary');
    await page.evaluate(() => { document.getElementById('name-filter-status').textContent = ''; });
  }
  answer = { blocked: ['bad'], allowed: ['good'], matches: [], rejected: [] };
  await page.click('#name-filter summary');
  await page.waitForFunction(() => document.getElementById('name-filter-blocked').value === 'bad');
  await page.fill('#name-filter-blocked', '');
  await save.click();
  await page.getByText('Saved.').waitFor();
  assert.deepEqual(sent('/api/admin-username-filter'), [{ blocked: [], allowed: ['good'] }]);
});

test('a broken game report only links to pages on this site', async t => {
  const report = { reason: 'Other', reporter: 'alex', created_at: 1, resolved_at: null, note: '' };
  const { page } = await admin(t, url => url.pathname === '/api/game-reports' ? { reports: [
    { ...report, id: 1, page_title: 'Slope', page_url: '/games/slope/' },
    { ...report, id: 2, page_title: 'Trap', page_url: 'https://other.test/x' },
    { ...report, id: 3, page_title: 'Odd', page_url: '//other.test/x' },
  ] } : undefined);
  await page.click('[data-tab=reports]');
  await page.locator('.report-item h3', { hasText: 'Odd' }).waitFor();
  assert.deepEqual(await page.locator('.report-item h3 a').allInnerTexts(), ['Slope']);
});

test('a double click updates coins once', async t => {
  const { page, sent } = await admin(t, async url => {
    if (url.pathname === '/api/add-coins') { await pause(300); return { success: true }; }
  });
  await page.click('[data-tab=users]');
  await page.click('.coins-btn[data-username=alex]');
  await page.fill('#coins-amount', '50');
  await page.dblclick('#manage-coins-form [type=submit]');
  assert.match(await message(page), /Coins updated/);
  assert.equal(sent('/api/add-coins').length, 1);
  assert.equal(await page.locator('#manage-coins-form [type=submit]').isDisabled(), false);
});

test('editing a user reports a rejected password or permission and can be saved again after a rename', async t => {
  let refuse = '/api/admin-reset-password';
  let name = 'alex';
  const { page, sent } = await admin(t, (url, body) => {
    if (url.pathname === '/api/admin-get-users') return { users: [{ ...users[0], username: name }] };
    if (url.pathname === '/api/admin-rename-user') { name = body.newUsername; return { username: name }; }
    if (url.pathname === refuse) return { status: 400, json: { error: 'Refused: ' + refuse } };
    if (body) return { success: true };
  });
  await page.click('[data-tab=users]');
  await page.click('.edit-user-btn[data-username=alex]');
  assert.equal(await page.locator('#edit-password').getAttribute('maxlength'), '100');
  await page.fill('#edit-new-username', 'alexis');
  await page.fill('#edit-password', 'secret');
  await page.selectOption('#edit-permissions', 'admin');
  await page.click('#edit-user-form [type=submit]');
  assert.equal(await message(page), 'Refused: /api/admin-reset-password');
  await page.click('#admin-dialog-ok');
  assert.equal(await page.locator('#edit-user-modal.active').count(), 1, 'the form stays open');
  refuse = '/api/admin-update-permissions';
  await page.check('#edit-test');
  await page.click('#edit-user-form [type=submit]');
  assert.equal(await message(page), 'Refused: /api/admin-update-permissions');
  await page.click('#admin-dialog-ok');
  refuse = null;
  await page.click('#edit-user-form [type=submit]');
  assert.match(await message(page), /"alexis" updated successfully/);
  assert.equal(sent('/api/admin-rename-user').length, 1);
  assert.deepEqual(sent('/api/admin-reset-password').map(body => body.username), ['alexis', 'alexis']);
});

test('zero starting coins stay zero, and Escape closes only the message on top of a form', async t => {
  const { page, sent } = await admin(t, url => url.pathname === '/api/admin-create-user' ? { status: 409, json: { error: 'User already exists' } } : undefined);
  await page.click('[data-tab=users]');
  await page.click('#create-user-btn');
  await page.fill('#new-username', 'zero');
  await page.fill('#new-password', 'abc');
  for (const coins of ['0', '']) {
    await page.fill('#new-coins', coins);
    await page.locator('#new-coins').press('Enter');
    assert.equal(await message(page), 'User already exists');
    await page.keyboard.press('Escape');
    assert.deepEqual(await page.locator('.modal.active').evaluateAll(list => list.map(modal => modal.id)), ['create-user-modal']);
    assert.equal(await page.evaluate(() => Boolean(document.activeElement.closest('#create-user-modal'))), true, 'focus returns to the form');
    assert.equal(await page.inputValue('#new-username'), 'zero');
  }
  assert.deepEqual(sent('/api/admin-create-user').map(body => body.coins), [0, 100]);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.modal.active').count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'create-user-btn');
});

test('a slow answer for another range does not replace the selected one', async t => {
  const { page } = await admin(t, async url => { if (url.searchParams.get('days') === '90') await pause(700); });
  await page.locator('#dashboard-body .in-stat').first().waitFor();
  const pick = async range => {
    await page.click(`#${range} [data-days="90"]`);
    await page.click(`#${range} [data-days="7"]`);
    await pause(1100);
  };
  await pick('dashboard-range');
  assert.match(await page.locator('#dashboard-body .in-stat').nth(1).innerText(), /\b700\b/);
  await page.click('[data-tab=stats]');
  await page.locator('#games-body .in-stat').first().waitFor();
  await pick('games-range');
  assert.match(await page.locator('#games-body .in-stat').nth(1).innerText(), /7d\s+700\b/i);
  assert.equal(await page.locator('.in-loading').count(), 0);
});

test('admin tables take their covers from the artwork bundle', async t => {
  const { page, requests } = await admin(t, url => url.pathname === '/api/artwork'
    ? { cdnPrefix: 'https://cdn.test/art/', game: { '**Slope**': 'slope.webp', Other: '/local.png' }, tool: {} } : undefined);
  await page.click('[data-tab=stats]');
  assert.equal(await page.locator('#games-body img.in-cover').first().getAttribute('src').catch(() => null)
    ?? requests.find(url => url.includes('slope.webp')), 'https://cdn.test/art/slope.webp');
  await page.click('[data-tab=analytics]');
  await pause(300);
  assert.equal(requests.filter(url => url.endsWith('/api/artwork')).length, 1);
  assert.equal(requests.filter(url => /game-artwork|catalog-imports/.test(url)).length, 0);
});

test('a leaderboard named by its game turns back on, and reloading every page asks in the site dialog', async t => {
  const boards = { flags: [], entries: null, disabled: ['tunnel-rush'],
    custom: [{ board: 'tunnel-rush', slug: 'tunnel-rush', title: 'Tunnel Rush', games: ['**Tunnel Rush**'], source: 'saves', players: 1, guests: 0, enabled: false, stats: [] }] };
  const { page, sent } = await admin(t, (url, body) => {
    if (url.pathname === '/api/leaderboards/admin') return body ? { ok: true } : boards;
    if (url.pathname === '/api/admin-site-controls') return { selfplayEnabled: true, selfplayDefaultOn: true, p2pEnabled: true };
  });
  // Opening the tab loads it a second time, which would clear a field filled before that.
  const first = await page.waitForSelector('[aria-label=Board]', { state: 'attached' });
  await page.click('[data-tab=leaderboards]');
  await page.waitForFunction(input => !input.isConnected, first);
  const toggle = page.getByRole('button', { name: 'Turn board on/off' });
  await page.getByLabel('Board', { exact: true }).fill('tunnel Rush');
  await toggle.click();
  await page.waitForFunction(() => document.querySelector('[aria-label=Board]').value === ''); // the tab reloaded
  assert.deepEqual(sent('/api/leaderboards/admin'), [{ action: 'toggle', board: 'tunnel-rush', enabled: true }]);
  await page.getByLabel('Board', { exact: true }).fill('nothing');
  await toggle.click();
  assert.match(await message(page), /No board matches "nothing"/);
  await page.click('#admin-dialog-ok');
  assert.equal(sent('/api/leaderboards/admin').length, 1);

  const native = [];
  page.on('dialog', dialog => { native.push(dialog.type()); dialog.dismiss(); });
  await page.click('[data-tab=announcements]');
  await page.click('#reload-all');
  assert.match(await message(page), /progress that hasn't saved yet/);
  await page.click('#admin-dialog-cancel');
  assert.equal(sent('/api/admin-site-controls').length, 0);
  await page.click('#reload-all');
  await page.click('#admin-dialog-ok');
  await page.getByText('Sent. Open pages reload').waitFor();
  assert.deepEqual(sent('/api/admin-site-controls'), [{ reload: true }]);
  assert.deepEqual(native, []);
});

// ---------- Leaderboards ----------

const board = names => ({
  title: 'Slope', summary: 's', art: null, games: [], dims: [], stats: [{ id: 'best', label: 'Best' }], stat: { id: 'best', label: 'Best', periods: true },
  period: 'all', selection: [], primary: 'best', total: names.length, progression: [], histogram: [],
  rows: names.map((name, i) => ({ name, rank: i + 1, value: 123456, spark: [[1e12, 1], [1.1e12, 4]] })),
});

test('a leaderboard that cannot load says so, and a later failure keeps the board', async t => {
  let answer = { status: 500, text: 'x' };
  const { page } = await open(t, '/leaderboards/slope/', { api: url => url.pathname.endsWith('/public/board') ? answer : undefined });
  await page.getByText("The board couldn't load. Try again in a bit.").waitFor();
  assert.equal(await page.locator('#lb-title').innerText(), 'Leaderboard unavailable');
  answer = board(['ann']);
  await page.reload();
  await page.locator('.lb-player').waitFor();
  assert.equal(await page.locator('#lb-title').innerText(), 'Slope');
  answer = { status: 500, text: 'x' };
  await page.click('[data-period=week]');
  await page.locator('#lb-rows-empty').getByText("The board couldn't load.").waitFor();
  assert.equal(await page.locator('#lb-title').innerText(), 'Slope');
});

test('the player card shows the player picked last', async t => {
  const { page } = await open(t, '/leaderboards/slope/', { api: async url => {
    if (url.pathname.endsWith('/public/board')) return board(['ann', 'bob']);
    if (!url.pathname.endsWith('/public/player')) return;
    const name = url.searchParams.get('name');
    if (name === 'ann') await pause(600);
    return { name, title: 'Slope', stats: [], charts: [], extras: [] };
  } });
  await page.locator('.lb-player[data-player=ann]').click();
  await page.keyboard.press('Escape');
  await page.locator('.lb-player[data-player=bob]').click();
  await pause(1000);
  assert.equal(await page.evaluate(() => location.hash), '#player=bob');
  assert.equal(await page.locator('#lb-profile .lb-profile-name').innerText(), 'bob');
});

test('long names and emails fit a phone', async t => {
  const phone = { viewport: { width: 360, height: 740 }, isMobile: true };
  const width = page => page.evaluate(() => document.documentElement.scrollWidth);
  const scores = await open(t, '/leaderboards/slope/', { ...phone, api: url => url.pathname.endsWith('/public/board') ? board(['aWideNameWithNoBreaksWWWWWWWWW', 'ann']) : undefined });
  await scores.page.locator('.lb-player').first().waitFor();
  assert.equal(await width(scores.page), 360);
  const row = await scores.page.locator('#lb-rows tr').evaluateAll(rows => rows.map(tr => tr.getBoundingClientRect().height));
  assert.ok(Math.abs(row[0] - row[1]) < 2, 'the long name stays on one line');
  const account = await open(t, '/account/', { ...phone, api: url => url.pathname === '/api/get-email' ? { email: 'a.very.long.address.' + 'x'.repeat(30) + '@example-school.org' } : undefined });
  await account.page.locator('#currentEmail').getByText('example-school').waitFor();
  assert.equal(await width(account.page), 360);
});

// ---------- Account ----------

test('account pages show the reason the server gives, and say when it is unreachable', async t => {
  const reason = "That username isn't allowed. Pick another.";
  const offline = "Couldn't reach the server. Try again.";
  const gateway = { status: 429, type: 'text/html', text: '<h1>Rate limited</h1>' };
  for (const [path, endpoint, prefix, fill] of [
    ['/account/', '/api/request-account-creation', 'Email was not sent. Error: ', async page => {
      await page.fill('#usernameCreate', 'bad');
      await page.fill('#emailCreate', 'a@example.com');
      await page.click('#createAccount');
      return page.locator('#createAlert');
    }],
    ['/account/create/?username=a&creationID=b', '/api/create-account', '', async page => {
      await page.fill('#password', 'secret');
      await page.fill('#passwordRepeat', 'secret');
      await page.click('#createAccount');
      return page.locator('#alertText');
    }],
    ['/account/reset/?username=a&resetID=b', '/api/reset-password', '', async page => {
      await page.fill('#password', 'secret');
      await page.fill('#passwordRepeat', 'secret');
      await page.click('#resetPassword');
      return page.locator('#alertText');
    }],
  ]) {
    let answer;
    const { page, errors } = await open(t, path, { api: url => url.pathname === endpoint ? answer : undefined });
    for (const [next, expected] of [
      [{ status: 400, text: reason }, prefix + reason], [{ status: 409, text: 'Taken.' }, prefix + 'Taken.'], ['abort', offline],
    ]) {
      answer = next;
      const alert = await fill(page);
      await page.waitForFunction(([id, text]) => document.getElementById(id).textContent === text, [await alert.getAttribute('id'), expected])
        .catch(async () => assert.equal(await alert.innerText(), expected, path));
    }
    answer = gateway;
    const alert = await fill(page);
    await pause(200);
    assert.doesNotMatch(await alert.innerText(), /<h1>|Couldn't reach/, 'a gateway page is not printed');
    assert.deepEqual(errors, [], path);
  }
});

// ---------- Home ----------

test('a dismissed game stays away when the player comes back and when more games load', async t => {
  const names = Array.from({ length: 80 }, (_, i) => 'Title ' + i);
  const link = name => '/games/' + name.replace(' ', '-').toLowerCase() + '/';
  const item = name => ({ name, url: link(name), kind: 'Game', reason: '', lane: 'popular' });
  const { page, sent } = await open(t, '/', {
    html: text => text.replace('<head>', '<head><meta name="webgfa-player" content="p1">'),
    api: url => {
      if (url.pathname === '/api/getGames') return { base: Object.fromEntries(names.map(name => [name, link(name)])) };
      if (url.pathname === '/api/getTools') return { base: {} };
      if (url.pathname === '/api/recommendation-event') return { status: 200, text: '' };
      if (url.pathname !== '/api/recommendations') return;
      const parts = url.searchParams.get('parts');
      // The second page repeats the first game, as the server can after a dismissal lowers its score.
      const grid = parts === 'resume' ? [] : parts === 'grid' ? [names[0], ...names.slice(40)] : names.slice(0, 40);
      return { favorites: [], discoveries: parts === 'resume' ? [item(names[0])] : [], grid: grid.map(item), search: [], played: [], gridTotal: 81 };
    },
  });
  const shown = () => page.locator('#discovery-list .feed-card, #personal-grid .feed-card').evaluateAll(cards => cards.map(card => card.dataset.name));
  await page.locator('#personal-grid .feed-card').first().waitFor();
  await page.locator('#personal-grid .card-feedback').first().click({ force: true });
  await page.waitForFunction(() => !document.querySelector('.feed-card[data-name="Title 0"]'));
  assert.equal(sent('/api/recommendation-event').filter(event => event.type === 'similar').length, 1);
  await page.goto(base + '/404.html');
  await page.goto(base + '/');
  await page.locator('#personal-grid .feed-card').first().waitFor();
  for (let i = 0; i < 5 && await page.locator('#more-feed').isVisible(); i++) {
    await page.locator('#more-feed').evaluate(button => button.click());
    await pause(300);
  }
  // Every other game, once each and in order.
  assert.deepEqual((await shown()).join(), names.slice(1).join());
});

test('after a refresh, later pages of the grid are asked for the same way as the first', async t => {
  const names = Array.from({ length: 120 }, (_, i) => 'Title ' + i);
  const link = name => '/games/' + name.replace(' ', '-').toLowerCase() + '/';
  const item = name => ({ name, url: link(name), kind: 'Game', reason: '', lane: 'popular' });
  const { page, requests } = await open(t, '/', {
    html: text => text.replace('<head>', '<head><meta name="webgfa-player" content="p1">'),
    api: url => {
      if (url.pathname === '/api/getGames') return { base: Object.fromEntries(names.map(name => [name, link(name)])) };
      if (url.pathname === '/api/getTools') return { base: {} };
      if (url.pathname === '/api/recommendation-event') return { status: 200, text: '' };
      if (url.pathname !== '/api/recommendations') return;
      const parts = url.searchParams.get('parts');
      const grid = parts === 'resume' ? [] : parts === 'grid' ? names.slice(82) : names.slice(2, 82);
      return { favorites: [], discoveries: parts === 'grid' ? [] : names.slice(0, 2).map(item), grid: grid.map(item), search: [], played: [], gridTotal: 118 };
    },
  });
  await page.locator('#personal-grid .feed-card').first().waitFor();
  await page.locator('#refresh-feed').click();
  const feeds = () => requests.map(url => new URL(url)).filter(url => url.pathname === '/api/recommendations').map(url => url.searchParams);
  for (let i = 0; i < 40 && feeds().length < 2; i++) await pause(50);
  await page.waitForFunction(() => !document.querySelector('#refresh-feed').disabled);
  await page.goto(base + '/404.html');
  await page.goto(base + '/');
  await page.locator('#personal-grid .feed-card').first().waitFor();
  const slice = () => feeds().find(params => params.get('parts') === 'grid');
  for (let i = 0; i < 40 && !slice(); i++) {
    await page.locator('#more-feed').evaluate(button => button.click());
    await pause(50);
  }
  const refreshed = feeds().find(params => params.has('avoid') && !params.has('parts'));
  assert.deepEqual(refreshed.getAll('avoid'), ['Title 0', 'Title 1']);
  assert.equal(slice().get('seed'), refreshed.get('seed'));
  assert.deepEqual(slice().getAll('avoid'), ['Title 0', 'Title 1']);
  // Coming back can fill a played discovery's place, which must not bring back a game that was refreshed away.
  const resumed = feeds().filter(params => params.get('parts') === 'resume');
  assert.ok(resumed.length);
  for (const params of resumed) assert.deepEqual(params.getAll('avoid'), ['Title 0', 'Title 1']);
});

// ---------- Settings ----------

test('settings work while the color picker host stalls, and icons wait for the list', async t => {
  const stalled = [];
  // The server adds the panic key script to every page.
  const html = text => text.replace('<head>', '<head><script src="/assets/js/panic-key.js"></script>');
  const { page, requests } = await open(t, '/settings/', { waitUntil: 'commit', html, external: (route, url) => { if (/pickr/.test(url.pathname)) stalled.push(route); else route.abort(); } });
  await page.locator('#panic-set').click();
  await page.getByText('Press the key or combo you want.').waitFor();
  assert.equal(await page.locator('#cus-toggleMenu').isDisabled(), true);
  assert.equal(stalled.length, 2);
  for (const route of stalled) assert.match(route.request().url(), /@simonwep\/pickr@1\.10\.3\//);
  const icons = () => new Set(requests.filter(url => url.includes('/assets/media/images/icons/'))).size;
  assert.ok(icons() <= 1, `${icons()} cloak icons loaded with the list closed`);
  await page.keyboard.press('Escape');
  await page.click('.cloak-select .wg-select__trigger');
  await pause(400);
  assert.ok(icons() > 3, 'opening the list loads them');
  for (const route of stalled) await route.abort();
  await page.getByText('Color customization unavailable').waitFor();
});

test('the color picker turns on when its script loads', async t => {
  const { page } = await open(t, '/settings/', { external: (route, url) => url.pathname.endsWith('.js') && /pickr/.test(url.pathname)
    ? route.fulfill({ contentType: 'text/javascript', body: 'window.Pickr = { create: options => ({ options, on() {}, setColor() {} }) };' })
    : route.fulfill({ contentType: 'text/css', body: '.pickr-css { color: red }' }) });
  await page.click('#cus-toggleMenu');
  assert.equal(await page.locator('#cus-menu').isVisible(), true);
  await page.waitForFunction(() => document.querySelector('link[href*="pickr"]').rel === 'stylesheet');
});

// ---------- Tools ----------

test('the soundboard downloads a sound when its named button is pressed', async t => {
  const { page, requests } = await open(t, '/tools/soundboard/');
  await page.locator('.small-button').first().waitFor();
  await pause(500);
  const sounds = () => new Set(requests.filter(url => url.endsWith('.mp3')).map(url => new URL(url).pathname));
  assert.equal(sounds().size, 0);
  const { sounds: list } = JSON.parse(readFileSync(join(root, 'tools/soundboard/sounds.json')));
  assert.deepEqual(list.filter(sound => !existsSync(join(root, 'tools/soundboard', sound.mp3))), []);
  await page.getByRole('button', { name: 'Play ' + list[0].name, exact: true }).click();
  await page.waitForFunction(() => Object.values(audioElements)[0].readyState > 0);
  assert.deepEqual([...sounds()], ['/tools/soundboard/' + list[0].mp3]);
  assert.equal(await page.locator('.small-button:not([aria-label])').count(), 0);
});

test('saving a second playlist waits for the first instead of stopping it', async t => {
  const playlist = id => ({ type: 'playlist', id, name: id, subtitle: '', art: '', total: 6,
    tracks: [1, 2, 3, 4, 5, 6].map(i => ({ key: `sp:${id}${i}`, spotifyId: id + i, title: id + i, artists: ['z'], duration: 100 })) });
  const { page, sent } = await open(t, '/tools/spotify/', { api: async url => {
    if (url.pathname === '/api/spotify/link') return playlist(url.searchParams.get('url').split('/').pop());
    if (url.pathname === '/api/spotify/prepare') { await pause(500); return { status: 500, json: { error: 'x' } }; }
  } });
  const show = async id => {
    await page.fill('#search', 'https://open.spotify.com/playlist/' + id);
    await page.click('#search-form [type=submit]');
    await page.waitForFunction(name => document.getElementById('collection-name').textContent === name, id);
  };
  const save = page.locator('#collection-save');
  await show('AAA');
  await save.click();
  await page.getByText('Stop saving').waitFor();
  await show('BBB');
  assert.equal(await save.isDisabled(), true);
  assert.equal(await page.locator('#collection-progress').innerText(), 'Another playlist is saving right now');
  await page.waitForFunction(() => !document.getElementById('collection-save').disabled);
  const songs = () => new Set(sent('/api/spotify/prepare').map(body => body.spotifyId));
  assert.equal([...songs()].filter(id => id.startsWith('AAA')).length, 6, 'the first playlist finished');
  await save.click();
  for (let i = 0; i < 50 && songs().size < 12; i++) await pause(100);
  assert.equal([...songs()].filter(id => id.startsWith('BBB')).length, 6);
});

test('the Save Data Manager says why a game was not deleted from the account', async t => {
  let answer;
  const { page, sent } = await open(t, '/tools/fileSave/', { api: url => {
    if (url.pathname === '/api/getGames') return { base: { Slope: '/games/slope/' } };
    if (url.pathname === '/api/get-user') return { user: 'member' };
    if (url.pathname === '/api/saves/delete') return answer;
    if (url.pathname === '/api/saves') return {
      user: 'member', states: [], owners: {}, usage: { used: 10, limit: 40 * 1024 * 1024 },
      games: [{ game: 'Slope', hash: 'x', size: 10, updatedAt: 1, uploadedAt: 1, source: { site: '', device: '' } }],
    };
  } });
  await page.locator('.sm-card__open').click();
  for (const [reply, text] of [
    [{ deleted: [], kept: ['Slope'] }, "Couldn't delete Slope. Your account has no room to keep a copy, so delete some save states first."],
    [{ deleted: [], kept: [] }, 'That save was already gone from your account.'],
    // site.js swaps a letter or two in the word "game".
    [{ deleted: ['Slope'], kept: [] }, /^Deleted 1 \S+ from your account\.$/],
  ]) {
    answer = reply;
    const before = sent('/api/saves/delete').length;
    await page.locator('#details').getByRole('button', { name: 'Delete from account' }).click();
    await page.locator('#confirm-action').click();
    for (let i = 0; i < 60 && (sent('/api/saves/delete').length === before || /Deleting/.test(await page.locator('#status').textContent())); i++) await pause(50);
    const status = await page.locator('#status').textContent();
    if (typeof text === 'string') assert.equal(status, text);
    else assert.match(status, text);
    await page.waitForFunction(() => ![...document.querySelectorAll('#details button')].find(button => button.textContent === 'Delete from account')?.disabled);
  }
});

test('the Save Data Manager names the games the account had no room for', async t => {
  const results = { Slope: { status: 'full' }, Cartridge: { status: 'full' }, Tetris: { status: 'saved' } };
  const { page, sent } = await open(t, '/tools/fileSave/', { api: (url, body) => {
    if (url.pathname === '/api/getGames') return { base: {} };
    if (url.pathname === '/api/get-user') return { user: 'member' };
    if (url.pathname === '/api/saves/upload') return { results: Object.fromEntries(body.games.map(({ game }) => [game, results[game]])), full: true, usage: { used: 10, limit: 40 * 1024 * 1024 } };
    if (url.pathname === '/api/saves') return {
      user: 'member', states: [], owners: {}, usage: { used: 10, limit: 40 * 1024 * 1024 },
      games: [{ game: 'Slope', hash: 'x', size: 10, updatedAt: Date.now() + 1e6, uploadedAt: 1, source: { site: '', device: '' } }],
    };
  } });
  await page.evaluate(async () => {
    const engine = await import('/assets/js/save-engine.js');
    for (const game of ['Slope', 'Cartridge', 'Tetris']) await engine.applyGame(game, { localStorage: { ['key' + game]: '1' }, cookies: {}, databases: [] }, { from: 'file', source: null, label: 'x' }, null);
  });
  await page.reload();
  const status = page.locator('#status');
  const upload = async games => {
    for (const box of await page.locator('.sm-card__check').all()) await box.setChecked(games.includes(await box.getAttribute('value')));
    await page.locator('#bulk-actions').getByRole('button', { name: 'Upload to account' }).click();
    if (games.includes('Slope')) await page.locator('#confirm-action').click();
    await status.getByText('no room').waitFor();
    return status.textContent();
  };
  await page.locator('.sm-card__check[value="Tetris"]').waitFor();
  // site.js swaps letters in the word "game".
  const what = / Delete some save states or another \S+ account save first\.$/;
  let text = await upload(['Slope', 'Cartridge', 'Tetris']);
  assert.match(text, /^Uploaded 1 \S+\. Your account has no room to keep the old copy of Slope, so nothing was replaced there\. Your account has no room for Cartridge\. Delete/);
  assert.match(text, what);
  assert.deepEqual(sent('/api/saves/upload')[0].games.map(({ game, force }) => [game, Boolean(force)]).sort(), [['Cartridge', false], ['Slope', true], ['Tetris', false]]);
  await page.reload();
  await page.locator('.sm-card__check[value="Slope"]').waitFor();
  text = await upload(['Slope']);
  assert.match(text, /^Your account has no room to keep the old copy of Slope, so nothing was replaced there\. Delete/);
  assert.match(text, what);
});

test('the Save Data Manager names account copies it could not load or export', async t => {
  const data = { localStorage: { best: '1' }, cookies: {}, databases: [] };
  const copies = { Slope: { data, updatedAt: 1, source: null } };
  const { page, sent } = await open(t, '/tools/fileSave/', { api: url => {
    if (url.pathname === '/api/getGames') return { base: {} };
    if (url.pathname === '/api/get-user') return { user: 'member' };
    if (url.pathname === '/api/saves/download') return { games: copies };
    if (url.pathname === '/api/saves') return {
      user: 'member', states: [], owners: {}, usage: { used: 10, limit: 40 * 1024 * 1024 },
      games: ['Slope', 'Cartridge'].map(game => ({ game, hash: 'x' + game, size: 10, updatedAt: 1, uploadedAt: 1, source: { site: '', device: '' } })),
    };
  } });
  const downloads = [];
  page.on('download', download => downloads.push(download.suggestedFilename()));
  const status = page.locator('#status');
  const press = async name => page.locator('#bulk-actions').getByRole('button', { name }).click();
  await page.locator('.sm-card__check').nth(1).waitFor();
  await page.locator('#select-all').check();
  await press('Export as a file');
  await status.getByText("The account copy of Cartridge was gone or had no progress in it, so it isn't in the file.").waitFor();
  await pause(300);
  assert.equal(downloads.length, 1);
  assert.match(downloads[0], /^slope-save-/);
  await press('Download to this device');
  await status.getByText("The account copy of Cartridge was gone or had no progress in it, so it wasn't loaded.").waitFor();
  assert.match(await status.textContent(), /^Loaded 1 /);
  assert.equal(await page.evaluate(() => localStorage.getItem('best')), '1');
  // Nothing to write: no file.
  delete copies.Slope;
  await page.locator('#select-all').uncheck();
  await page.locator('.sm-card__check[value="Cartridge"]').check();
  await press('Export as a file');
  await status.getByText("so it isn't in the file.").waitFor();
  assert.doesNotMatch(await status.textContent(), /Exported/);
  await pause(300);
  assert.equal(downloads.length, 1);
  assert.ok(sent('/api/saves/download').every(body => body.user === 'member'));
});

test('the Save Data Manager leaves an open dialog and the focused checkbox alone', async t => {
  const { page } = await open(t, '/tools/fileSave/', { api: url => url.pathname === '/api/getGames' ? { base: {} } : url.pathname === '/api/get-user' ? { user: 'guest' } : undefined });
  await page.evaluate(() => localStorage.setItem('someGameKey', '123'));
  await page.reload();
  await page.locator('.sm-card__open').first().click();
  const name = page.locator('.sm-state-form input');
  await name.fill('before boss fight');
  // Something changes meanwhile, and the page would refresh.
  await page.evaluate(() => { localStorage.setItem('otherGameKey', '45'); dispatchEvent(new Event('focus')); });
  await pause(1000);
  assert.equal(await name.inputValue(), 'before boss fight');
  assert.equal(await name.evaluate(input => input === document.activeElement), true);
  // The game saves in another tab while the dialog stays open. The buttons use that newer save.
  const other = await page.context().newPage();
  await other.goto(base + '/404.html');
  await other.evaluate(() => localStorage.setItem('someGameKey', '999'));
  await other.close();
  await page.evaluate(() => dispatchEvent(new Event('focus')));
  await pause(1500);
  assert.equal(await name.inputValue(), 'before boss fight');
  // An action still updates the open dialog.
  await page.getByRole('button', { name: 'Save a state' }).click();
  await page.locator('.sm-states b').getByText('before boss fight').waitFor();
  const saved = await page.evaluate(() => new Promise(done => {
    const request = indexedDB.open('webgfa-save-states');
    request.onsuccess = () => {
      const all = request.result.transaction('states').objectStore('states').getAll();
      all.onsuccess = () => { request.result.close(); done(all.result.map(state => state.data.localStorage)); };
    };
  }));
  assert.equal(saved.length, 1);
  assert.equal(Object.assign({}, ...saved).someGameKey, '999');
  await page.keyboard.press('Escape');
  await page.locator('#details').getByText("What's in this save").waitFor({ state: 'hidden' });
  const box = page.locator('.sm-card__check').first();
  await box.focus();
  await page.keyboard.press('Space');
  assert.equal(await page.evaluate(() => document.activeElement.className), 'tl-check sm-card__check');
  assert.equal(await box.isChecked(), true);
  await page.keyboard.press('Space');
  assert.equal(await box.isChecked(), false);
});

const saveManager = (t, { user = 'guest', api = () => undefined, catalog = {} } = {}) => open(t, '/tools/fileSave/', { api: async (url, body) =>
  url.pathname === '/api/getGames' ? { base: catalog } : url.pathname === '/api/get-user' ? { user } : api(url, body) });
const localStates = page => page.evaluate(() => new Promise(done => {
  const request = indexedDB.open('webgfa-save-states');
  request.onsuccess = () => {
    const all = request.result.transaction('states').objectStore('states').getAll();
    all.onsuccess = () => { request.result.close(); done(all.result.map(({ name, data }) => [name, data.localStorage])); };
  };
}));

test('Enter in the rename box of the Save Data Manager renames, and Enter on a delete question cancels', async t => {
  const { page } = await saveManager(t);
  await page.evaluate(() => localStorage.setItem('someGameKey', '123'));
  await page.reload();
  await page.locator('.sm-card__open').first().click();
  await page.locator('.sm-state-form input').fill('first');
  await page.getByRole('button', { name: 'Save a state' }).click();
  await page.locator('.sm-states b').getByText('first').waitFor();
  const states = page.locator('.sm-states');
  await states.getByRole('button', { name: 'Rename' }).click();
  await page.locator('#confirm-input').fill('second');
  await page.keyboard.press('Enter');
  await page.locator('.sm-states b').getByText('second').waitFor();
  for (const leave of [() => page.keyboard.press('Enter'), () => page.keyboard.press('Escape'), () => page.locator('#confirm').getByRole('button', { name: 'Cancel' }).click()]) {
    await states.getByRole('button', { name: 'Delete' }).click();
    assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Cancel');
    await leave();
    await page.locator('#confirm').waitFor({ state: 'hidden' });
    await pause(200);
    assert.equal((await localStates(page)).length, 1);
  }
});

test('the open game in the Save Data Manager shows errors, and pieces can move to a name with a space at the end', async t => {
  const { page } = await saveManager(t, { catalog: { 'Run 3 ': '/games/run-3/', Slope: '/games/slope/' } });
  await page.evaluate(() => localStorage.setItem('someGameKey', '123'));
  await page.reload();
  await page.locator('.sm-card__open').first().click();
  const status = page.locator('#details .sm-status'), name = page.locator('.sm-unit input').first(), move = page.locator('.sm-unit button').first();
  for (const typed of ['slope', '']) {
    await page.evaluate(() => { document.querySelector('#details .sm-status').textContent = ''; });
    await name.fill(typed);
    await move.click();
    assert.match(await status.textContent(), /^Pick a \S+ from the list\.$/); // site.js swaps letters in "game" and the site's name
    assert.match(await status.getAttribute('class'), /sm-error/);
  }
  await page.locator('#import-file').setInputFiles({ name: 'x.json', mimeType: 'application/json', buffer: Buffer.from('nope') });
  await status.getByText(/^That file isn't a \S+ save file\.$/).waitFor();
  await name.fill('Run 3 ');
  await move.click();
  await page.waitForFunction(() => Object.values(JSON.parse(localStorage.getItem(Object.keys(localStorage).find(key => localStorage[key].includes('"owners"')))).owners)
    .some(owner => owner.game === 'Run 3 ' && owner.how === 'manual'));
});

test('the Save Data Manager rests while its tab is hidden and catches up once when it is shown', async t => {
  const { page, requests } = await saveManager(t);
  await page.locator('#empty').waitFor();
  await pause(1500);
  const show = visible => page.evaluate(visible => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => !visible });
    document.dispatchEvent(new Event('visibilitychange'));
  }, visible);
  const checks = () => requests.filter(url => url.endsWith('/api/get-user')).length;
  // One that was already planned doesn't run either.
  await page.evaluate(() => dispatchEvent(new Event('focus')));
  await show(false);
  const before = checks();
  for (let i = 0; i < 3; i++) { await page.evaluate(() => dispatchEvent(new StorageEvent('storage', { key: 'x' }))); await pause(700); }
  assert.equal(checks(), before);
  await page.evaluate(() => localStorage.setItem('someGameKey', '123'));
  await show(true);
  await page.evaluate(() => dispatchEvent(new Event('focus')));
  await page.locator('.sm-card').waitFor();
  assert.equal(checks(), before + 1);
});

test('without the account, the Save Data Manager restores and deletes the states on this device and does not guess what the account has', async t => {
  const { page, requests } = await saveManager(t, { user: 'member', api: url => url.pathname === '/api/saves' ? { status: 500, json: { error: 'down' } } : undefined });
  await page.evaluate(() => localStorage.setItem('someGameKey', '123'));
  await page.reload();
  const card = page.locator('.sm-card').first();
  await card.getByText("In your account: couldn't check").waitFor();
  assert.equal(await card.locator('.sm-badge').textContent(), 'On this device');
  await page.evaluate(async () => {
    const engine = await import('/assets/js/save-engine.js');
    const game = document.querySelector('.sm-card__check').value;
    await engine.createState({ user: null, game, name: 'Before boss', data: { localStorage: { someGameKey: '1' }, cookies: {}, databases: [] } });
  });
  await page.reload();
  await page.locator('.sm-card__open').first().click();
  const state = page.locator('.sm-states li', { has: page.getByText('Before boss', { exact: true }) });
  await state.getByRole('button', { name: 'Restore' }).click();
  await page.locator('#confirm-action').click();
  await page.locator('#status').getByText('Restored "Before boss"').waitFor({ state: 'attached' });
  assert.equal(await page.evaluate(() => localStorage.getItem('someGameKey')), '1');
  assert.deepEqual((await localStates(page)).map(([, data]) => data.someGameKey).sort(), ['1', '123'], 'what it replaced is kept here');
  await state.getByRole('button', { name: 'Delete' }).click();
  await page.locator('#confirm-action').click();
  await state.waitFor({ state: 'detached' });
  assert.equal(requests.filter(url => /\/api\/saves\/state/.test(url)).length, 0);
});

test('the sign-in notes stay away while the page they send people to loads', async t => {
  for (const [tool, note, refused] of [['instagram', 'oauth-note', 'https://www.facebook.com/oidc/'], ['netflix', 'password-note', 'https://www.netflix.com/login']]) {
    const { page } = await open(t, `/tools/${tool}/`, { html: text => text.replace('<script src="/assets/js/scramjet-app.js"></script>', '<script>window.scramjetApp = () => {}</script>') });
    const load = (name, body) => page.evaluate(([tool, name, body]) => new Promise(done => {
      let frame = document.getElementById(tool + '-frame');
      if (!frame) { frame = document.createElement('iframe'); frame.id = tool + '-frame'; document.body.append(frame); }
      frame.onload = () => { frame.contentWindow.history.replaceState(null, '', '/scramjet/go/' + name); frame.contentDocument.body.textContent = body; done(); };
      frame.src = '/404.html?' + Math.random();
    }), [tool, name, body]);
    const shown = page.locator('#' + note);
    await load(refused, 'Something went wrong');
    await shown.waitFor({ state: 'attached' });
    await page.waitForFunction(note => !document.getElementById(note).hidden, note);
    // scramjet-app.js hides the note and starts loading the sign-in page, which takes a while.
    await page.evaluate(note => { document.getElementById(note + '-back').click(); document.getElementById(note).hidden = true; }, note);
    await pause(3200);
    assert.equal(await page.evaluate(note => document.getElementById(note).hidden, note), true, tool);
    await load(refused, 'Something went wrong');
    await page.waitForFunction(note => !document.getElementById(note).hidden, note);
  }
});

test('the Soundboard app opens the Soundboard', () => {
  const { start_url: start } = JSON.parse(readFileSync(join(root, 'tools/soundboard/manifest.json')));
  assert.equal(new URL(start, base + '/tools/soundboard/manifest.json').pathname, '/tools/soundboard/');
});
