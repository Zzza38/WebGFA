// Run with node --import tsx --test scripts/app-logins.test.mjs.
// App sign-in sync with the real page script (static/assets/js/app-logins.js), server routes and rename. The proxy
// worker's cookie jar is a stand-in kept in localStorage, except in the last test, which runs static/scramjet/sw.js.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { chromium } from 'playwright';

const root = resolve(import.meta.dirname, '..');
const dir = mkdtempSync(join(tmpdir(), 'app-logins-'));
process.env.WEBGFA_DB = join(dir, 'test.db');
process.env.WEBGFA_CHAT_DB = join(dir, 'none.sqlite');
const { db, users } = await import('../src/database.ts');
const { registerAppLogins } = await import('../src/app-logins.ts');
const { renameAccount } = await import('../src/account-rename.ts');

const PASSWORD = 'made-up-password';
const TOOL = '/tools/spotify-web/';
let workerExtra = '';
const site = Fastify();
await site.register(cookie);
registerAppLogins(site);
site.get('/api/spotify-web/me', async request => ({ user: users.getBySessionId(String(request.cookies.uid))?.username ?? null }));
site.get('/assets/js/app-logins.js', (_, reply) => reply.type('text/javascript').send(readFileSync(join(root, 'static/assets/js/app-logins.js'))));
site.get('/scramjet/sw.js', (_, reply) => reply.type('text/javascript').header('Cache-Control', 'no-store')
  .send(readFileSync(join(root, 'static/scramjet/sw.js'), 'utf8') + workerExtra));
site.get('/tools/spotify-web/lib/*', (request, reply) => reply.type('text/javascript')
  .send(readFileSync(join(root, 'node_modules/@mercuryworkshop/scramjet/dist', request.params['*']))));
site.get(TOOL, (_, reply) => reply.type('text/html').send(`<body><section id="start"><p id="status" class="sp-status"></p></section>
  <script src="/assets/js/app-logins.js"></script></body>`));
const origin = await site.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
after(async () => {
  await browser.close();
  await site.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const account = name => users.create({ username: name, password: PASSWORD, session_id: 's-' + name, creation_date: '2026-01-01' });
const copy = name => db.prepare("SELECT blob, updated_at FROM app_logins WHERE username = ? AND app = 'spotify-web'").get(name);
const later = () => new Promise(done => setTimeout(done, 5)); // copies are dated in milliseconds

async function device(name) {
  const context = await browser.newContext();
  if (name) await login(context, name);
  return context;
}
const login = (context, name) => context.addCookies([{ name: 'uid', value: 's-' + name, url: origin, httpOnly: true }]);

/** Opens the tool page as `user`. With a password, this device has the key; without, the page may ask for it. */
async function open(context, user, password, { fail, refuse = false } = {}) {
  const page = await context.newPage();
  if (fail) await page.route(fail, route => route.fulfill({ status: 500, json: {} }));
  await page.goto(origin + TOOL);
  await page.evaluate(async ({ user, password, refuse }) => {
    if (password) await WebGFAAppLogins.remember(user, password);
    window.jar = () => JSON.parse(localStorage['webgfa-test-jar'] ?? '{}');
    window.put = value => { localStorage['webgfa-test-jar'] = JSON.stringify(value); };
    const worker = { postMessage(message, [port]) {
      if (refuse) return port.postMessage({ ok: false, error: 'Unknown request.' });
      const cookies = jar();
      if (message.op === 'get') return port.postMessage({ ok: true, cookies });
      if (message.op === 'replace') put(message.cookies);
      else {
        for (const key of message.remove) delete cookies[key];
        put(Object.assign(cookies, message.set));
      }
      port.postMessage({ ok: true });
    } };
    const at = id => document.getElementById(id);
    window.sync = WebGFAAppLogins.appSync({ app: 'spotify-web', name: 'Spotify', domains: ['spotify.com'],
      ui: { username: user, status: at('status'), start: at('start'), setStatus() {} } });
    window.ready = sync.prepare().then(() => sync.restore({ active: worker })).then(() => 'open', error => 'refused: ' + error.message);
  }, { user, password, refuse });
  return page;
}
const ready = page => page.evaluate(() => window.ready);
const notNow = page => page.getByRole('button', { name: 'Not now' }).click();
const signIn = (page, value) => page.evaluate(value => {
  put({ session: value });
  localStorage['open.spotify.com@token'] = value;
}, value);
const held = page => page.evaluate(() => [jar().session ?? null, localStorage['open.spotify.com@token'] ?? null]);
const push = page => page.evaluate(() => sync.push());

/** What `name`'s copy on the server holds, read with this password. */
async function stored(name, password = PASSWORD) {
  if (!copy(name)) return 'none';
  const context = await device();
  const page = await context.newPage();
  await page.goto(origin + TOOL);
  const value = await page.evaluate(async ({ name, password, blob }) => {
    const key = await WebGFAAppLogins.deriveKey(name, password);
    try { return (await WebGFAAppLogins.decrypt(key, name, 'spotify-web', blob)).cookies.session ?? 'empty'; }
    catch { return 'unreadable'; }
  }, { name, password, blob: JSON.parse(copy(name).blob) });
  await context.close();
  return value;
}

/** A device where `name` synced a sign-in, then logged out of WebGFA. */
async function usedBy(name) {
  const context = await device(name);
  const page = await open(context, name, PASSWORD);
  assert.equal(await ready(page), 'open');
  await signIn(page, name + '-login');
  await push(page);
  await page.evaluate(() => WebGFAAppLogins.forget());
  await page.close();
  assert.equal(await stored(name), name + '-login');
  return context;
}

const COPY = '**/api/app-logins/spotify-web*';
const ALL = '**/api/app-logins**';
const snooze = (context, name) => context.addInitScript(key => localStorage.setItem(key, String(Date.now())),
  'webgfa-app-sync.snooze.' + name.toLowerCase());

test('another account never opens the sign-in left on a shared device, with or without sync', async () => {
  account('Alice'); account('Bob');
  for (const how of ['Not now', 'snoozed', 'copy not fetched', 'nothing fetched, old marker']) {
    const context = await usedBy('Alice');
    await login(context, 'Bob');
    if (how === 'snoozed') await snooze(context, 'Bob');
    // Pages from before the owner id marked devices with the name alone.
    if (how.endsWith('old marker')) await context.addInitScript(() => localStorage.removeItem('webgfa-app-sync.owner-id.spotify-web'));
    const fetching = how.includes('fetched');
    let page = await open(context, 'Bob', fetching && PASSWORD, { fail: how === 'copy not fetched' ? COPY : fetching && ALL });
    if (how === 'Not now') await notNow(page);
    assert.equal(await ready(page), 'open', how);
    assert.deepEqual(await held(page), [null, null], how);
    // Bob signs in to the app himself. Alice gets hers back, and Bob's never reaches her account.
    await signIn(page, 'Bob-login');
    await page.close();
    await login(context, 'Alice');
    page = await open(context, 'Alice', PASSWORD);
    assert.equal(await ready(page), 'open', how);
    assert.deepEqual(await held(page), ['Alice-login', 'Alice-login'], how);
    await push(page);
    assert.equal(await stored('Alice'), 'Alice-login', how);
    await context.close();
  }
});

test('a player keeps their own sign-in without a key or a connection', async () => {
  account('Carol');
  for (const how of ['Not now', 'snoozed', 'copy not fetched', 'nothing fetched, old marker', 'never marked']) {
    const context = await usedBy('Carol');
    if (how === 'snoozed') await snooze(context, 'Carol');
    if (how.endsWith('old marker')) await context.addInitScript(() => localStorage.removeItem('webgfa-app-sync.owner-id.spotify-web'));
    if (how === 'never marked') await context.addInitScript(() => {
      for (const key of Object.keys(localStorage)) if (key.startsWith('webgfa-app-sync.')) localStorage.removeItem(key);
    });
    const fetching = how.includes('fetched');
    const page = await open(context, 'Carol', fetching && PASSWORD, { fail: how === 'copy not fetched' ? COPY : fetching && ALL });
    if (!fetching && how !== 'snoozed') await notNow(page);
    assert.equal(await ready(page), 'open', how);
    assert.deepEqual(await held(page), ['Carol-login', 'Carol-login'], how);
    await context.close();
  }
});

test("the app stays closed when another account's sign-in can't be cleared", async () => {
  account('Dana'); account('Eli');
  const context = await usedBy('Dana');
  await login(context, 'Eli');
  let page = await open(context, 'Eli', PASSWORD, { refuse: true });
  assert.match(await ready(page), /^refused: WebGFA couldn't clear another account's Spotify sign-in/);
  assert.equal(await page.evaluate(() => localStorage['webgfa-app-sync.owner.spotify-web']), 'dana', 'it tries again next time');
  await page.close();
  // Dana might have been renamed to Eli, and the server can't say. Neither open it nor wipe it.
  page = await open(context, 'Eli', PASSWORD, { fail: ALL });
  assert.match(await ready(page), /^refused: WebGFA couldn't check whose Spotify sign-in/);
  assert.deepEqual(await held(page), ['Dana-login', 'Dana-login']);
  await page.close();
  page = await open(context, 'Eli', PASSWORD);
  assert.equal(await ready(page), 'open');
  assert.deepEqual(await held(page), [null, null]);
  await context.close();
});

test('a renamed account keeps its sign-ins on every device', async () => {
  account('Sam'); account('Kim');
  const school = await usedBy('Sam');
  const home = await device('Sam');
  let page = await open(home, 'Sam', PASSWORD);
  assert.equal(await ready(page), 'open');
  assert.deepEqual(await held(page), ['Sam-login', 'Sam-login']);
  await page.close();
  assert.equal(renameAccount('Sam', 'Samuel', { by: 'admin' }).ok, true);
  assert.equal(copy('Samuel'), undefined);

  page = await open(school, 'Samuel');
  await notNow(page);
  assert.equal(await ready(page), 'open');
  assert.deepEqual(await held(page), ['Sam-login', 'Sam-login'], 'not cleared while sync is off either');
  await page.close();
  for (const [name, context] of Object.entries({ school, home })) {
    page = await open(context, 'Samuel', PASSWORD);
    assert.equal(await ready(page), 'open', name);
    assert.deepEqual(await held(page), ['Sam-login', 'Sam-login'], name);
    await push(page);
    await page.close();
    assert.equal(await stored('Samuel'), 'Sam-login', name);
  }

  await login(school, 'Kim');
  page = await open(school, 'Kim', PASSWORD);
  assert.equal(await ready(page), 'open');
  assert.deepEqual(await held(page), [null, null], 'a different account still gets it cleared');
  await school.close();

  // Someone else takes the old name. The device at home is still marked with the renamed account's id.
  account('Sam2');
  assert.equal(renameAccount('Sam2', 'Sam', { by: 'admin' }).ok, true);
  await login(home, 'Sam2');
  await home.addInitScript(() => {
    const id = JSON.parse(localStorage['webgfa-app-sync.owner-id.spotify-web']).id;
    if (localStorage['webgfa-app-sync.owner.spotify-web'] !== 'samuel') return;
    localStorage['webgfa-app-sync.owner.spotify-web'] = 'sam';
    localStorage['webgfa-app-sync.owner-id.spotify-web'] = JSON.stringify({ name: 'sam', id });
  });
  page = await open(home, 'Sam', PASSWORD);
  assert.equal(await ready(page), 'open');
  assert.deepEqual(await held(page), [null, null], 'the same name on another account does not count');
  await home.close();
});

test('someone who takes over a deleted account\'s name never opens its sign-in, even when the check fails', async () => {
  account('Gus');
  const context = await usedBy('Gus');
  users.delete('Gus');
  account('Gus');
  let page = await open(context, 'Gus', PASSWORD, { fail: ALL });
  assert.match(await ready(page), /^refused: .*couldn't check whose/);
  assert.deepEqual(await held(page), ['Gus-login', 'Gus-login'], 'nothing is cleared before the check works');
  await page.close();
  page = await open(context, 'Gus', PASSWORD);
  assert.equal(await ready(page), 'open');
  assert.deepEqual(await held(page), [null, null]);
  await context.close();
});

test("the owner id follows a rename and isn't reused after the account is deleted", async () => {
  const owner = async name => (await site.inject({ url: '/api/app-logins', cookies: { uid: 's-' + name } })).json().owner;
  account('Fay');
  const id = await owner('Fay');
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.equal(await owner('Fay'), id);
  renameAccount('Fay', 'Faye', { by: 'admin' });
  assert.equal(await owner('Fay'), id, 'same session, new name');
  // An older release renames without knowing about the id.
  db.pragma('foreign_keys = OFF');
  db.prepare("UPDATE users SET username = 'Fern' WHERE username = 'Faye'").run();
  assert.equal(db.prepare("SELECT value FROM metadata WHERE key = 'app_owner:Fern'").pluck().get(), id);
  db.prepare("UPDATE users SET username = 'Faye' WHERE username = 'Fern'").run();
  db.pragma('foreign_keys = ON');
  users.delete('Faye');
  account('Faye');
  assert.match(await owner('Faye'), /^[0-9a-f-]{36}$/);
  assert.notEqual(await owner('Faye'), id);
});

test('a device with the old password leaves a newer copy alone', async () => {
  account('Gil');
  const old = await device('Gil');
  const tab = await open(old, 'Gil', PASSWORD);
  await ready(tab);
  await signIn(tab, 'old-login');
  await push(tab);
  await later();
  users.setPassword('Gil', 'changed-password');
  const changed = await device('Gil');
  const page = await open(changed, 'Gil', 'changed-password');
  await page.locator('#app-sync-password').fill('changed-password');
  await page.getByRole('button', { name: 'Turn on sync' }).click();
  assert.equal(await ready(page), 'open');
  await signIn(page, 'new-login');
  await push(page);
  assert.equal(await stored('Gil', 'changed-password'), 'new-login');
  const before = copy('Gil');
  for (const value of ['old-login-refreshed', 'old-login-again']) {
    await signIn(tab, value);
    await push(tab);
    assert.deepEqual(copy('Gil'), before);
  }
  await old.close();
  await changed.close();
});

test('two devices with the same password still merge', async () => {
  account('Hal');
  const [a, b] = [await device('Hal'), await device('Hal')];
  const first = await open(a, 'Hal', PASSWORD);
  await ready(first);
  await signIn(first, 'one');
  await push(first);
  const second = await open(b, 'Hal', PASSWORD);
  await ready(second);
  await later();
  await second.evaluate(() => put({ ...jar(), extra: 'from-second' }));
  await push(second);
  await later();
  await signIn(first, 'two');
  await push(first);
  assert.deepEqual(await first.evaluate(() => jar()), { session: 'two', extra: 'from-second' });
  assert.equal(await stored('Hal'), 'two');
  await a.close();
  await b.close();
});

test("a tab left open can't write into the account that logs in next", async () => {
  account('Ana'); account('Ben');
  await (await usedBy('Ben')).close();
  await later();
  const context = await device('Ana');
  const tab = await open(context, 'Ana', PASSWORD);
  await ready(tab);
  await signIn(tab, 'Ana-login');
  await push(tab);
  await login(context, 'Ben');
  const before = copy('Ben');
  await signIn(tab, 'Ana-login-2');
  await push(tab);
  assert.deepEqual(copy('Ben'), before);
  await login(context, 'Ana');
  await push(tab);
  assert.equal(await stored('Ana'), 'Ana-login', 'the tab stopped syncing');
  await context.close();
});

test("a tab left open doesn't upload what the next account signed in to", async () => {
  account('Ivy'); account('Jon');
  const context = await device('Ivy');
  const tab = await open(context, 'Ivy', PASSWORD);
  await ready(tab);
  await signIn(tab, 'Ivy-login');
  await push(tab);
  await login(context, 'Jon');
  const page = await open(context, 'Jon');
  await notNow(page);
  await ready(page);
  await signIn(page, 'Jon-login');
  await login(context, 'Ivy');
  await push(tab);
  assert.equal(await stored('Ivy'), 'Ivy-login');
  await context.close();
});

test("a tab left open doesn't replace its account's copy after the device was cleared in between", async () => {
  account('Una'); account('Vic');
  for (const how of ['Not now', 'copy not fetched']) {
    const context = await device('Una');
    const tab = await open(context, 'Una', PASSWORD);
    assert.equal(await ready(tab), 'open', how);
    await signIn(tab, 'Una-login');
    await push(tab);
    assert.equal(await stored('Una'), 'Una-login', how);
    const before = copy('Una');
    await login(context, 'Vic');
    let page = await open(context, 'Vic');
    await notNow(page);
    assert.equal(await ready(page), 'open', how);
    await page.close();
    await login(context, 'Una');
    page = how === 'Not now' ? await open(context, 'Una') : await open(context, 'Una', PASSWORD, { fail: COPY });
    if (how === 'Not now') await notNow(page);
    assert.equal(await ready(page), 'open', how);
    assert.deepEqual(await held(page), [null, null], how);
    await page.close();
    // The marker names Una again, but what this tab was syncing is gone.
    await push(tab);
    assert.deepEqual(copy('Una'), before, how);
    page = await open(context, 'Una', PASSWORD);
    assert.equal(await ready(page), 'open', how);
    assert.deepEqual(await held(page), ['Una-login', 'Una-login'], how);
    await signIn(page, 'Una-login-2');
    await push(page);
    assert.equal(await stored('Una'), 'Una-login-2', how + ': the new tab still syncs');
    await context.close();
  }
});

test('accounts named like the sync markers sync like any other', async () => {
  for (const name of ['owner', 'owner-id', 'snooze', 'cleared']) {
    account(name);
    const context = await device(name);
    let page = await open(context, name, PASSWORD);
    assert.equal(await ready(page), 'open', name);
    for (const value of ['one', 'two']) {
      await signIn(page, value);
      await push(page);
      assert.equal(await stored(name), value, name);
      await later();
    }
    await page.close();
    for (const fail of [undefined, COPY]) {
      page = await open(context, name, PASSWORD, { fail });
      assert.equal(await ready(page), 'open', name);
      assert.deepEqual(await held(page), ['two', 'two'], name);
      await page.close();
    }
    await context.close();
  }
  // Older pages wrote the account "owner"'s sync times over the marker. That sign-in is still its own.
  const context = await usedBy('owner');
  await snooze(context, 'owner');
  await context.addInitScript(() => {
    localStorage.removeItem('webgfa-app-sync.owner-id.spotify-web');
    localStorage['webgfa-app-sync.owner.spotify-web'] = JSON.stringify({ syncedAt: 1, hash: 'x' });
  });
  const page = await open(context, 'owner');
  assert.equal(await ready(page), 'open');
  assert.deepEqual(await held(page), ['owner-login', 'owner-login']);
  await context.close();
});

test('requests name the account they are for, and older pages still work', async () => {
  account('Kay'); account('Lou');
  const blob = { v: 1, iv: 'A'.repeat(16), ct: 'B'.repeat(24) };
  const send = (query, method = 'PUT') => site.inject({ method, url: '/api/app-logins/spotify-web' + query, cookies: { uid: 's-Kay' },
    payload: method === 'PUT' ? blob : undefined });
  assert.equal((await send('?base=0')).statusCode, 200, 'without a name, as older pages send it');
  const before = copy('Kay');
  for (const query of ['?user=Lou&base=99999999999999', '?user=Lou', '?user=', '?user=Kay&user=Lou']) {
    const refused = await send(query);
    assert.equal(refused.statusCode, 403, query);
    assert.equal(refused.json().wrongUser, true, query);
  }
  assert.equal((await send('?user=Lou', 'GET')).statusCode, 403);
  assert.deepEqual(copy('Kay'), before);
  assert.equal((await send('?user=kay', 'GET')).statusCode, 200, 'capitals are ignored');
  users.create({ username: 'KAY', password: PASSWORD, session_id: 's-KAY' });
  assert.equal((await send('?user=KAY', 'GET')).statusCode, 403, 'unless another account has that spelling');
  assert.equal((await send('?user=Kay&base=99999999999999')).statusCode, 200);
});

test('cookies that could not be cleared for good are not reported as cleared', { timeout: 60_000 }, async () => {
  const context = await device();
  const page = await context.newPage();
  const before = workerExtra;
  workerExtra = "\nIDBObjectStore.prototype.put = () => { throw new DOMException('Full', 'QuotaExceededError'); };\n";
  await page.goto(origin + TOOL);
  const answers = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.register('/scramjet/sw.js', { scope: '/scramjet/' });
    const worker = registration.installing ?? registration.waiting ?? registration.active;
    if (worker.state !== 'activated') await new Promise(done => worker.addEventListener('statechange', () => worker.state === 'activated' && done()));
    const ask = message => new Promise(done => {
      const channel = new MessageChannel();
      channel.port1.onmessage = event => done(event.data.ok);
      worker.postMessage({ type: 'webgfa-app-cookies', domains: ['spotify.com'], ...message }, [channel.port2]);
    });
    return [await ask({ op: 'get' }), await ask({ op: 'replace', cookies: {} })];
  });
  workerExtra = before;
  assert.deepEqual(answers, [true, false]);
  await context.close();
});

/** Runs `run` with the real proxy worker, whose cookie database can be told that storage is full. */
async function withRealWorker(run) {
  const before = workerExtra;
  workerExtra = `
    const realPut = IDBObjectStore.prototype.put;
    let full = false;
    IDBObjectStore.prototype.put = function (...args) {
      if (full) throw new DOMException('Full', 'QuotaExceededError');
      return realPut.apply(this, args);
    };
    self.addEventListener('message', ({ data, ports }) => {
      if (data?.type === 'test-full') { full = data.full; ports[0].postMessage({ ok: true }); }
    });`;
  const contexts = [];
  try {
    await run(async () => contexts[contexts.push(await device()) - 1]);
  } finally {
    workerExtra = before;
    for (const context of contexts) await context.close();
  }
}

/** One visit to the tool page with the real worker: what opened, and the app's cookies then. */
async function visit(context, name, { full = false, signIn } = {}) {
  await login(context, name);
  const page = await context.newPage();
  await page.goto(origin + TOOL);
  const result = await page.evaluate(async ({ name, password, full, signIn }) => {
    const registration = await navigator.serviceWorker.register('/scramjet/sw.js', { scope: '/scramjet/' });
    const worker = registration.installing ?? registration.waiting ?? registration.active;
    if (worker.state !== 'activated') await new Promise(done => worker.addEventListener('statechange', () => worker.state === 'activated' && done()));
    const ask = message => new Promise(done => {
      const channel = new MessageChannel();
      channel.port1.onmessage = event => done(event.data);
      registration.active.postMessage({ type: 'webgfa-app-cookies', domains: ['spotify.com'], ...message }, [channel.port2]);
    });
    await ask({ type: 'test-full', full });
    await WebGFAAppLogins.remember(name, password);
    const at = id => document.getElementById(id);
    const sync = WebGFAAppLogins.appSync({ app: 'spotify-web', name: 'Spotify', domains: ['spotify.com'],
      ui: { username: name, status: at('status'), start: at('start'), setStatus() {} } });
    const opened = await sync.prepare().then(() => sync.restore(registration)).then(() => 'open', error => 'refused: ' + error.message);
    if (signIn) await ask({ op: 'patch', remove: [], set: { session: { name: 'session', value: signIn, domain: '.spotify.com', path: '/' } } });
    const held = Object.values((await ask({ op: 'get' })).cookies).map(cookie => cookie.value);
    if (opened === 'open') await sync.push();
    return { opened, held };
  }, { name, password: PASSWORD, full, signIn });
  await page.close();
  return result;
}

/** The cookies in `name`'s copy on the server. */
async function synced(context, name) {
  const page = await context.newPage();
  await page.goto(origin + TOOL);
  const values = await page.evaluate(async ({ name, password, blob }) => {
    const key = await WebGFAAppLogins.deriveKey(name, password);
    return Object.values((await WebGFAAppLogins.decrypt(key, name, 'spotify-web', blob)).cookies).map(cookie => cookie.value);
  }, { name, password: PASSWORD, blob: JSON.parse(copy(name).blob) });
  await page.close();
  return values;
}

test('a clear that could not be saved leaves the first owner their sign-in, here and on the server', { timeout: 60_000 }, async () => {
  account('Nora'); account('Omar');
  await withRealWorker(async newDevice => {
    const context = await newDevice();
    assert.equal((await visit(context, 'Nora', { signIn: 'Nora-login' })).opened, 'open');
    assert.deepEqual(await synced(context, 'Nora'), ['Nora-login']);
    assert.match((await visit(context, 'Omar', { full: true })).opened, /^refused: WebGFA couldn't clear/);
    assert.deepEqual(await visit(context, 'Nora'), { opened: 'open', held: ['Nora-login'] });
    assert.deepEqual(await synced(context, 'Nora'), ['Nora-login']);
    // Once it can be saved, the clear goes through.
    assert.deepEqual(await visit(context, 'Omar'), { opened: 'open', held: [] });
  });
});

test("an account's own newer sign-in works for the visit when it could not be saved", { timeout: 60_000 }, async () => {
  account('Quinn');
  await withRealWorker(async newDevice => {
    const home = await newDevice(), school = await newDevice();
    assert.equal((await visit(school, 'Quinn', { signIn: 'old-login' })).opened, 'open');
    await later();
    assert.equal((await visit(home, 'Quinn', { signIn: 'home-login' })).opened, 'open');
    assert.deepEqual(await synced(home, 'Quinn'), ['home-login']);
    // One device has an older sign-in, the other none.
    for (const context of [school, await newDevice()]) {
      assert.deepEqual(await visit(context, 'Quinn', { full: true }), { opened: 'open', held: ['home-login'] });
      assert.deepEqual(await synced(context, 'Quinn'), ['home-login']);
    }
  });
});

test('an app only opens on an unmarked device once its owner is recorded', async () => {
  account('Pia');
  const full = context => context.addInitScript(() => {
    const real = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith('webgfa-app-sync.owner')) throw new DOMException('Full', 'QuotaExceededError');
      real.call(this, key, value);
    };
  });
  for (const password of [PASSWORD, undefined]) {
    const context = await device('Pia');
    await full(context);
    const page = await open(context, 'Pia', password);
    if (!password) await notNow(page);
    assert.match(await ready(page), /^refused: WebGFA couldn't save whose Spotify sign-in/);
    await context.close();
  }
  // A device that is already marked as this account's keeps opening.
  const context = await usedBy('Pia');
  await full(context);
  const page = await open(context, 'Pia', PASSWORD);
  assert.equal(await ready(page), 'open');
  assert.deepEqual(await held(page), ['Pia-login', 'Pia-login']);
  await context.close();
});

test('sync carries on when a deploy replaces the proxy worker mid-visit', { timeout: 60_000 }, async () => {
  account('Mia');
  const context = await device('Mia');
  const page = await context.newPage();
  await page.goto(origin + TOOL);
  await page.evaluate(async password => {
    window.registration = await navigator.serviceWorker.register('/scramjet/sw.js', { scope: '/scramjet/' });
    const starting = registration.installing ?? registration.waiting;
    if (starting) await new Promise(done => starting.addEventListener('statechange', () => starting.state === 'activated' && done()));
    await WebGFAAppLogins.remember('Mia', password);
    const at = id => document.getElementById(id);
    window.sync = WebGFAAppLogins.appSync({ app: 'spotify-web', name: 'Spotify', domains: ['spotify.com'],
      ui: { username: 'Mia', status: at('status'), start: at('start'), setStatus() {} } });
    await sync.prepare();
    await sync.restore(registration);
  }, PASSWORD);
  workerExtra = '\n// the next deploy\n';
  await page.evaluate(async () => {
    const replaced = new Promise(done => registration.addEventListener('updatefound', () => {
      const next = registration.installing;
      next.addEventListener('statechange', () => next.state === 'activated' && done());
    }));
    await registration.update();
    await replaced;
    await new Promise((done, fail) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = event => event.data.ok ? done() : fail(new Error(event.data.error));
      registration.active.postMessage({ type: 'webgfa-app-cookies', op: 'patch', domains: ['spotify.com'], remove: [],
        set: { session: { name: 'session', value: 'mid-visit', domain: '.spotify.com', path: '/' } } }, [channel.port2]);
    });
  });
  await push(page);
  assert.ok(copy('Mia'), 'uploaded on the first push');
  await context.close();
});
