// Run with node --import tsx --test scripts/unkrillion.test.mjs.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';

const dir = mkdtempSync(join(tmpdir(), 'unkrillion-'));
process.env.WEBGFA_DB = join(dir, 'test.db');
const { db, users } = await import('../src/database.ts');
const { registerUnkrillion, rewriteUnkrillionScript, PREFIX } = await import('../src/unkrillion.ts');
test.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

test('Unkrillion scripts see paths without the prefix, keep links inside it, and load no ads', () => {
  const app = [
    'const a=/^\\/archive\\/(\\d+)\\/?$/.exec(location.pathname);',
    'b=location.pathname.replace(/\\/$/,``)===`/archive`;',
    'window.history.replaceState(null,``,`${window.location.pathname}?x`);',
    'onClick:()=>location.href=`/`,onChange:e=>{location.href=`/?puzzle=${e}`};',
    'let n=be(location.origin,e);r.fillText(location.origin.replace(/^https?:\\/\\//,``));',
    't.contentWindow.location.href;x.location.pathname;',
    'function h(){if(f(),p=!0,document.documentElement.classList.toggle(`ads-on`,p),!p)return}',
    'var s=`https://hb.vntsm.com/v4/live/vms/sites/unkrillion.io/index.js`;',
  ].join('\n');
  const out = rewriteUnkrillionScript('/assets/index-x.js', app);
  const run = (pathname, code) => new Function('location', 'window', 'history', `return ${code}`)({ pathname, origin: 'https://webgfa.test' }, { location: { pathname } }, {});
  const from = out.indexOf('(location.pathname.replace(');
  const strip = out.slice(from, out.indexOf('||"/")', from) + 6);
  assert.equal(run(PREFIX + '/archive/12', strip), '/archive/12');
  assert.equal(run(PREFIX, strip), '/');
  assert.equal(run(PREFIX + '/', strip), '/');
  assert.equal(run('/elsewhere', strip), '/elsewhere');
  assert.equal(out.split(strip).length - 1, 3, 'every read of the path is rewritten');
  assert.match(out, /location\.href=`\/games\/unkrillion\/play\/`/);
  assert.match(out, /location\.href=`\/games\/unkrillion\/play\/\?puzzle=/);
  assert.match(out, /be\("https:\/\/unkrillion\.io",e\)/);
  assert.match(out, /t\.contentWindow\.location\.href;x\.location\.pathname;/, 'properties of other objects are left alone');
  assert.match(out, /p=!1,document\.documentElement\.classList\.toggle\(`ads-on`,p\)/);
  assert.doesNotMatch(out, /vntsm/);
});

test('the Unkrillion proxy rewrites pages and scripts, renames cookies and records rounds', async t => {
  const seen = [];
  const timeouts = {};
  let js = 'if(location.pathname===`/unlimited`)location.href=`/`;';
  const upstream = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => body += chunk).on('end', () => {
      seen.push({ method: req.method, url: req.url, origin: req.headers.origin, cookie: req.headers.cookie, inm: req.headers['if-none-match'], body });
      if (req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html', 'x-frame-options': 'DENY', 'content-security-policy': "frame-ancestors 'none'" });
        res.end('<html><head></head><body><a href="/unlimited">U</a><a href="https://unkrillion.io/about">A</a></body></html>');
      } else if (req.url.startsWith('/assets/')) {
        res.writeHead(200, { 'content-type': 'text/javascript', etag: '"js"', 'cache-control': 'public, max-age=31536000, immutable' });
        res.end(js);
      } else if (req.url === '/api/puzzle/today') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ puzzle: { id: 41, date: new Date().toISOString().slice(0, 10) } }));
      } else if (req.url === '/api/player') {
        res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': '__Host-unkrillion=abc; Path=/; HttpOnly; SameSite=Strict; Secure' });
        res.end('{"ok":true}');
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        const { roundIndex } = JSON.parse(body);
        res.end(JSON.stringify({ judgment: { rarity_tier: 'rare' }, points: 60, roundIndex }));
      }
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const mock = t.mock.method(https, 'request', (options, callback) => {
    assert.equal(options.hostname, 'unkrillion.io');
    timeouts[options.path] = options.timeout;
    return request({ ...options, hostname: '127.0.0.1', port: upstream.address().port }, callback);
  });
  syncBuiltinESMExports();
  const app = Fastify();
  t.after(async () => { mock.mock.restore(); syncBuiltinESMExports(); await app.close(); upstream.closeAllConnections(); upstream.close(); });
  registerUnkrillion(app);

  const page = await app.inject({ url: PREFIX + '/' });
  assert.equal(page.headers['x-frame-options'], undefined);
  assert.equal(page.headers['content-security-policy'], undefined);
  assert.match(page.body, /__webgfa-sw\.js/);
  assert.match(page.body, /"krillion\.io":"\/games\/krillion\/"/, 'Krillion links open WebGFA\'s Krillion');
  assert.match(page.body, /href="\/games\/unkrillion\/play\/unlimited"/);
  assert.match(page.body, /href="\/games\/unkrillion\/play\/about"/);

  const script = await app.inject({ url: PREFIX + '/assets/index-abc.js', headers: { 'if-none-match': '"js"' } });
  assert.equal(script.statusCode, 200, 'the tag of the original file never answers 304');
  assert.equal(seen.at(-1).inm, undefined);
  const { etag } = script.headers;
  assert.match(etag, /^W\/"[\w-]{27}"$/);
  assert.match(script.body, /location\.href=`\/games\/unkrillion\/play\/`/);
  assert.equal(script.headers['cache-control'], 'public, max-age=3600');
  for (const known of [etag, etag.slice(2), `"other", ${etag}`, '*']) {
    const again = await app.inject({ url: PREFIX + '/assets/index-abc.js', headers: { 'if-none-match': known } });
    assert.equal(again.statusCode, 304, known);
    assert.equal(again.body, '');
    assert.equal(again.headers['content-length'], undefined);
    assert.equal(again.headers.etag, etag);
    assert.equal(again.headers['cache-control'], 'public, max-age=3600');
  }
  js += '//new';
  const changed = await app.inject({ url: PREFIX + '/assets/index-abc.js', headers: { 'if-none-match': etag } });
  assert.equal(changed.statusCode, 200, 'a changed script is sent again');
  assert.notEqual(changed.headers.etag, etag);

  const worker = await app.inject({ url: PREFIX + '/__webgfa-sw.js' });
  assert.equal(worker.headers['service-worker-allowed'], PREFIX + '/');
  assert.match(worker.body, /"unkrillion\.io"/);

  const player = await app.inject({ method: 'POST', url: PREFIX + '/api/player', headers: { origin: 'https://webgfa.test', 'content-type': 'application/json' }, payload: '{"turnstileToken":""}' });
  assert.equal(seen.at(-1).origin, 'https://unkrillion.io', 'Unkrillion only accepts its own origin');
  assert.match(String(player.headers['set-cookie']), /^unk___Host-unkrillion=abc; Path=\/games\/unkrillion\/play\/; SameSite=None; Secure; HttpOnly/);

  // A guest plays today's puzzle: the server records it from the judge's answers.
  const guest = 'GUEST-ACCOUNT-unkrillion-test';
  const cookie = `uid=${guest}; unk___Host-unkrillion=abc`;
  await app.inject({ url: PREFIX + '/api/puzzle/today', headers: { cookie } });
  assert.equal(seen.at(-1).cookie, '__Host-unkrillion=abc', 'only Unkrillion\'s own cookies go upstream');
  for (let roundIndex = 0; roundIndex < 7; roundIndex++) {
    await app.inject({ method: 'POST', url: PREFIX + '/api/round/submit', headers: { cookie, 'content-type': 'application/json' },
      payload: JSON.stringify({ puzzleId: 41, roundIndex, question: 'q' }) });
  }
  await new Promise(resolve => setTimeout(resolve, 50));
  const best = db.prepare("SELECT value FROM lb_current WHERE board = 'unkrillion' AND stat = 'best' AND player LIKE 'guest:%'").get();
  assert.equal(best?.value, 420);
  assert.equal(db.prepare("SELECT mode FROM unkrillion_runs WHERE run_id = 'puzzle:41'").get().mode, 'daily');
  assert.ok(users);
  // The game waits 55 seconds for its judge.
  assert.equal(timeouts['/api/round/submit'], 60_000);
  assert.equal(timeouts['/'], 20_000);
});

test('a proxied game can wait longer for its API than for its pages', async t => {
  const { registerProxiedGame } = await import('../src/proxied-game.ts');
  const upstream = createServer((_, res) => { setTimeout(() => res.setHeader('content-type', 'application/json').end('{}'), 400); });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const mock = t.mock.method(https, 'request', (options, callback) =>
    request({ ...options, hostname: '127.0.0.1', port: upstream.address().port }, callback));
  syncBuiltinESMExports();
  const app = Fastify();
  t.after(async () => { mock.mock.restore(); syncBuiltinESMExports(); await app.close(); upstream.closeAllConnections(); upstream.close(); });
  const game = { name: 'Slow', upstream: 'slow.test', cookieTag: 'slow_', background: '#000', assetPrefix: '/assets/' };
  registerProxiedGame(app, { ...game, prefix: '/quick', apiTimeout: 100 });
  registerProxiedGame(app, { ...game, prefix: '/patient' });
  assert.equal((await app.inject({ url: '/quick/api/judge' })).statusCode, 502);
  assert.equal((await app.inject({ url: '/quick/page' })).statusCode, 200);
  assert.equal((await app.inject({ url: '/patient/api/judge' })).statusCode, 200);
});
