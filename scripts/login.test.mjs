// Run with node --import tsx --test scripts/login.test.mjs.
import assert from 'node:assert/strict';
import { copyFileSync, cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import formbody from '@fastify/formbody';
import serveStatic from '@fastify/static';
import { chromium } from 'playwright';

test('WebGFA session confirmation', async t => {
  const root = resolve(import.meta.dirname, '..');
  const dir = mkdtempSync(join(tmpdir(), 'webgfa-login-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(join(root, 'src'), join(dir, 'src'), { recursive: true });
  for (const name of ['package.json', 'games.json']) copyFileSync(join(root, name), join(dir, name));
  copyFileSync(join(root, 'default-config.json'), join(dir, 'config.json'));
  for (const name of ['node_modules', 'static']) symlinkSync(join(root, name), join(dir, name), 'dir');
  process.env.WEBGFA_DB = join(dir, 'synthetic.db');
  const { db, users } = await import(pathToFileURL(join(dir, 'src/database.ts')));
  const { handleLogin, handleApiRequest } = await import(pathToFileURL(join(dir, 'src/api.ts')));
  users.create({ username: 'Student', password: 'synthetic' });
  const site = Fastify();
  const bucket = Fastify();
  const local = { host: '127.0.0.1', port: 0 };
  const source = file => readFileSync(join(root, 'static', file), 'utf8');
  bucket.get('/index.html', (_, reply) => reply.type('text/html').send('<script>navigator.serviceWorker.register("/sw.js")</script>'));
  bucket.get('/sw.js', (_, reply) => reply.type('text/javascript').send(
    source('assets/sw/launcher.js').replaceAll('https://webgfa.ziona.dev', origin)));
  const launcher = (await bucket.listen(local)).replace('127.0.0.1', 'bucket.s3.localhost');
  process.env.WEBGFA_LAUNCHER_ORIGIN = launcher;
  const { registerLauncher } = await import(pathToFileURL(join(dir, 'src/launcher.ts')));
  registerLauncher(site);
  await site.register(cookie);
  await site.register(formbody);
  await site.register(serveStatic, { root: join(root, 'static') });
  const { registerMessageBoard } = await import(pathToFileURL(join(dir, 'src/message-board.ts')));
  registerMessageBoard(site);
  let posts = 0, checks = 0;
  site.post('/login', (req, reply) => { posts++; return handleLogin(req, reply); });
  site.get('/api/get-user', (req, reply) => { checks++; return handleApiRequest(req, reply); });
  site.post('/api/logout', handleApiRequest);
  site.get('/assets/js/app-logins.js', (_, reply) => reply.type('text/javascript').send(
    'self.WebGFAAppLogins = { deriveKey: async () => null };'));
  site.get('/assets/sw/offline.js', (_, reply) => reply.code(404).send());
  site.get('/', (_, reply) => reply.type('text/html').send('<h1>Catalog</h1>'));
  site.get('/tools/messages/', (_, reply) => reply.type('text/html').send('<h1>Messages</h1>'));
  for (const path of ['/stale', '/offline']) {
    site.get(path, (_, reply) => reply.type('text/html').send(`
      <meta name="webgfa-user" content="guest">
      ${path === '/offline' ? '<meta name="webgfa-catalog" data-public="offline">' : ''}
      <body><script src="/assets/js/site.js"></script><nav class="wg-nav"><a href="/login/">Login</a></nav>
      ${path === '/stale' ? '<script src="/assets/js/account-nudge.js"></script>' : ''}`));
  }
  const origin = await site.listen(local);
  const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined, args: [
    '--no-proxy-server', '--host-resolver-rules=MAP bucket.s3.localhost 127.0.0.1, EXCLUDE 127.0.0.1, MAP * ~NOTFOUND',
  ] });
  t.after(async () => { await browser.close(); await Promise.all([site.close(), bucket.close()]); db.close(); });
  async function device() {
    const context = await browser.newContext({ viewport: { width: 1043, height: 700 } });
    context.setDefaultTimeout(10000);
    await context.route('**/*', route => [origin, launcher].includes(new URL(route.request().url()).origin)
      ? route.continue() : route.abort());
    return context.newPage();
  }
  const who = page => page.evaluate(async () => (await (await fetch('/api/get-user', { cache: 'no-store' })).json()).user);
  async function submit(page, url = origin + '/login/') {
    await page.goto(url);
    await page.locator('#username').fill('student');
    await page.locator('#password').fill('synthetic');
    await page.getByRole('button', { name: 'Log in' }).click();
  }
  const first = await device(), second = await device();
  await t.test('two independent devices stay signed in, logout affects just one', async () => {
    await submit(first, origin + '/login/?next=/tools/messages/');
    await first.getByRole('heading', { name: 'Messages' }).waitFor();
    await submit(second);
    await second.getByRole('heading', { name: 'Catalog' }).waitFor();
    assert.equal(await who(first), 'Student');
    assert.equal(await who(second), 'Student');
    await second.evaluate(() => fetch('/api/logout', { method: 'POST' }).then(() => undefined));
    assert.equal(await who(second), 'guest');
    assert.equal(await who(first), 'Student');
    const anonymous = await site.inject({ url: '/api/get-user' });
    assert.equal(anonymous.headers['set-cookie'], undefined);
    assert.match(anonymous.headers['cache-control'], /no-store/);
  });
  await t.test('logging in from the message board returns to the composer', async () => {
    const page = await device();
    await page.goto(origin + '/board/');
    const link = await page.locator('#guest a').getAttribute('href');
    await submit(page, origin + link);
    await page.getByRole('button', { name: 'New post' }).click();
    await page.locator('#composer').waitFor();
    assert.equal(page.url(), origin + '/board/');
    assert.equal(await page.locator('#composer #username').innerText(), '@Student');
  });
  await t.test('public offline HTML and a stale guest page preserve the signed-in nav', async () => {
    await first.goto(origin + '/offline');
    assert.equal(await first.locator('.wg-nav a').isVisible(), false);
    assert.equal(await first.evaluate(() => localStorage.getItem('webgfa-signed-in')), '1');
    await first.goto(origin + '/stale');
    assert.equal(await first.evaluate(() => window.WebGFA.getUser()), 'Student');
    assert.equal(await first.locator('.signup-modal').count(), 0);
    assert.equal(await first.locator('.wg-nav a').isVisible(), false);
  });
  await t.test('a failed account check keeps the nav hint and does not cache the failure', async () => {
    await first.route(origin + '/api/get-user', route => route.fulfill({ status: 503 }), { times: 1 });
    assert.equal(await first.evaluate(() => window.WebGFA.getUser(true)), null);
    assert.equal(await first.evaluate(() => localStorage.getItem('webgfa-signed-in')), '1');
    assert.equal(await first.evaluate(() => window.WebGFA.getUser()), 'Student');
  });
  await t.test('a successful response without a saved cookie stays on login and explains storage', async () => {
    const page = await device();
    await page.route(origin + '/login', route => route.fulfill({ status: 200, body: 'Login successful' }));
    await submit(page);
    await page.locator('#alertText').filter({ hasText: 'Allow cookies' }).waitFor();
    assert.equal(page.url(), origin + '/login/');
    assert.ok(await page.locator('button[type=submit]').isEnabled());
    if (process.env.LOGIN_SCREENSHOT) await page.locator('.wg-panel').screenshot({ path: process.env.LOGIN_SCREENSHOT });
  });
  await t.test('a temporary confirmation failure retries the read without resubmitting', async () => {
    const page = await device();
    const before = posts, beforeChecks = checks;
    await page.route(origin + '/api/get-user', route => route.fulfill({ status: 503 }), { times: 1 });
    await submit(page);
    await page.getByRole('heading', { name: 'Catalog' }).waitFor();
    assert.equal(posts - before, 1);
    assert.equal(checks - beforeChecks, 1);
    assert.equal(await who(page), 'Student');
  });
  await t.test("a space after the username still logs in, also when the account header can't be read", async () => {
    for (const hidden of [false, true]) {
      const page = await device();
      if (hidden) await page.route(origin + '/login', async route => {
        const response = await route.fetch();
        const headers = response.headers();
        delete headers['x-webgfa-username'];
        await route.fulfill({ response, headers });
      });
      await page.goto(origin + '/login/');
      await page.locator('#username').fill('Student ');
      await page.locator('#password').fill('synthetic');
      await page.getByRole('button', { name: 'Log in' }).click();
      await page.getByRole('heading', { name: 'Catalog' }).waitFor();
      assert.equal(await who(page), 'Student');
    }
  });
  await t.test('failed and mismatched reads never report success', async () => {
    for (const [result, text] of [[{ status: 503 }, "couldn't confirm"], [{ json: { user: 'Another' } }, 'different account']]) {
      const page = await device();
      await page.route(origin + '/api/get-user', route => route.fulfill(result));
      await submit(page);
      await page.locator('#alertText').filter({ hasText: text }).waitFor();
      assert.equal(page.url(), origin + '/login/');
    }
  });
  await t.test('the launcher confirms its own partition and leaves direct access independent', async () => {
    const page = await device();
    await page.goto(launcher + '/index.html');
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    await submit(page, launcher + '/login/');
    // This tab is not inside the launcher's frame, so the worker sends its move to / back to the launcher page.
    await page.waitForURL(launcher + '/index.html');
    assert.equal(await who(page), 'Student');
    await page.goto(origin);
    assert.equal(await who(page), 'guest');
    await page.goto(launcher + '/index.html');
    assert.equal(await who(page), 'Student');
  });
});
