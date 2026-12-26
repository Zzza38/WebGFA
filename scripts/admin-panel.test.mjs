// node --import tsx --test scripts/admin-panel.test.mjs (set CHROME to use an existing Chromium install)
// The admin panel's dialogs, forms and tables, served from static/ with stubbed API answers.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { chromium } from 'playwright';

const root = resolve(import.meta.dirname, '../static');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
const pause = ms => new Promise(done => setTimeout(done, ms));
let browser;
before(async () => { browser = await chromium.launch({ executablePath: process.env.CHROME || undefined }); });
after(() => browser?.close());

const heatmap = [...Array(7)].map(() => Array(24).fill(0));
const totals = { players: 1, accounts: 1, guests: 0, plays: 1, ms: 1, signups: 0, totalAccounts: 1 };
const user = (username, extra) => ({ username, password: 'secret', permissions: '', email: '', coins: 5, plays: 1, ...extra });
const game = extra => ({ name: 'Slope', url: '/games/slope/', inCatalog: true, days: 30, zone: 'UTC', since: 0, sessionsSince: null,
  totals: { players: 1, plays: 1, ms: 1, last: 1, allTime: 1, monthly: 1, weekly: 1 }, sessions: { count: 0, avgMs: null, medianMs: null },
  series: [], topPlayers: [], recent: [], alsoPlayed: [], heatmap, ...extra });
const controls = { selfplayEnabled: true, selfplayDefaultOn: true, p2pEnabled: true };

// api maps a path to an answer, or to a function (url, body) that returns one. An answer is JSON, or { status, json }.
async function open(t, api = {}, { hash = '', ...options } = {}) {
  const context = await browser.newContext({ timezoneId: 'UTC', locale: 'en-US', viewport: { width: 1200, height: 900 }, serviceWorkers: 'block', ...options });
  t.after(() => context.close());
  const requests = [];
  const answers = {
    '/api/get-user': { user: 'owner' },
    '/api/admin-get-users': { users: [user('alex'), user('bob')] },
    '/api/admin-selfplay-optouts': { optOuts: [] },
    '/api/admin-insights-overview': { days: 30, zone: 'UTC', since: 0, sessionsSince: null, previous: null, series: [], topByPlays: [], topByTime: [], topPlayers: [], totals, heatmap },
    '/api/admin-insights-players': { rows: [], total: 0 },
    '/api/admin-insights-games': { tools: [], slots: [], since: 0, sessionsSince: null, toolHoursSince: 0, games: [] },
    '/api/admin-site-controls': controls,
    '/api/admin-announcements': { announcements: [] },
    '/api/game-reports': { reports: [] },
    '/api/leaderboards/admin': { flags: [], entries: null, disabled: [], custom: [] },
    ...api,
  };
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/')) {
      const body = request.method() === 'POST' ? request.postDataJSON() : null;
      requests.push([url.pathname, body]);
      const known = answers[url.pathname];
      const answer = typeof known === 'function' ? await known(url, body) : known;
      const { status, json } = answer?.status ? answer : { status: answer ? 200 : 404, json: answer ?? {} };
      return route.fulfill({ status, json }).catch(() => {}); // a page that already closed or gave up
    }
    const file = join(root, url.pathname.endsWith('/') ? url.pathname + 'index.html' : url.pathname);
    if (!existsSync(file)) return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ contentType: types[extname(file)] ?? 'application/octet-stream', body: readFileSync(file) });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  await page.goto('https://site.test/admin/' + hash);
  const tab = name => page.click(`[data-tab=${name}]`);
  return { page, tab, requests, sent: path => requests.filter(([name]) => name === path).map(([, body]) => body) };
}
const message = page => page.locator('#admin-dialog.active #admin-dialog-message').innerText();
const names = page => page.locator('#users-tbody .in-user').allTextContents();

test('OK on a message that arrives over a question does not confirm the question', async t => {
  let exported;
  const { page, tab, sent } = await open(t, {
    '/api/admin-export-database': () => new Promise(done => { exported = () => done({ users: {} }); }),
    '/api/admin-delete-user': { success: true },
  });
  await tab('system');
  await page.click('#export-db-btn');
  await tab('users');
  await page.click('.delete-user-btn[data-username=bob]');
  await page.getByText('Delete bob?').waitFor();
  exported();
  await page.getByText('Database exported successfully!').waitFor();
  await page.click('#admin-dialog-ok');
  assert.equal(await page.locator('.modal.active').count(), 0);
  await pause(100);
  assert.deepEqual(sent('/api/admin-delete-user'), []);
  await page.click('.delete-user-btn[data-username=bob]');
  await page.click('#admin-dialog-ok');
  await page.getByText('User "bob" deleted successfully!').waitFor();
  assert.deepEqual(sent('/api/admin-delete-user'), [{ username: 'bob' }]);
});

test('editing a user only sends what changed', async t => {
  const list = [user('vic', { permissions: 'admin,helper', email: 'old@site.test' })];
  const { page, tab, sent } = await open(t, {
    '/api/admin-get-users': () => ({ users: list }),
    '/api/admin-update-email': (_, { email }) => { list[0].email = email; return { success: true }; },
    '/api/admin-update-permissions': { success: true }, '/api/admin-require-rename': { success: true },
  });
  const save = async change => {
    await page.click('.edit-user-btn');
    await change();
    await page.click('#edit-user-form [type=submit]');
    await page.getByText('updated successfully').waitFor();
    await page.click('#admin-dialog-ok');
  };
  await tab('users');
  // Someone else takes the admin role away while this list is on screen.
  await page.locator('.edit-user-btn').waitFor();
  list[0] = { ...list[0], permissions: 'helper' };
  await save(() => page.fill('#edit-email', 'new@site.test'));
  assert.deepEqual(sent('/api/admin-update-email'), [{ username: 'vic', email: 'new@site.test' }]);
  assert.deepEqual(sent('/api/admin-update-permissions'), []);
  assert.deepEqual(sent('/api/admin-require-rename'), []);
  await save(() => page.selectOption('#edit-permissions', 'admin'));
  await save(() => page.check('#edit-test'));
  assert.deepEqual(sent('/api/admin-update-permissions').map(body => body.permissions), ['admin,helper', 'helper,test']);
  assert.equal(sent('/api/admin-update-email').length, 1);
  // The same while the form is open.
  list[0] = { ...list[0], permissions: 'admin,helper' };
  await tab('dashboard');
  await tab('users');
  await page.locator('.badge-admin').waitFor();
  await save(async () => {
    list[0] = { ...list[0], permissions: 'helper' };
    await page.check('#edit-test');
  });
  assert.equal(sent('/api/admin-update-permissions').at(-1).permissions, 'helper,test');
});

test('the Users list loads each time its tab opens, and an older answer does not replace a newer one', async t => {
  let defaultOn = true, hold;
  const { page, tab, sent } = await open(t, {
    '/api/admin-selfplay-optouts': () => ({ optOuts: [], optIns: [], defaultOn }),
    '/api/admin-get-users': async () => { const answer = { users: [user(defaultOn ? 'before' : 'after')] }; if (hold) await hold; return answer; },
  });
  await page.locator('#dashboard-body .in-stats').waitFor();
  assert.equal(sent('/api/admin-get-users').length, 0);
  await tab('users');
  await page.locator('.selfplay-toggle').waitFor();
  assert.equal(await page.isChecked('.selfplay-toggle'), true);
  let release;
  hold = new Promise(done => { release = done; });
  await tab('users');
  await pause(100);
  hold = null;
  defaultOn = false;
  await tab('announcements');
  await tab('users');
  await page.locator('.in-user', { hasText: 'after' }).waitFor();
  release();
  await pause(150);
  assert.deepEqual(await names(page), ['after']);
  assert.equal(await page.isChecked('.selfplay-toggle'), false);
  assert.equal(sent('/api/admin-get-users').length, 3);
});

test('a self-play change made while the Users list loads again is not undone by that list', async t => {
  let off = false, cores = null, hold;
  const optOuts = () => ({ optOuts: off ? [{ username: 'alex' }] : [], cores: cores ? [{ username: 'alex', cores }] : [] });
  const { page, tab } = await open(t, {
    '/api/admin-get-users': { users: [user('alex')] },
    '/api/admin-selfplay-optouts': async () => { const answer = optOuts(); if (hold) await hold; return answer; },
    '/api/admin-selfplay-optout': (_, { optedOut }) => { off = optedOut; return optOuts(); },
    '/api/admin-selfplay-cores': (_, body) => { cores = body.cores; return optOuts(); },
  });
  await tab('users');
  await page.locator('.selfplay-toggle').waitFor();
  for (const change of [() => page.uncheck('.selfplay-toggle'), () => page.selectOption('.selfplay-cores', '4')]) {
    let release;
    hold = new Promise(done => { release = done; });
    await tab('users');
    await pause(100);
    hold = null;
    await change();
    await page.waitForFunction(() => !document.querySelector('.selfplay-toggle').disabled);
    release();
    await pause(200);
    assert.deepEqual([await page.isChecked('.selfplay-toggle'), await page.inputValue('.selfplay-cores')], [!off, cores ? String(cores) : '']);
  }
  assert.deepEqual([off, cores], [true, 4]);
});

test('a new name required by a rename can be taken back after a later step fails', async t => {
  const list = [user('alex', { renameRequired: false })];
  const { page, tab, sent } = await open(t, {
    '/api/admin-get-users': () => ({ users: list }),
    '/api/admin-rename-user': (_, { newUsername, requireNewName }) => {
      list[0] = { ...list[0], username: newUsername, renameRequired: requireNewName };
      return { success: true, username: newUsername, renameRequired: requireNewName };
    },
    '/api/admin-require-rename': (_, { required }) => {
      if (required) return { status: 502, json: {} };
      list[0].renameRequired = required;
      return { success: true };
    },
    '/api/admin-reset-password': { status: 400, json: { error: 'Refused.' } },
  });
  await tab('users');
  await page.click('.edit-user-btn');
  await page.fill('#edit-new-username', 'alexis');
  await page.check('#edit-rename-required');
  await page.fill('#edit-password', 'secret');
  await page.click('#edit-user-form [type=submit]');
  await page.locator('#admin-dialog.active').waitFor();
  await page.click('#admin-dialog-ok');
  await page.uncheck('#edit-rename-required');
  await page.fill('#edit-password', '');
  await page.click('#edit-user-form [type=submit]');
  assert.match(await message(page), /"alexis" updated successfully/);
  assert.equal(list[0].renameRequired, false);
  assert.deepEqual(sent('/api/admin-require-rename'), [{ username: 'alexis', required: false }]);
});

test('the Users search waits for a pause in typing and ignores spaces around the text', async t => {
  const { page, tab } = await open(t, { '/api/admin-get-users': { users: [user('p1'), user('p12'), user('p123')] } });
  await tab('users');
  await page.locator('.in-user').first().waitFor();
  await page.evaluate(() => {
    window.redraws = 0;
    new MutationObserver(() => { window.redraws++; }).observe(document.getElementById('users-tbody'), { childList: true });
  });
  await page.locator('#user-search').pressSequentially('p12 ', { delay: 20 });
  await page.waitForFunction(() => document.querySelectorAll('#users-tbody .in-user').length === 2);
  assert.deepEqual(await names(page), ['p12', 'p123']);
  assert.equal(await page.evaluate(() => window.redraws), 1);
});

test('letting go outside a form after selecting text keeps it open', async t => {
  const { page, tab } = await open(t);
  await tab('users');
  await page.click('.edit-user-btn[data-username=alex]');
  await page.fill('#edit-email', 'typed@site.test');
  const box = await page.locator('#edit-email').boundingBox();
  await page.mouse.move(box.x + 60, box.y + 10);
  await page.mouse.down();
  await page.mouse.move(20, box.y + 10, { steps: 4 });
  await page.mouse.up();
  assert.equal(await page.locator('#edit-user-modal.active').count(), 1);
  assert.equal(await page.inputValue('#edit-email'), 'typed@site.test');
  await page.mouse.click(20, 20);
  assert.equal(await page.locator('#edit-user-modal.active').count(), 0);
});

test('a slow save leaves a form opened after it alone', async t => {
  let finish, outcome;
  const slow = () => new Promise(done => { finish = () => done(outcome); });
  const { page, tab, sent } = await open(t, { '/api/admin-update-email': (_, { username }) => username === 'alex' ? slow() : { success: true },
    '/api/admin-rename-user': slow });
  await tab('users');
  for (outcome of [{ success: true }, { status: 400, json: { error: 'Refused.' } }]) {
    await page.click('.edit-user-btn[data-username=alex]');
    // The second time, a rename that fails also puts the account's name back into the form.
    await page.fill(outcome.status ? '#edit-new-username' : '#edit-email', outcome.status ? 'alexis' : 'a@site.test');
    await page.click('#edit-user-form [type=submit]');
    await page.click('#edit-user-modal .modal-close');
    await page.click('.edit-user-btn[data-username=bob]');
    await page.fill('#edit-email', 'b@site.test');
    finish();
    await page.locator('#admin-dialog.active').waitFor();
    await page.click('#admin-dialog-ok');
    assert.equal(await page.locator('#edit-user-modal.active').count(), 1);
    assert.equal(await page.inputValue('#edit-email'), 'b@site.test');
    assert.equal(await page.inputValue('#edit-username'), 'bob');
    assert.equal(await page.isDisabled('#edit-user-form [type=submit]'), false);
    if (!outcome.status) await page.click('#edit-user-modal .modal-close');
  }
  await page.click('#edit-user-form [type=submit]');
  assert.match(await message(page), /"bob" updated/);
  assert.deepEqual(sent('/api/admin-update-email').at(-1), { username: 'bob', email: 'b@site.test' });
});

test('a player or game that cannot load says only that', async t => {
  const fail = { status: 500, json: {} };
  for (const [hash, text] of [['#player=account:alex', "Couldn't load this player. Request failed (500)"], ['#game=Slope', "Couldn't load this"]]) {
    const { page } = await open(t, { '/api/admin-insights-player': fail, '/api/admin-insights-game': fail }, { hash });
    await page.locator('#sheet-body', { hasText: text }).waitFor();
    assert.equal(await page.locator('#sheet-body p').count(), 1);
    assert.doesNotMatch(await page.locator('#sheet-body').innerText(), /Loading/);
  }
});

test('Enter pressed quickly on Next stops at the last page, and a failed page can be tried again', async t => {
  let broken = false;
  const pages = [];
  const { page } = await open(t, { '/api/admin-insights-players': async url => {
    const at = Number(url.searchParams.get('page'));
    pages.push(at);
    await pause(80);
    if (broken) return { status: 500, json: {} };
    const count = Math.max(0, Math.min(25, 55 - at * 25));
    return { total: 55, rows: [...Array(count)].map((_, i) => ({ player: `account:p${at}-${i}`, name: `p${at}-${i}`, kind: 'account', exists: true, plays: 1, ms: 1, games: 1, opens: 0, toolMs: 0, last: 1 })) };
  } });
  const info = page.locator('#dashboard-body .in-page-info');
  const next = page.getByRole('button', { name: 'Next page' });
  const shows = text => page.waitForFunction(text => document.querySelector('#dashboard-body .in-page-info')?.textContent === text, text);
  await shows('1–25 of 55');
  broken = true;
  await next.press('Enter');
  await page.getByText("Couldn't load: Request failed (500)").waitFor();
  broken = false;
  await next.press('Enter');
  await shows('26–50 of 55');
  assert.deepEqual(pages, [0, 1, 1]);
  await next.focus();
  for (let i = 0; i < 12; i++) { await page.keyboard.press('Enter'); await pause(15); }
  await shows('51–55 of 55');
  await pause(200);
  assert.equal(await info.textContent(), '51–55 of 55');
  assert.equal(await page.locator('#dashboard-body .in-table tbody tr').count(), 5);
  assert.equal(Math.max(...pages), 2);
  await page.getByRole('button', { name: 'Previous page' }).focus();
  for (let i = 0; i < 20; i++) { await page.keyboard.press('Enter'); await pause(15); }
  await shows('1–25 of 55');
  assert.equal(Math.min(...pages), 0);
});

test('a search with no result says so, and the top players search says what it covers', async t => {
  const topPlayers = [{ player: 'account:alex', name: 'alex', kind: 'account' }, { player: 'guest:' + 'ab'.repeat(32), name: 'Guest ababab', kind: 'guest' }]
    .map(row => ({ ...row, exists: true, plays: 1, ms: 1, last: 1 }));
  const first = await open(t, { '/api/admin-insights-game': game({ topPlayers, totals: { ...game().totals, players: 30 } }) }, { hash: '#game=Slope' });
  const search = first.page.getByRole('searchbox', { name: 'Search the top 2…' });
  const rows = first.page.locator('#sheet-body .in-table-block tbody tr');
  await search.fill('zzz');
  await first.page.locator('#sheet-body').getByText('No matches.').waitFor();
  // Part of the word "guest" finds nobody. The name as shown does.
  for (const [text, count] of [['guest abab', 1], ['ex', 1]]) {
    await search.fill(text);
    await first.page.waitForFunction(() => document.querySelector('#sheet-body .in-table-block tbody .in-link'));
    assert.equal(await rows.count(), count);
  }
  await search.fill('st');
  await first.page.locator('#sheet-body').getByText('No matches.').waitFor();
  const second = await open(t, { '/api/admin-insights-game': game({ totals: { ...game().totals, players: 0 } }) }, { hash: '#game=Slope' });
  await second.page.getByText('Nobody has played this yet.').waitFor();
  assert.equal(await second.page.getByRole('searchbox', { name: 'Search players…' }).count(), 1);
});

test('removed games are tagged in the All games table', async t => {
  const row = { windowPlays: 1, windowMs: 1, windowPlayers: 1, trendMs: [], sessions: 0, url: '/games/x/' };
  const { page, tab } = await open(t, { '/api/admin-insights-games': { tools: [], slots: [], since: 0, sessionsSince: null, toolHoursSince: 0,
    games: [{ ...row, name: 'Old', inCatalog: false }, { ...row, name: 'New', inCatalog: true }] } });
  await tab('stats');
  await page.locator('.in-game').first().waitFor();
  const tagged = await page.locator('.in-game', { hasText: 'Not in catalog' }).allInnerTexts();
  assert.equal(tagged.length, 1);
  assert.match(tagged[0], /^Old/);
});

test('player counts name the time zone of the hour they show', async t => {
  const hour = 3_600_000;
  const report = start => ({ since: Date.UTC(2026, 6, 1, 12), toolHoursSince: 0, hasEarlier: false,
    buckets: [{ start, end: start + hour, players: 1, tools: [], games: [] }] });
  for (const [start, zone] of [[Date.UTC(2026, 9, 10, 14), 'EDT'], [Date.UTC(2026, 11, 10, 14), 'EST']]) {
    const { page, tab } = await open(t, { '/api/admin-player-analytics': report(start) }, { timezoneId: 'America/New_York' });
    await tab('analytics');
    await page.waitForFunction(() => document.getElementById('analytics-games').textContent);
    for (const id of ['games', 'period']) assert.match(await page.locator('#analytics-' + id).textContent(), new RegExp(zone + '$'));
    assert.match(await page.locator('#analytics-bars button').getAttribute('aria-label'), new RegExp(zone + ' · 1 unique'));
    assert.match(await page.locator('#analytics-since').textContent(), /began .* EDT\./);
  }
});

test('the site switches stay off limits until their state loads', async t => {
  let answer = { status: 502, json: {} }, finish;
  const { page, tab } = await open(t, { '/api/admin-site-controls': (_, body) => body ? new Promise(done => { finish = () => done({ ...controls, p2pEnabled: false }); }) : answer });
  const state = () => page.locator('.site-toggle input').evaluateAll(list => list.map(input => [input.checked, input.disabled]));
  const status = page.locator('#site-controls-status');
  await tab('announcements');
  await page.getByText("Couldn't load the switches.").waitFor();
  assert.deepEqual(await state(), Array(3).fill([false, true]));
  answer = controls;
  await tab('announcements');
  await page.waitForFunction(() => !document.getElementById('p2p-global').disabled);
  assert.deepEqual(await state(), Array(3).fill([true, false]));
  assert.equal(await status.textContent(), '');
  // Opening the tab again during a change must not put the old state back.
  await page.click('#p2p-global');
  await tab('announcements');
  await pause(150);
  assert.equal(await page.isChecked('#p2p-global'), false);
  finish();
  await page.getByText('File sharing between players is off.').waitFor();
  assert.deepEqual(await state(), [[true, false], [true, false], [false, false]]);
});

test('a slow load of the site switches keeps the reason a change failed', async t => {
  for (const late of [controls, { status: 502, json: {} }]) {
    let finish, slow = false;
    const { page, tab } = await open(t, { '/api/admin-site-controls': (_, body) => body ? { status: 500, json: { error: 'Refused.' } }
      : slow ? new Promise(done => { finish = () => done(late); }) : controls });
    await page.waitForFunction(() => !document.getElementById('p2p-global').disabled);
    slow = true;
    await tab('announcements');
    await page.click('#p2p-global');
    await page.locator('#site-controls-status', { hasText: 'Refused.' }).waitFor();
    finish();
    await pause(150);
    assert.equal(await page.locator('#site-controls-status').textContent(), 'Refused.');
    assert.equal(await page.isChecked('#p2p-global'), true);
    // Opening the tab again clears it.
    slow = false;
    await tab('announcements');
    await page.waitForFunction(() => !document.getElementById('site-controls-status').textContent);
  }
});

test('End now and Mark fixed say why they failed', async t => {
  let announcements = [{ id: 1, message: 'Hello', tone: 'info', author: 'owner', created_at: 1, ended_at: null, ends_at: null, link: null }];
  let reports = [{ id: 1, page_title: 'Slope', page_url: '/games/slope/', reason: 'Other', reporter: 'alex', created_at: 1, resolved_at: null, note: '' }];
  let answer = { status: 502, json: null };
  const { page, tab } = await open(t, {
    '/api/admin-announcements': () => ({ announcements }), '/api/game-reports': () => ({ reports }),
    '/api/end-announcement': () => answer, '/api/resolve-game-report': () => answer,
  });
  for (const [name, button, gone] of [['announcements', 'End now', () => { announcements = []; }], ['reports', 'Mark fixed', () => { reports = []; }]]) {
    answer = { status: 502, json: null };
    await tab(name);
    const action = page.getByRole('button', { name: button });
    await action.click();
    assert.equal(await message(page), "The server didn't answer. Try again.");
    await page.click('#admin-dialog-ok');
    assert.equal(await action.isEnabled(), true);
    answer = { status: 404, json: { error: 'Already gone.' } };
    gone();
    await action.click();
    assert.equal(await message(page), 'Already gone.');
    await page.click('#admin-dialog-ok');
    await action.waitFor({ state: 'detached' });
  }
});

test('Show fixed turned on and off quickly shows the open reports', async t => {
  const report = (id, resolved_at) => ({ id, page_title: 'Report ' + id, page_url: '/x', reason: 'Other', reporter: 'alex', created_at: 1, resolved_at, note: '' });
  const { page, tab } = await open(t, { '/api/game-reports': async url => {
    if (!url.searchParams.has('resolved')) return { reports: [report(1, null)] };
    await pause(300);
    return { reports: [report(1, null), report(2, 5)] };
  } });
  await tab('reports');
  await page.getByText('Report 1').waitFor();
  await page.click('#reports-resolved');
  await page.click('#reports-resolved');
  await pause(500);
  assert.deepEqual(await page.locator('.report-item h3').allTextContents(), ['Report 1']);
});

test('flagged scores are written the way the board writes them', async t => {
  const flag = { board: 'cookies', slug: 'cookies', title: 'Cookies', name: 'bob', status: 'flagged', reason: 'too big', at: 1, by: null };
  const { page, tab } = await open(t, { '/api/leaderboards/admin': { entries: null, disabled: [],
    custom: [{ board: 'cookies', slug: 'cookies', title: 'Cookies', games: [], source: 'saves', players: 1, guests: 0, enabled: true, stats: [{ id: 'baked', label: 'Baked', format: 'big' }] }],
    flags: [{ ...flag, stat: 'baked', value: 310.25 }, { ...flag, stat: 'hidden', value: 7 }, { ...flag, stat: '*', status: 'removed', value: null }] } });
  await tab('leaderboards');
  const cells = page.locator('.lb-admin-block').first().locator('tbody td:nth-child(6)');
  await cells.first().waitFor();
  assert.deepEqual(await cells.allTextContents(), ['1e310.25', '7', '']);
});

// site.js decides which text it leaves alone, by the data-exact attribute this page puts on names, passwords and emails.
test('names, passwords and emails with a filtered word can be copied', async t => {
  const list = [user('game-boy', { password: 'my-game-77', email: 'kid@game.test' })];
  const { page, tab } = await open(t, { '/api/admin-get-users': { users: list } });
  await tab('users');
  await page.click('.password-toggle');
  await page.click('.edit-user-btn');
  await pause(100);
  assert.equal(await page.locator('.password-text').textContent(), 'my-game-77');
  assert.deepEqual(await names(page), ['game-boy']);
  assert.equal(await page.locator('.cell-truncate').textContent(), 'kid@game.test');
  assert.equal(await page.locator('#edit-username-display').textContent(), 'game-boy');
  assert.doesNotMatch(await page.locator('#reports-heading').textContent(), /game/, 'labels are still changed');
});
