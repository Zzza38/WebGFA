// node --import tsx --test scripts/save-accounts.test.mjs (set CHROME to use an existing Chromium install)
// Several players on one browser, with the real save routes.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { chromium } from 'playwright';

const dir = mkdtempSync(join(tmpdir(), 'webgfa-save-accounts-'));
process.env.WEBGFA_DB = join(dir, 'test.db');
process.env.WEBGFA_CHAT_DB = join(dir, 'no-messages.sqlite');
const { accountId, registerSaves } = await import('../src/saves.ts');
const { db, users } = await import('../src/database.ts');
await import('../src/app-logins.ts'); // Keeps an account's id when it is renamed.
const { renameAccount } = await import('../src/account-rename.ts');
const app = Fastify();
let browser;
before(async () => {
  await app.register(cookie);
  registerSaves(app);
  browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
});
after(async () => { await browser?.close(); await app.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });

const base = 'https://saves.test';
const catalog = { Alpha: '/games/alpha/', Beta: '/games/beta/', Gamma: '/games/gamma/' };
let count = 0;
const account = name => {
  const username = name + ++count;
  users.create({ username, password: 'unused', session_id: 'session-' + username });
  return username;
};
const stored = (username, game) => JSON.parse(db.prepare('SELECT data FROM game_saves WHERE username = ? AND game = ?').pluck().get(username, game) ?? 'null')?.localStorage ?? null;
const states = username => db.prepare('SELECT data FROM save_states WHERE username = ?').pluck().all(username);
const give = (username, game, data) => app.inject({ method: 'POST', url: '/api/saves/upload', cookies: { uid: 'session-' + username },
  payload: { games: [{ game, data: { localStorage: data }, updatedAt: Date.now() - 86400_000 }] } });
async function until(check, what) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail('timed out waiting for ' + what);
}

// One browser. `device.user` is who is signed in (null for a guest), `device.inline` a script game pages run while they
// load. Uploads wait 1 second here instead of a minute.
async function computer(t) {
  const context = await browser.newContext();
  context.setDefaultTimeout(10_000);
  t.after(() => context.close());
  const device = { user: null, uploads: 0, checks: 0, owners: 0, offline: false, beforeUpload: null, answerUpload: null, inline: '', session: null, unnamed: false };
  await context.route('**/*', async route => {
    const request = route.request();
    const { pathname, search } = new URL(request.url());
    // Pages kept for offline play name nobody.
    const meta = '<!doctype html>' + (device.unnamed ? '' : `<meta name="webgfa-user" content="${device.user ?? 'guest'}"${device.user ? ` data-id="${accountId(device.user)}"` : ''}>`);
    if (pathname === '/blank') return route.fulfill({ contentType: 'text/html', body: meta });
    if (pathname === '/tools/fileSave/') return route.fulfill({ contentType: 'text/html', body: meta + '<script type="module" src="/assets/js/save-sync.js"></script>' + await readFile(new URL('../static/tools/fileSave/index.html', import.meta.url), 'utf8') });
    if (pathname === '/page') return route.fulfill({ contentType: 'text/html', body: meta + '<body><script type="module" src="/assets/js/save-sync.js"></script>' });
    const game = Object.keys(catalog).find(name => catalog[name] === pathname);
    if (game) return route.fulfill({ contentType: 'text/html', body: `${meta}<script>${device.inline}</script><script type="module" src="/assets/js/save-sync.js" data-save-game="${game}"></script>` });
    // A page of a game that the catalog doesn't list, so nothing names its game.
    if (pathname === '/games/alpha/settings.html') return route.fulfill({ contentType: 'text/html', body: `${meta}<script>${device.inline}</script><script type="module" src="/assets/js/save-sync.js"></script>` });
    if (pathname === '/api/getGames') return route.fulfill({ json: { base: catalog } });
    if (pathname === '/api/get-user' && !device.offline) return route.fulfill({ json: { user: device.user ?? 'guest' } });
    if (pathname.startsWith('/api/')) {
      if (device.offline) return route.abort();
      if (pathname === '/api/saves') device.checks++;
      if (pathname === '/api/saves/owners') device.owners++;
      if (pathname === '/api/saves/upload') { device.uploads++; device.beforeUpload?.(); }
      const reply = await app.inject({ method: request.method(), url: pathname + search, cookies: { uid: 'session-' + (device.session ?? device.user) },
        ...(request.postData() ? { payload: request.postDataJSON() } : {}) });
      if (pathname === '/api/saves/upload') await device.answerUpload;
      return route.fulfill({ status: reply.statusCode, contentType: 'application/json', body: reply.body });
    }
    const body = await readFile(new URL('../static' + pathname, import.meta.url), 'utf8');
    return route.fulfill({ contentType: 'text/javascript', body: body.replace('UPLOAD_INTERVAL_MS = 60_000', 'UPLOAD_INTERVAL_MS = 1_000').replace('< 12_000', '< 0') });
  });
  const visit = async path => {
    const page = await context.newPage();
    await page.goto(base + path);
    if (path !== '/blank') await page.waitForFunction(() => window.__webgfaSaveSync);
    return page;
  };
  return { device, visit };
}
const tracked = page => page.evaluate(() => JSON.parse(localStorage.getItem('webgfa.saves')));
const play = (page, key, value) => page.evaluate(([key, value]) => localStorage.setItem(key, value), [key, value]);
const sync = device => { const from = device.checks; return until(() => device.checks > from, 'a sync'); };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test('another player signing in is asked before saves already here go to their account', async t => {
  for (const old of [false, true]) {
    const { device, visit } = await computer(t);
    const [alice, bob] = [account('alice'), account('bob')];
    // Bob has an older Beta of his own.
    await give(bob, 'Beta', { 'beta-best': '5' });

    // What a guest played before signing in the first time still goes up on its own.
    let page = await visit('/games/alpha/');
    await play(page, 'alpha-best', '90000');
    await pause(1200);
    await page.close();
    device.user = alice;
    page = await visit('/games/beta/');
    await play(page, 'beta-best', '700');
    await until(() => stored(alice, 'Alpha') && stored(alice, 'Beta'), "Alice's uploads");
    if (old) await page.evaluate(() => {
      // Tracked by a version that didn't remember who signed in.
      const { signedIn, ...state } = JSON.parse(localStorage.getItem('webgfa.saves'));
      localStorage.setItem('webgfa.saves', JSON.stringify(state));
    });
    await page.close();

    device.user = bob;
    page = await visit('/page');
    await page.getByText("This device has saves for 1 game your account doesn't have.").waitFor();
    await sync(device).catch(() => {});
    assert.equal(stored(bob, 'Alpha'), null);
    assert.deepEqual(stored(bob, 'Beta'), { 'beta-best': '5' });
    await page.getByRole('button', { name: 'Not now' }).click();

    // Playing one of them doesn't make it his, and a changed copy is offered again.
    const game = await visit('/games/alpha/');
    await play(game, 'alpha-best', '90001');
    await sync(device);
    await pause(500);
    assert.equal(stored(bob, 'Alpha'), null);
    // A game he starts himself uploads like always.
    await game.goto(base + '/games/gamma/');
    await game.waitForFunction(() => window.__webgfaSaveSync);
    await play(game, 'gamma-best', '1');
    await until(() => stored(bob, 'Gamma'), "Bob's own game");
    await page.close();
    page = await visit('/page');
    await page.getByRole('button', { name: 'Save all' }).click();
    await until(() => stored(bob, 'Alpha'), 'the save he chose');
    await play(game, 'gamma-best', '2');
    // From then on Alpha is his too.
    await game.goto(base + '/games/alpha/');
    await game.waitForFunction(() => window.__webgfaSaveSync);
    await play(game, 'alpha-best', '90002');
    await until(() => stored(bob, 'Alpha')['alpha-best'] === '90002', 'the next upload');
    assert.deepEqual(stored(bob, 'Beta'), { 'beta-best': '5' });
    assert.deepEqual(stored(alice, 'Alpha'), { 'alpha-best': '90000' });
    await game.close();
    await page.close();

    // Alice comes back: her own games still sync on their own.
    device.user = alice;
    page = await visit('/games/beta/');
    await play(page, 'beta-best', '800');
    await until(() => stored(alice, 'Beta')['beta-best'] === '800', "Alice's next upload");
    assert.equal(stored(alice, 'Gamma'), null);
  }
});

test("a returning player's save is not replaced by what someone else played meanwhile", async t => {
  const { device, visit } = await computer(t);
  const [alice, bob] = [account('alice'), account('bob')];
  // What the Save Data Manager does when a player picks the account copy.
  const load = (page, user) => page.evaluate(async user => (await import('/assets/js/save-engine.js')).loadCopies(['Alpha'], user), user);
  await give(bob, 'Alpha', { 'alpha-best': '5' });
  device.user = alice;
  let page = await visit('/games/alpha/');
  await play(page, 'alpha-best', '90000');
  await until(() => stored(alice, 'Alpha'), "Alice's upload");
  await page.close();

  // Bob loads his own copy on the same browser and plays on.
  device.user = bob;
  page = await visit('/page');
  await load(page, bob);
  assert.equal(await page.evaluate(() => localStorage.getItem('alpha-best')), '5');
  // The backup of the copy that was here isn't his, so it stays in this browser.
  const backups = await page.evaluate(async () => (await (await import('/assets/js/save-engine.js')).listStates(null)).map(state => state.game));
  assert.deepEqual([backups, states(bob)], [['Alpha'], []]);
  await page.goto(base + '/games/alpha/');
  await page.waitForFunction(() => window.__webgfaSaveSync);
  await play(page, 'alpha-best', '6');
  await until(() => stored(bob, 'Alpha')['alpha-best'] === '6', "Bob's upload");
  await page.close();

  device.user = alice;
  page = await visit('/page');
  await sync(device).catch(() => {});
  await pause(3000);
  assert.deepEqual(stored(alice, 'Alpha'), { 'alpha-best': '90000' });
  // Once she has her own copy back, it syncs on its own again.
  await load(page, alice);
  await page.goto(base + '/games/alpha/');
  await page.waitForFunction(() => window.__webgfaSaveSync);
  await play(page, 'alpha-best', '90001');
  await until(() => stored(alice, 'Alpha')['alpha-best'] === '90001', "Alice's next upload");
  assert.deepEqual(stored(bob, 'Alpha'), { 'alpha-best': '6' });
});

test('a second player without a save of their own', async t => {
  const { device, visit } = await computer(t);
  const [alice, bob] = [account('alice'), account('bob')];
  const open = async (user, path = '/games/alpha/') => { device.user = user; return visit(path); };
  let page = await open(alice);
  await play(page, 'alpha-best', '90000');
  await until(() => stored(alice, 'Alpha'), "Alice's upload");
  await page.close();

  // Bob saves the copy he found here to his account as well. Alice still plays on from hers.
  page = await open(bob, '/page');
  await page.getByRole('button', { name: 'Save all' }).click();
  await until(async () => (await tracked(page)).holders.Alpha?.user === bob, "Bob's upload");
  await page.close();
  page = await open(alice);
  await play(page, 'alpha-best', '90001');
  await until(() => stored(alice, 'Alpha')['alpha-best'] === '90001', "Alice's next upload");
  await page.close();

  // Carl only plays, so nothing reaches his account. Another tab sees the change before the game's own check does.
  const carl = account('carl');
  const tab = await open(carl, '/page');
  page = await open(carl);
  await page.evaluate(() => { localStorage['alpha-best'] = '4'; });
  await until(() => page.evaluate(carl => Object.keys(localStorage).some(key => key.startsWith('webgfa.saves.player:') && key.includes(carl)), carl), 'the note');
  await page.close();
  await tab.close();
  page = await open(alice);
  await play(page, 'alpha-best', '5');
  await sync(device);
  await pause(1500);
  assert.deepEqual([stored(alice, 'Alpha'), stored(carl, 'Alpha')], [{ 'alpha-best': '90001' }, null]);
  await page.close();

  // The manager doesn't call that copy newer, asks first and keeps the account's.
  page = await open(alice, '/tools/fileSave/');
  await page.getByText('Different copies, pick one').first().waitFor();
  await page.getByLabel('Select all').check();
  await page.getByRole('button', { name: 'Upload to account' }).last().click();
  await page.getByRole('button', { name: 'Replace account save' }).click();
  await until(() => stored(alice, 'Alpha')['alpha-best'] === '5', 'the upload she chose');
  assert.ok(states(alice).some(data => data.includes('90001')), 'the replaced copy is kept');
});

test('a game left open does not save into the next account', async t => {
  for (const late of [false, true]) {
    const { device, visit } = await computer(t);
    const [alice, bob] = [account('alice'), account('bob')];
    device.user = alice;
    const game = await visit('/games/alpha/');
    await play(game, 'alpha-level', '5');
    await until(() => stored(alice, 'Alpha'), "Alice's first upload");
    await pause(300);
    // Bob signs in from another tab, in the second round only after the open game already asked whose account it is.
    if (late) device.beforeUpload = () => { device.user = bob; };
    else device.user = bob;
    const uploads = device.uploads;
    await play(game, 'alpha-level', '9');
    await sync(device);
    await pause(500);
    const checks = device.checks;
    await play(game, 'alpha-level', '10');
    await pause(3000);
    assert.equal(device.checks, checks, 'the page stopped syncing');
    assert.equal(device.uploads - uploads, late ? 1 : 0);
    assert.equal(stored(bob, 'Alpha'), null);
    assert.deepEqual(stored(alice, 'Alpha'), { 'alpha-level': '5' });
    assert.equal(db.prepare('SELECT count(*) FROM save_owners WHERE username = ?').pluck().get(bob), 0);
    device.beforeUpload = null;
    // Bob goes straight to a game of his own. That uploads, Alice's save doesn't.
    const his = await visit('/games/beta/');
    await play(his, 'beta-level', '1');
    await until(() => stored(bob, 'Beta'), "Bob's own game");
    await pause(1500);
    assert.equal(stored(bob, 'Alpha'), null);
    await his.close();
    device.user = alice;
    await game.reload();
    await until(() => stored(alice, 'Alpha')['alpha-level'] === '10', 'her progress once she is back');
  }
});

test('a game left open that saves for the first time does not save into the next account', async t => {
  const { device, visit } = await computer(t);
  const [alice, bob] = [account('alice'), account('bob')];
  await give(bob, 'Alpha', { 'alpha-best': '5' });
  device.user = alice;
  const games = [await visit('/games/alpha/'), await visit('/games/gamma/')];
  device.user = bob;
  const page = await visit('/page');
  await sync(device).catch(() => {});
  await play(games[0], 'alpha-best', '90000');
  await play(games[1], 'gamma-best', '42');
  await page.getByText("This device has saves for 1 game your account doesn't have.").waitFor();
  await pause(2500);
  assert.deepEqual([stored(bob, 'Alpha'), stored(bob, 'Gamma')], [{ 'alpha-best': '5' }, null]);
  // The manager says so as well before it uploads one.
  await page.goto(base + '/tools/fileSave/');
  await page.getByText('Gamma', { exact: true }).first().click();
  await page.getByRole('button', { name: 'Upload to account' }).last().click();
  await page.getByText('Is Gamma yours?').waitFor();
  assert.equal(stored(bob, 'Gamma'), null);
  await page.getByRole('button', { name: 'Upload to my account' }).click();
  await until(() => stored(bob, 'Gamma'), 'the upload he chose');
});

test('an upload that is answered late does not hide who played meanwhile', async t => {
  const { device, visit } = await computer(t);
  const [alice, bob] = [account('alice'), account('bob')];
  let answer;
  device.answerUpload = new Promise(done => { answer = done; });
  device.user = alice;
  const hers = await visit('/games/alpha/');
  await play(hers, 'alpha-best', '90000');
  await until(() => stored(alice, 'Alpha'), "Alice's upload");
  device.user = bob;
  const his = await visit('/games/alpha/');
  await play(his, 'alpha-best', '4');
  await pause(300);
  answer();
  await until(async () => (await tracked(his)).holders.Alpha, 'the answer');
  await hers.close();
  await his.close();
  device.user = alice;
  await visit('/page');
  await pause(3500);
  assert.deepEqual(stored(alice, 'Alpha'), { 'alpha-best': '90000' });
});

// Each is something Bob does with a save Alice has in her account, in one step on a page of the game or with the manager.
const mine = { 'alpha-best': '90000', 'alpha-level': '40' };
const restore = value => page => page.evaluate(async value => {
  const engine = await import('/assets/js/save-engine.js');
  await engine.currentUser(true); // The manager asks again each time, and gets no answer offline.
  await engine.applyGame('Alpha', { localStorage: { 'alpha-best': value }, cookies: {}, databases: [] }, { from: 'state' }, null);
}, value);
for (const [name, path, change, { inline = '', offline = false, shared = false, guessed = false, unnamed = false, older = false, tab = false, guest = false } = {}] of [
  ['changes it on a page nobody named', '/games/alpha/settings.html', page => play(page, 'alpha-best', '4')],
  ['removes a piece on a page nobody named', '/games/alpha/settings.html', page => page.evaluate(() => localStorage.removeItem('alpha-best'))],
  ['removes a piece matched by name', '/games/alpha/settings.html', page => page.evaluate(() => localStorage.removeItem('alpha-level')), { guessed: true }],
  ['opens a page nobody named that saves while it loads', '/games/alpha/settings.html', () => {}, { inline: "localStorage.setItem('alpha-best', '2')" }],
  ['writes a database while the page loads', '/games/alpha/', () => pause(3000), { inline: `indexedDB.open('alpha-saves').onupgradeneeded = event =>
    event.target.result.createObjectStore('slots').put({ level: 2 }, 'one')` }],
  ['saves while the page loads, with another tab open', '/games/alpha/', () => pause(2500), { inline: "localStorage.setItem('alpha-best', '2')", tab: true }],
  ['plays on after signing out', '/games/alpha/', page => play(page, 'alpha-best', '4'), { guest: true }],
  ['plays the copy kept for offline play', '/games/alpha/', page => play(page, 'alpha-best', '4'), { offline: true, unnamed: true }],
  ['synced a copy with an older version', '/games/alpha/', page => play(page, 'alpha-best', '4'), { shared: true, older: true }],
  ['restores a state without a connection', '/page', restore('3'), { offline: true }],
  ['restores a state after saving the same copy to his account', '/page', restore('3'), { shared: true }],
]) test(`a returning player is asked after someone else ${name}`, async t => {
  const { device, visit } = await computer(t);
  const [alice, bob] = [account('alice'), account('bob')];
  device.user = alice;
  // A key that was here before tracking began has no recorded owner.
  if (guessed) device.inline = "localStorage.setItem('alpha-level', '40')";
  let page = await visit('/games/alpha/');
  for (const [key, value] of Object.entries(mine)) await play(page, key, value);
  await until(() => stored(alice, 'Alpha')?.['alpha-level'], "Alice's upload");
  await pause(300);
  if (guessed) assert.equal((await tracked(page)).owners['ls:alpha-level'], undefined);
  await page.close();
  device.user = bob;
  if (shared) {
    page = await visit('/page');
    await page.getByRole('button', { name: 'Save all' }).click();
    await until(async () => (await tracked(page)).holders.Alpha?.user === bob, "Bob's upload");
    await page.close();
  }
  if (unnamed || guest) await (await visit('/page')).close();
  const other = tab && await visit('/page');
  if (guest) device.user = null;
  Object.assign(device, { inline, unnamed });
  if (unnamed) device.offline = true;
  page = await visit(path);
  device.offline = offline;
  await change(page);
  await pause(500);
  if (older) {
    await until(() => stored(bob, 'Alpha')?.['alpha-best'] === '4', "Bob's next upload");
    await pause(300);
    // What a version that didn't note any of this leaves behind.
    await page.evaluate(() => {
      const { signedIn, names, holders, renamed, ...state } = JSON.parse(localStorage.getItem('webgfa.saves'));
      localStorage.setItem('webgfa.saves', JSON.stringify(state));
      for (const key of Object.keys(localStorage)) if (key.startsWith('webgfa.saves.player:')) localStorage.removeItem(key);
    });
  }
  await page.close();
  if (other) await other.close();
  Object.assign(device, { user: alice, offline: false, unnamed: false, inline: '' });
  // She plays on before anything compares the copies.
  if (older) await play(await visit('/games/alpha/'), 'alpha-level', '2');
  page = await visit('/page');
  await page.getByText('Alpha has a different save here than in your account.').waitFor();
  await pause(1500);
  assert.deepEqual(stored(alice, 'Alpha'), mine);
});

test('a renamed player still does not get what someone else left', async t => {
  const { device, visit } = await computer(t);
  const [alice, bob] = [account('alice'), account('bob')];
  device.user = alice;
  let page = await visit('/games/alpha/');
  await play(page, 'alpha-best', '90000');
  await until(() => stored(alice, 'Alpha'), "Alice's upload");
  // Left before this one was uploaded.
  await page.goto(base + '/games/beta/');
  await page.waitForFunction(() => window.__webgfaSaveSync);
  await play(page, 'beta-best', '7');
  await pause(300);
  await page.close();
  assert.equal(stored(alice, 'Beta'), null);
  device.user = bob;
  page = await visit('/games/gamma/');
  await play(page, 'gamma-best', '1');
  await until(() => stored(bob, 'Gamma'), "Bob's own game");
  // A state he makes of her save stays in this browser.
  const state = await page.evaluate(async bob => (await import('/assets/js/save-engine.js')).createState({
    user: bob, game: 'Alpha', name: 'x', data: { localStorage: { 'alpha-best': '90000' }, cookies: {}, databases: [] } }), bob);
  assert.deepEqual([state.local, states(bob)], [true, []]);
  await page.close();
  const robert = bob + 'r';
  assert.equal(renameAccount(bob, robert, { by: 'admin', skipFilter: true }).ok, true);
  Object.assign(device, { user: robert, session: bob });
  page = await visit('/games/gamma/');
  await play(page, 'gamma-best', '2');
  await until(() => stored(robert, 'Gamma')['gamma-best'] === '2', 'the next upload');
  assert.deepEqual([stored(robert, 'Alpha'), stored(robert, 'Beta')], [null, null]);
  await page.close();
  // Nobody else played Beta, so Alice isn't asked about it.
  Object.assign(device, { user: alice, session: null });
  await visit('/page');
  await until(() => stored(alice, 'Beta'), 'the game she left early');
});

test('a file imported on a page the last player left open does not go to the next account', async t => {
  const { device, visit } = await computer(t);
  const [alice, bob] = [account('alice'), account('bob')];
  device.user = alice;
  const hers = await visit('/page');
  await sync(device).catch(() => {});
  device.user = bob;
  const page = await visit('/page');
  await sync(device).catch(() => {});
  await hers.evaluate(async alice => (await import('/assets/js/save-engine.js')).applyGame('Gamma',
    { localStorage: { 'gamma-best': '42' }, cookies: {}, databases: [] }, { from: 'file' }, alice), alice);
  await page.getByText("This device has saves for 1 game your account doesn't have.").waitFor();
  await pause(1500);
  assert.equal(stored(bob, 'Gamma'), null);
});

test('a new account with the name of a deleted one does not get its progress', async t => {
  const { device, visit } = await computer(t);
  const alice = account('alice');
  device.user = alice;
  const leftOpen = await visit('/games/gamma/');
  let page = await visit('/games/alpha/');
  await play(page, 'alpha-best', '90000');
  await until(() => stored(alice, 'Alpha'), 'the first upload');
  await page.close();
  device.unnamed = true;
  const offline = await visit('/games/gamma/');
  device.unnamed = false;
  users.delete(alice);
  db.prepare('DELETE FROM game_saves WHERE username = ?').run(alice);
  users.create({ username: alice, password: 'unused', session_id: 'session-' + alice });
  // A game the new player starts right away uploads, also the second time.
  page = await visit('/games/beta/');
  for (const value of ['1', '2']) {
    await play(page, 'beta-best', value);
    await until(() => stored(alice, 'Beta')?.['beta-best'] === value, 'a game of their own');
  }
  await page.goto(base + '/games/alpha/');
  await page.waitForFunction(() => window.__webgfaSaveSync);
  await play(page, 'alpha-best', '90001');
  await play(offline, 'gamma-level', '1');
  await pause(2500);
  assert.equal(stored(alice, 'Gamma'), null);
  await play(leftOpen, 'gamma-best', '42');
  await pause(2500);
  assert.deepEqual([stored(alice, 'Alpha'), stored(alice, 'Gamma')], [null, null]);
});

test('the first visit after the update asks about a game both players had synced', async t => {
  const { device, visit } = await computer(t);
  const [alice, bob] = [account('alice'), account('bob')];
  device.user = alice;
  let page = await visit('/games/alpha/');
  await play(page, 'alpha-best', '7');
  await until(() => stored(alice, 'Alpha'), "Alice's upload");
  await pause(300);
  await give(bob, 'Alpha', stored(alice, 'Alpha'));
  // Not uploaded yet when the update arrives.
  device.offline = true;
  await play(page, 'alpha-best', '8');
  await pause(300);
  await page.evaluate(([alice, bob]) => {
    const { signedIn, names, holders, renamed, ...state } = JSON.parse(localStorage.getItem('webgfa.saves'));
    state.synced[bob] = { Alpha: state.synced[alice].Alpha };
    localStorage.setItem('webgfa.saves', JSON.stringify(state));
    for (const key of Object.keys(localStorage)) if (key.startsWith('webgfa.saves.player:')) localStorage.removeItem(key);
  }, [alice, bob]);
  await page.goto('about:blank');
  Object.assign(device, { user: bob, offline: false });
  page = await visit('/page');
  await page.getByText('Alpha has a different save here than in your account.').waitFor();
  await pause(2500);
  assert.deepEqual(stored(bob, 'Alpha'), { 'alpha-best': '7' });
});

test('the first visit after the update asks about what the other player synced last', async t => {
  const { device, visit } = await computer(t);
  const [alice, bob] = [account('alice'), account('bob')];
  let page;
  for (const [user, path, key] of [[bob, '/games/beta/', 'beta-best'], [alice, '/games/alpha/', 'alpha-best']]) {
    device.user = user;
    page = await visit(path);
    await play(page, key, '7');
    await until(() => stored(user, key === 'beta-best' ? 'Beta' : 'Alpha'), 'the upload');
    await pause(300);
    if (user === bob) await page.close();
  }
  // Left before it was uploaded.
  await page.goto(base + '/games/gamma/');
  await page.waitForFunction(() => window.__webgfaSaveSync);
  await play(page, 'gamma-best', '3');
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('webgfa.saves')).units['ls:gamma-best']);
  assert.equal(stored(alice, 'Gamma'), null);
  await page.evaluate(() => {
    const { signedIn, names, holders, renamed, ...state } = JSON.parse(localStorage.getItem('webgfa.saves'));
    localStorage.setItem('webgfa.saves', JSON.stringify(state));
    for (const key of Object.keys(localStorage)) if (key.startsWith('webgfa.saves.player:')) localStorage.removeItem(key);
  });
  await page.goto('about:blank');
  device.user = bob;
  page = await visit('/page');
  await page.getByText("This device has saves for 2 games your account doesn't have.").waitFor();
  assert.deepEqual([stored(bob, 'Alpha'), stored(bob, 'Gamma')], [null, null]);
});

test('after a player deletes a save, only the other player is asked about a new start', async t => {
  const { device, visit } = await computer(t);
  const [alice, bob] = [account('alice'), account('bob')];
  await give(bob, 'Alpha', { 'alpha-best': '5' });
  device.user = alice;
  let page = await visit('/games/alpha/');
  await play(page, 'alpha-best', '90000');
  await until(() => stored(alice, 'Alpha'), "Alice's upload");
  await page.close();
  device.user = bob;
  page = await visit('/page');
  await page.evaluate(async bob => {
    const engine = await import('/assets/js/save-engine.js');
    await engine.loadCopies(['Alpha'], bob);
    await engine.removeGameFromDevice('Alpha', bob);
  }, bob);
  await page.goto(base + '/games/alpha/');
  await page.waitForFunction(() => window.__webgfaSaveSync);
  await play(page, 'alpha-best', '6');
  await until(() => stored(bob, 'Alpha')['alpha-best'] === '6', "Bob's new start");
  // Alice doesn't know it was deleted, so her first save of a new start asks.
  await page.evaluate(async bob => (await import('/assets/js/save-engine.js')).removeGameFromDevice('Alpha', bob), bob);
  await page.close();
  device.user = alice;
  page = await visit('/games/alpha/');
  await play(page, 'alpha-best', '1');
  await pause(300);
  await page.close();
  // Bob being there in between doesn't change that.
  device.user = bob;
  page = await visit('/page');
  await sync(device).catch(() => {});
  await page.close();
  device.user = alice;
  page = await visit('/page');
  await page.getByText('Alpha has a different save here than in your account.').waitFor();
  assert.deepEqual(stored(alice, 'Alpha'), { 'alpha-best': '90000' });
});

test('a save someone deleted without signing in is not replaced by a new start', async t => {
  // The second time on a page she left open, where the first check of who is signed in fails.
  for (const stale of [false, true]) {
    const { device, visit } = await computer(t);
    const alice = account('alice');
    device.user = alice;
    let page = await visit('/games/alpha/');
    await play(page, 'alpha-best', '90000');
    await until(() => stored(alice, 'Alpha'), "Alice's upload");
    await pause(300);
    await page.close();
    if (!stale) device.user = null;
    page = await visit('/page');
    await page.evaluate(async stale => {
      const engine = await import('/assets/js/save-engine.js');
      const answers = stale ? [null] : [];
      window.WebGFA.getUser = async () => answers.length ? answers.shift() : 'guest';
      await engine.removeGameFromDevice('Alpha', null);
    }, stale);
    await page.close();
    device.user = alice;
    page = await visit('/games/alpha/');
    await play(page, 'alpha-best', '1');
    await pause(300);
    await page.close();
    page = await visit('/page');
    await page.getByText('Alpha has a different save here than in your account.').waitFor();
    assert.deepEqual(stored(alice, 'Alpha'), { 'alpha-best': '90000' });
  }
});

test('a player who deletes their own save during an outage starts over without questions', async t => {
  const { device, visit } = await computer(t);
  const alice = account('alice');
  device.user = alice;
  let page = await visit('/games/alpha/');
  await play(page, 'alpha-best', '90000');
  await until(() => stored(alice, 'Alpha'), "Alice's upload");
  await pause(300);
  await page.goto(base + '/page');
  await page.waitForFunction(() => window.__webgfaSaveSync);
  device.offline = true;
  await page.evaluate(async () => {
    const engine = await import('/assets/js/save-engine.js');
    await engine.currentUser(true);
    await engine.removeGameFromDevice('Alpha', null);
  });
  device.offline = false;
  await page.goto(base + '/games/alpha/');
  await page.waitForFunction(() => window.__webgfaSaveSync);
  await play(page, 'alpha-best', '1');
  await until(() => stored(alice, 'Alpha')['alpha-best'] === '1', 'her new start');
});

test('the Save Data Manager starts over when someone else signs in', async t => {
  const { device, visit } = await computer(t);
  const [alice, bob] = [account('alice'), account('bob')];
  device.user = alice;
  let page = await visit('/games/alpha/');
  await play(page, 'alpha-best', '90000');
  await until(() => stored(alice, 'Alpha'), "Alice's upload");
  await page.goto(base + '/tools/fileSave/');
  await page.getByText('Alpha', { exact: true }).first().click();
  await page.getByText('Same on both').last().waitFor();
  device.user = bob;
  await Promise.all([page.waitForEvent('load'), page.evaluate(() => window.dispatchEvent(new Event('focus')))]);
  await page.getByText('Alpha', { exact: true }).first().click();
  // Another tab changes the save just before he keeps a state of it. The state is of what is there now.
  await page.evaluate(() => localStorage.setItem('alpha-best', '6'));
  await page.getByRole('button', { name: 'Save a state' }).last().click();
  await page.getByText("in this browser only, because this save may be someone else's.").first().waitFor();
  const kept = await page.evaluate(async () => {
    const engine = await import('/assets/js/save-engine.js');
    return (await engine.getState(null, (await engine.listStates(null))[0].id)).data.localStorage['alpha-best'];
  });
  assert.deepEqual([kept, states(bob)], ['6', []]);
});

test('a game that saves while it loads, opened right after signing in, belongs to the new player', async t => {
  const { device, visit } = await computer(t);
  const [alice, bob] = [account('alice'), account('bob')];
  device.user = alice;
  let page = await visit('/games/alpha/');
  await play(page, 'alpha-best', '3');
  await until(() => stored(alice, 'Alpha'), "Alice's upload");
  await page.close();
  device.user = bob;
  device.inline = "localStorage['gamma-best'] ??= '0'";
  page = await visit('/games/gamma/');
  await play(page, 'gamma-best', '7');
  await until(() => stored(bob, 'Gamma')?.['gamma-best'] === '7', "Bob's own game");
  // The same start doesn't make Alice's game his.
  device.inline = "localStorage['alpha-best'] = '4'; localStorage['alpha-new'] = '1'";
  await page.goto(base + '/games/alpha/');
  await page.waitForFunction(() => window.__webgfaSaveSync);
  await sync(device);
  await pause(1500);
  assert.equal(stored(bob, 'Alpha'), null);
});

test('a renamed account keeps syncing on every device without questions', async t => {
  const [first, second] = [await computer(t), await computer(t)];
  const old = account('old'), name = 'new' + count;
  const devices = [first.device, second.device];
  for (const device of devices) device.user = device.session = old;
  let page = await first.visit('/games/alpha/');
  await play(page, 'alpha-level', '1');
  await until(() => stored(old, 'Alpha'), 'the first upload');
  await until(async () => (await tracked(page)).synced[old]?.Alpha, 'the synced copy');
  let other = await second.visit('/page');
  await other.getByRole('button', { name: 'Load all' }).click();
  await other.getByText('Done. Reopen a game').waitFor();
  await other.close();
  // The rename comes with progress on the first device that isn't in the account yet. One game was never uploaded.
  first.device.offline = true;
  await page.goto(base + '/games/beta/');
  await page.waitForFunction(() => window.__webgfaSaveSync);
  await play(page, 'beta-level', '1');
  await until(async () => (await tracked(page)).owners['ls:beta-level']?.game === 'Beta', 'the new game');
  await page.goto(base + '/blank');
  await page.evaluate(old => {
    localStorage.setItem('alpha-level', '2');
    const state = JSON.parse(localStorage.getItem('webgfa.saves'));
    localStorage.setItem('webgfa.saves', JSON.stringify({ ...state, answered: { ['new:' + old + ':Gamma:1']: 5 } }));
  }, old);
  first.device.offline = false;
  assert.equal(renameAccount(old, name, { by: 'admin', skipFilter: true }).ok, true);
  for (const device of devices) device.user = name;

  await page.goto(base + '/games/alpha/');
  await until(() => stored(name, 'Alpha')['alpha-level'] === '2', 'what was not uploaded yet');
  await until(() => stored(name, 'Beta'), 'a game the account never had');
  await play(page, 'alpha-level', '3');
  await until(() => stored(name, 'Alpha')['alpha-level'] === '3', 'the next save');
  await page.close();
  page = await first.visit('/page');
  await pause(1500);
  assert.equal(await page.locator('.wgs-panel').count(), 0, 'nothing to ask');

  const state = await tracked(page);
  assert.deepEqual([Object.keys(state.synced), Object.keys(state.linked), state.signedIn.before], [[name], [name], []]);
  assert.deepEqual(state.answered, { ['new:' + name + ':Gamma:1']: 5 });
  // The second device is behind by now. What is played there later is newer, like before the rename.
  other = await second.visit('/games/alpha/');
  await play(other, 'alpha-level', '4');
  await until(() => stored(name, 'Alpha')['alpha-level'] === '4', 'the second device');
  await other.close();
  await page.close();
});

test('a game that only checks whether storage works does not count as played', async t => {
  const { device, visit } = await computer(t);
  const [alice, bob] = [account('alice'), account('bob')];
  const open = async user => { device.user = user; return visit('/games/alpha/'); };
  let page = await open(alice);
  await play(page, 'alpha-best', '1');
  await until(() => stored(alice, 'Alpha'), "Alice's upload");
  await page.close();
  page = await open(bob);
  await page.evaluate(() => {
    localStorage.setItem('test', '1');
    localStorage.removeItem('test');
    localStorage.test = '1';
    localStorage.removeItem('test');
    localStorage.setItem('alpha-best', '0');
    localStorage.setItem('alpha-best', '1');
    localStorage.setItem('GA::1::session', '5');
  });
  await pause(700);
  await page.close();
  page = await open(alice);
  await play(page, 'alpha-best', '2');
  await until(() => stored(alice, 'Alpha')['alpha-best'] === '2', "Alice's next upload");
  await page.close();
  // Saving only on the way out does count.
  page = await open(bob);
  await page.evaluate(() => addEventListener('pagehide', () => localStorage.setItem('alpha-best', '0')));
  await page.goto(base + '/blank');
  await until(() => page.evaluate(bob => Object.keys(localStorage).some(key => key.startsWith('webgfa.saves.player:') && key.includes(bob)), bob), 'the note');
});

test('opening a game that writes its database again without a change does not count as playing it', async t => {
  const { device, visit } = await computer(t);
  const [alice, bob] = [account('alice'), account('bob')];
  const saved = () => db.prepare("SELECT data FROM game_saves WHERE username = ? AND game = 'Alpha'").pluck().get(alice);
  const write = (page, level) => page.evaluate(level => new Promise((resolve, reject) => {
    const request = indexedDB.open('alpha-saves');
    request.onupgradeneeded = () => request.result.createObjectStore('slots');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const transaction = request.result.transaction('slots', 'readwrite');
      transaction.objectStore('slots').put({ level }, 'one');
      transaction.oncomplete = () => { request.result.close(); resolve(); };
    };
  }), level);
  const open = async user => { device.user = user; return visit('/games/alpha/'); };
  let page = await open(alice);
  await write(page, 'level-one');
  await until(() => saved()?.includes('level-one'), "Alice's upload");
  await page.close();
  page = await open(bob);
  await write(page, 'level-one');
  await pause(500);
  await page.close();
  page = await open(alice);
  await write(page, 'level-two');
  await until(() => saved().includes('level-two'), "Alice's next upload");
  await page.close();
  // A real change does count, also when Bob leaves right after it.
  page = await open(bob);
  await write(page, 'level-bob');
  await page.close();
  page = await open(alice);
  await until(() => page.evaluate(bob => Object.keys(localStorage).some(key => key.startsWith('webgfa.saves.player:') && key.includes(bob)), bob), 'the note');
  await write(page, 'level-new');
  await sync(device);
  await pause(1500);
  assert.ok(saved().includes('level-two'));
});

test('a game left open during a rename does not stop uploads', async t => {
  const { device, visit } = await computer(t);
  const old = account('alice'), name = 'renamed' + count;
  device.user = device.session = old;
  const left = await visit('/games/alpha/');
  await play(left, 'alpha-best', '1');
  await until(() => stored(old, 'Alpha'), 'the first upload');
  assert.equal(renameAccount(old, name, { by: 'admin', skipFilter: true }).ok, true);
  device.user = name;
  const page = await visit('/page');
  await until(async () => Object.values((await tracked(page)).names).includes(name), 'the new name');
  await page.close();
  await play(left, 'alpha-best', '2');
  await pause(300);
  await left.close();
  const game = await visit('/games/alpha/');
  await play(game, 'alpha-best', '3');
  await until(() => stored(name, 'Alpha')['alpha-best'] === '3', 'the next upload');
});

test('the device that wrote a shared piece last decides whose it is', async t => {
  const [first, second] = [await computer(t), await computer(t)];
  const alice = account('alice');
  first.device.user = second.device.user = alice;
  const owner = () => db.prepare("SELECT game FROM save_owners WHERE username = ? AND unit_id = 'ls:save'").pluck().get(alice);
  const alpha = await first.visit('/games/alpha/');
  await play(alpha, 'save', 'a1');
  await until(() => owner() === 'Alpha' && stored(alice, 'Alpha'), 'the first owner');
  await pause(1500); // Nothing left to sync.
  const beta = await second.visit('/games/beta/');
  await play(beta, 'save', 'b1');
  await until(() => owner() === 'Beta', 'the other game');
  await beta.close();
  await play(alpha, 'save', 'a2');
  await until(() => stored(alice, 'Alpha').save === 'a2', 'the next upload');
  await until(() => owner() === 'Alpha', 'the correction');
  // Once the account agrees, the list isn't sent again.
  const sent = first.device.owners;
  await play(alpha, 'save', 'a3');
  await until(() => stored(alice, 'Alpha').save === 'a3', 'another upload');
  await pause(1500);
  assert.equal(first.device.owners, sent);
});

test('requests for another account are refused, requests without a name still work', async () => {
  const [alice, bob] = [account('alice'), account('bob')];
  const post = (path, payload) => app.inject({ method: 'POST', url: '/api/saves/' + path, cookies: { uid: 'session-' + bob }, payload });
  const requests = {
    upload: { games: [{ game: 'Alpha', data: { localStorage: { best: '1' } } }] },
    owners: { owners: { 'ls:best': { game: 'Alpha', how: 'seen', at: 1 } } },
    states: { action: 'create', game: 'Alpha', name: 'One', data: { localStorage: { best: '1' } } },
    download: { games: ['Alpha'] },
    delete: { games: ['Alpha'] },
  };
  for (const [path, payload] of Object.entries(requests)) {
    const refused = await post(path, { ...payload, user: alice });
    assert.equal(refused.statusCode, 409, path);
    assert.equal(refused.json().otherAccount, true);
  }
  assert.equal(stored(bob, 'Alpha'), null);
  for (const [path, payload] of Object.entries(requests)) {
    assert.equal((await post(path, payload)).statusCode, 200, path);
    assert.equal((await post(path, { ...payload, user: bob })).statusCode, 200, path);
  }
});

test('save states made as a guest stay listed after signing in', async t => {
  const { device, visit } = await computer(t);
  const alice = account('alice');
  let page = await visit('/blank');
  const engine = (work, argument) => page.evaluate(`(async argument => {
    const engine = await import('/assets/js/save-engine.js');
    return (${work})(engine, argument);
  })(${JSON.stringify(argument) ?? 'undefined'})`);
  const save = level => ({ localStorage: { level }, cookies: {}, databases: [] });
  await engine(`(engine, data) => engine.createState({ user: null, game: 'Alpha', name: 'Before the boss', data })`, save('guest'));
  device.user = alice;
  page = await visit('/blank');
  await engine(`(engine, { data, user }) => engine.createState({ user, game: 'Alpha', name: 'Mine', data })`, { data: save('account'), user: alice });
  // Both stores count from 1. Make the numbers the same on purpose.
  db.prepare('DELETE FROM save_states WHERE username <> ?').run(alice);
  db.prepare('UPDATE save_states SET id = 1 WHERE username = ?').run(alice);
  const list = () => engine(`(engine, user) => engine.listStates(user)`, alice);
  const states = await list();
  assert.deepEqual(states.map(state => [state.name, Boolean(state.local)]).sort(), [['Before the boss', true], ['Mine', false]]);
  const read = state => engine(`async (engine, { user, id }) => (await engine.getState(user, id)).data.localStorage.level`, { user: alice, id: state.id });
  const local = states.find(state => state.local), remote = states.find(state => !state.local);
  assert.equal(await read(local), 'guest');
  assert.equal(await read(remote), 'account');
  await engine(`(engine, { user, id }) => engine.renameState(user, id, 'Renamed')`, { user: alice, id: local.id });
  assert.deepEqual((await list()).map(state => state.name).sort(), ['Mine', 'Renamed']);
  await engine(`(engine, { user, id }) => engine.deleteStates(user, [id])`, { user: alice, id: local.id });
  assert.deepEqual((await list()).map(state => state.name), ['Mine']);
  await engine(`(engine, { user, id }) => engine.deleteStates(user, [id])`, { user: alice, id: remote.id });
  assert.deepEqual(await list(), []);
});
