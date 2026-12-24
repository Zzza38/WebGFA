// Run with node --import tsx --test scripts/roblox-proxy.test.mjs.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { chromium } from 'playwright';

const dir = mkdtempSync(join(tmpdir(), 'roblox-proxy-'));
process.env.WEBGFA_DB = join(dir, 'test.db');
const seen = [];
const inline = 'const u = new URL(location.href); const b = URL.createObjectURL(blob);';
const landing = 'a=nG.location.pathname;b=n4.location.pathname===c;d=window.location.pathname;e.location.pathname=f;g=h.i.location.pathname;';
const upstream = createServer((req, res) => {
  seen.push({ host: req.headers.host, url: req.url, cookie: req.headers.cookie });
  if (req.url.endsWith('-SduiLandingPage.js')) return res.setHeader('content-type', 'text/javascript').end(landing);
  if (req.url.startsWith('/page')) {
    res.setHeader('content-type', 'text/html');
    res.setHeader('set-cookie', 'GuestData=UserID=-1; domain=.roblox.com; path=/');
    return res.end(`<html><head><style>a{background:url(/a.png)}</style></head><body><script type="x">${inline}</script></body></html>`);
  }
  res.setHeader('content-type', 'application/json').end('{}');
});
await new Promise(done => upstream.listen(0, '127.0.0.1', done));
const direct = https.request;
https.request = (options, callback) => request({ ...options, hostname: '127.0.0.1', port: upstream.address().port }, callback);
syncBuiltinESMExports();
const { db, users } = await import('../src/database.ts');
const { registerRobloxWebPlay, ROBLOX_PREFIX } = await import('../src/roblox.ts');
users.create({ username: 'admin', password: 'x', permissions: 'admin', session_id: 'admin-session' });
const app = Fastify();
await app.register(cookie);
registerRobloxWebPlay(app);
const origin = await app.listen({ host: '127.0.0.1', port: 0 });
test.after(async () => {
  https.request = direct;
  syncBuiltinESMExports();
  upstream.closeAllConnections();
  upstream.close();
  app.server.closeAllConnections();
  await app.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
const WWW = ROBLOX_PREFIX + '/www.roblox.com';
const get = url => app.inject({ url, headers: { cookie: 'uid=admin-session' } });

test('Roblox gets the query exactly as the page wrote it, without the ready flag', async () => {
  const flag = '__webgfa_roblox_ready=1';
  for (const query of ['?v', '?q=a%20b&t=1~2&s=(x)', '?Signature=ab~cd-_&K=*', '', '?a=1&&b']) {
    await get(WWW + '/a' + query);
    assert.equal(seen.at(-1).url, '/a' + query);
  }
  for (const [query, expected] of [[`?${flag}`, ''], [`?v&q=a%20b&${flag}`, '?v&q=a%20b'], [`?${flag}&t=1~2`, '?t=1~2']]) {
    await get(WWW + '/a' + query);
    assert.equal(seen.at(-1).url, '/a' + expected);
  }
  for (const path of ['/../example.org/x', '/example.org/x', '/..%2f/x']) {
    const count = seen.length;
    // inject() tidies up paths, so these go out as written.
    const status = await new Promise((done, fail) => request(origin, { path: ROBLOX_PREFIX + path, headers: { cookie: 'uid=admin-session' } },
      res => { res.resume(); done(res.statusCode); }).on('error', fail).end());
    assert.equal(status, 400, path);
    assert.equal(seen.length, count);
  }
});

test('Roblox pages keep URL() in scripts, and url() in styles goes through the proxy', async () => {
  const { body } = await get(WWW + '/page');
  assert.ok(body.includes(inline), body);
  assert.ok(body.includes(`url(${WWW}/a.png)`), body);
});

test('the landing script sees its own path whatever Roblox calls window', async () => {
  const { body } = await get(ROBLOX_PREFIX + '/js.rbxcdn.com/abc-SduiLandingPage.js');
  const wrap = read => `window.__webgfaRobloxPathname(${read})`;
  assert.equal(body, `a=${wrap('nG.location.pathname')};b=${wrap('n4.location.pathname')}===c;d=${wrap('window.location.pathname')};e.location.pathname=f;g=h.i.location.pathname;`);
});

test('a Roblox page reads its own paths and shares cookies with the server', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.route(url => url.hostname !== '127.0.0.1', route => route.abort());
  await context.addCookies([{ name: 'uid', value: 'admin-session', url: origin }]);
  const page = await context.newPage();
  // The first visit installs the service worker, then moves to the page itself.
  await page.goto(origin + WWW + '/page/');
  await page.waitForURL(/__webgfa_roblox_ready/);
  await page.waitForFunction(() => typeof window.__webgfaRobloxPathname === 'function' && document.readyState === 'complete');

  assert.deepEqual(await page.evaluate(() => {
    const link = document.createElement('a');
    const read = href => { link.setAttribute('href', href); return link.pathname; };
    const empty = link.pathname;
    const about = read('/about');
    const real = link.outerHTML;
    const others = [read('https://example.org/games/x/'), read('mailto:a@example.org'), read('/communities/7/')];
    link.pathname = '/changed';
    return { empty, about, real, others, path: window.__webgfaRobloxPathname(location.pathname), odd: [undefined, '', '/x'].map(window.__webgfaRobloxPathname) };
  }), {
    empty: '', about: '/about', real: `<a href="${origin}${WWW}/about"></a>`,
    others: ['/games/x/', 'a@example.org', '/communities/7/'], path: '/page/', odd: [undefined, '', '/x'],
  });

  const cookies = () => page.evaluate(() => document.cookie);
  const sent = async host => {
    await page.evaluate(url => fetch(url).then(r => r.text()), `${origin}${ROBLOX_PREFIX}/${host}/v1`);
    assert.equal(seen.at(-1).host, host);
    return seen.at(-1).cookie;
  };
  assert.equal(await cookies(), 'GuestData=UserID=-1');
  await page.evaluate(() => { document.cookie = 'GuestData=UserID=5; domain=.Roblox.com; path=/'; });
  assert.equal(await cookies(), 'GuestData=UserID=5');
  assert.equal(await sent('apis.roblox.com'), 'GuestData=UserID=5');
  await page.evaluate(() => { document.cookie = 'GuestData=; domain=roblox.com; path=/; max-age=0'; });
  assert.equal(await cookies(), '');
  // Pages used to keep every script cookie under their own host. Such a copy must not outlive a new write or a delete.
  const oldCopy = () => context.addCookies([{
    name: 'rblx1_' + Buffer.from(JSON.stringify(['www.roblox.com', 'Theme', '/'])).toString('base64url'),
    value: 'old', domain: '127.0.0.1', path: ROBLOX_PREFIX + '/', sameSite: 'Lax',
  }]);
  await oldCopy();
  assert.equal(await cookies(), 'Theme=old');
  await page.evaluate(() => { document.cookie = 'Theme=new; domain=.roblox.com; path=/'; });
  assert.equal(await cookies(), 'Theme=new');
  assert.equal(await sent('www.roblox.com'), 'Theme=new');
  await oldCopy();
  await page.evaluate(() => { document.cookie = 'Theme=; domain=.roblox.com; path=/; max-age=0'; });
  assert.equal(await cookies(), '');
  assert.equal(await sent('www.roblox.com'), undefined);
  // No domain, or one the page may not use, keeps the cookie on this host.
  await page.evaluate(() => { document.cookie = 'A=1'; document.cookie = 'B=2; domain=rbxcdn.com'; document.cookie = 'C=3; domain=example.org'; });
  assert.equal(await cookies(), 'A=1; B=2; C=3');
  assert.equal(await sent('apis.roblox.com'), undefined);
  assert.equal(await sent('www.roblox.com'), 'A=1; B=2; C=3');
});
