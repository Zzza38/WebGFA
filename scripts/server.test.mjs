// Run with node --import tsx --test scripts/server.test.mjs.
// Starts the real server on a scratch copy and database, with a stand-in for Messages.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { WebSocket } from 'ws';

const root = resolve(import.meta.dirname, '..');
const dir = mkdtempSync(join(tmpdir(), 'webgfa-server-'));
const file = join(dir, 'synthetic.db');
const large = {};
let db, port, origin, child, output = '';

/** A made-up game file, stored the way the CDN cache stores it. */
function addPage(assets, key, text) {
  const bytes = Buffer.from(text);
  const hash = createHash('sha256').update(bytes).digest('base64url');
  mkdirSync(join(dir, 'cache', hash), { recursive: true });
  writeFileSync(join(dir, 'cache', hash, key.split('/').pop()), bytes);
  assets[key] = [bytes.length, hash];
  large['/games/' + key.replace('index.html', '')] = bytes;
}

async function start() {
  output = '';
  child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: dir, TMPDIR: tmpdir(), PORT: String(port), HOST: '127.0.0.1', WEBGFA_DB: file,
      WEBGFA_CHAT_DB: join(dir, 'no-chat.db'), WEBGFA_YTDLP: '/bin/false', WEBGFA_GAME_CACHE: join(dir, 'cache'), WEBGFA_GAME_CDN: 'http://127.0.0.1:9' },
  });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
  for (let i = 0; i < 300 && child.exitCode === null; i++) {
    if (await fetch(origin + '/api/version').then(r => r.ok, () => false)) return;
    await sleep(100);
  }
  throw new Error('The server did not start: ' + output);
}
const alive = async () => {
  assert.equal(child.exitCode, null, output);
  assert.equal((await fetch(origin + '/api/version')).status, 200, output);
};

/** fetch() tidies up paths, so odd ones go out as written. */
const get = (path, cookie) => new Promise((done, fail) => request({ host: '127.0.0.1', port, path, headers: cookie ? { cookie } : {} }, res => {
  const chunks = [];
  res.on('data', chunk => chunks.push(chunk)).on('end', () => done({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks), body: Buffer.concat(chunks).toString() }));
}).on('error', fail).end());

/** Opens a websocket upgrade by hand and returns the socket and whatever the server answered. */
async function upgrade(path, headers = '') {
  const socket = connect(port, '127.0.0.1');
  socket.on('error', () => {});
  await once(socket, 'connect');
  const answer = new Promise(done => { socket.once('data', data => done(data.toString())); sleep(3000, '', { ref: false }).then(done); });
  socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n${headers}\r\n`);
  return { socket, answer };
}

test.before(async () => {
  cpSync(join(root, 'src'), join(dir, 'src'), { recursive: true });
  copyFileSync(join(root, 'package.json'), join(dir, 'package.json'));
  const catalog = JSON.parse(readFileSync(join(root, 'games.json')));
  catalog.games['Big test game'] = '/games/downloaded/test-even/';
  writeFileSync(join(dir, 'games.json'), JSON.stringify(catalog));
  copyFileSync(join(root, 'default-config.json'), join(dir, 'config.json'));
  for (const name of ['node_modules', 'static']) symlinkSync(join(root, name), join(dir, name), 'dir');
  // Messages: a stand-in that keeps /api/chat/events open, like the real one.
  mkdirSync(join(dir, '.webgfa-chat/.next'), { recursive: true });
  writeFileSync(join(dir, '.webgfa-chat/.next/BUILD_ID'), 'test');
  mkdirSync(join(dir, 'chat'));
  writeFileSync(join(dir, 'chat/serve.cjs'), `const server = require('node:http').createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': open\\n\\n'); });
    server.listen(0, '127.0.0.1', () => process.send(server.address().port));
    process.on('disconnect', () => process.exit());`);
  // Two bytes per character, shifted by one byte in the second page, so an edge falls inside a character in one of them.
  const assets = JSON.parse(readFileSync(join(root, 'game-assets.json')));
  // Minecraft 1.8.8 has a whole page as text inside its script, like this one.
  const script = 'é'.repeat(350_000) + "'<html><head></head><body>text</body></html>'" + 'é'.repeat(350_000);
  addPage(assets, 'downloaded/test-even/index.html', `<!doctype html><html><head><title>Big</title></head><body class="x"><script>${script}</script></body></html>`);
  addPage(assets, 'downloaded/test-odd/index.html', `<!doctype html><html><head><title>Big!</title></head><body class="x"><script>${script}</script></body></html>`);
  addPage(assets, 'downloaded/test-ads/index.html', `<!doctype html><html><head></head><body class="x">${'é'.repeat(300_000)}<script src="https://api.gamemonetize.com/sdk.js"></script>${'é'.repeat(300_000)}</body></html>`);
  addPage(assets, 'downloaded/test-even/main.js', '// ' + randomBytes(4_000_000).toString('hex'));
  addPage(assets, 'roblox/index.html', '<!doctype html><html><head><title>Roblox</title></head><body></body></html>');
  writeFileSync(join(dir, 'game-assets.json'), JSON.stringify(assets));
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  port = probe.address().port;
  origin = 'http://127.0.0.1:' + port;
  await new Promise(done => probe.close(done));
  await start();
  db = new Database(file);
  db.prepare("INSERT INTO users (username, password, permissions, session_id) VALUES ('Boss', 'x', 'admin', 'boss-session')").run();
  db.prepare("INSERT INTO user_sessions VALUES ('boss-session', 'Boss', 1)").run();
});
test.after(() => {
  child?.kill('SIGKILL');
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

test('a missing page shows the 404 page and is not cached', async () => {
  const expected = readFileSync(join(root, 'static/404.html'), 'utf8');
  for (const path of ['/nope/', '/nope.html', '/games/nope/']) {
    const response = await get(path);
    assert.equal(response.status, 404, path);
    assert.match(response.headers['content-type'], /text\/html/, path);
    assert.equal(response.headers['cache-control'], 'no-store', path);
    assert.equal(response.body, expected, path);
  }
});

test('the reload check gives no cookie to a visitor without one', async () => {
  const response = await get('/api/reload-signal');
  assert.equal(response.status, 200);
  assert.equal(response.headers['set-cookie'], undefined);
});

test('odd spellings of a hidden path show guests nothing, and plain paths still work for admins', async () => {
  for (const path of ['/%2e/admin/', '/games/%2e%2e/admin/', '/admin//index.html', '/./admin/index.html', '//admin/index.html', '/%61dmin/',
    '/games/%72oblox/', '/games//roblox/index.html', '/games/roblox//index.html', '/games/roblox/']) {
    const response = await get(path);
    assert.equal(response.status, 404, path);
    assert.doesNotMatch(response.body, /<title>(?:Admin Panel|Roblox)/, path);
  }
  assert.equal((await get('/admin/')).status, 403);
  const admin = 'uid=boss-session';
  assert.match((await get('/admin/', admin)).body, /<title>Admin Panel/);
  assert.match((await get('/games/roblox/', admin)).body, /<title>Roblox/);
  // Roblox's own paths may be written any way they like. This one reaches its proxy, which refuses the host.
  assert.equal((await get('/games/roblox/play/not%2Dallowed.test/a%20b?__webgfa_roblox_ready=1', admin)).body, 'Blocked Roblox proxy host.');
  assert.equal((await get('/games/level%20devil//nothing.png')).status, 404);
});

test('a large game page gets the tags and keeps every other byte', async () => {
  for (const path of ['/games/downloaded/test-even/', '/games/downloaded/test-odd/']) {
    const { status, body, headers } = await get(path);
    assert.equal(status, 200, path);
    assert.ok(!body.includes('\ufffd'), 'no character was cut');
    assert.ok(!body.includes('<!-- "'), 'no placeholder left');
    assert.match(body, /<head>.*panic-key\.js.*<script>\/\/ WebGFA ad shield/);
    // Apart from the tags after <head> and at the end, this is the original page.
    const page = large[path].toString();
    const cut = page.indexOf('<title>');
    assert.ok(body.includes(page.slice(cut)), 'everything after the head is in one piece');
    assert.ok(body.startsWith(page.slice(0, cut)));
    if (path.includes('even')) assert.match(body.slice(-2000), /<\/html>.*data-save-game="Big%20test%20game"/);
    else {
      assert.match(headers.etag, /^W\/"html-/);
      assert.equal((await get(path)).headers.etag, headers.etag, 'the same page keeps its ETag');
    }
  }
  // An ad script in the middle is still swapped out.
  const ads = await get('/games/downloaded/test-ads/');
  assert.doesNotMatch(ads.body, /<script src="https:\/\/api\.gamemonetize/);
  assert.match(ads.body, /__webgfaAdShield\.blocked\("https:\/\/api\.gamemonetize/);
});

test('bad websocket requests are refused and never stop the server', async () => {
  const cookie = await upgrade('/ssh/', 'Cookie: uid=%\r\n');
  assert.match(await cookie.answer, /^HTTP\/1\.1 403/);
  await alive();
  const unknown = await upgrade('/nothing');
  assert.match(await unknown.answer, /^HTTP\/1\.1 404/);
  for (const path of ['/nothing', '/api/p2p/signal', '/ssh/', '/games/roblox/play/x']) {
    for (const wait of [0, 50]) {
      const { socket } = await upgrade(path);
      await sleep(wait);
      socket.resetAndDestroy();
    }
  }
  await sleep(300);
  await alive();
  // A bad cookie counts as no session on the self-play routes too.
  assert.notEqual((await get('/sdk/rookery.mjs', 'uid=%')).status, 500);
});

test('leaving in the middle of a big game file never stops the server', async () => {
  for (const path of ['/games/downloaded/test-even/main.js', '/games/downloaded/test-even/', '/games/downloaded/test-odd/']) {
    for (const encoding of ['identity', 'br']) {
      await Promise.all(Array.from({ length: 6 }, async () => {
        const req = request({ host: '127.0.0.1', port, path, headers: { 'accept-encoding': encoding } }).on('error', () => {}).end();
        const [response] = await once(req, 'response');
        assert.equal(response.statusCode, 200);
        response.on('error', () => {});
        await once(response, 'data');
        response.destroy();
      }));
    }
  }
  await sleep(300);
  await alive();
});

test('a restart is quick with sockets and a chat stream open', async () => {
  const stream = request({ host: '127.0.0.1', port, path: '/api/chat/events', headers: { cookie: 'uid=boss-session' } }).on('error', () => {}).end();
  const [response] = await once(stream, 'response');
  response.on('error', () => {});
  await once(response, 'data');
  const sockets = ['/api/p2p/signal', '/wisp/'].map(path =>
    new WebSocket(origin.replace('http', 'ws') + path, { origin, headers: { cookie: 'uid=boss-session' } }).on('error', () => {}));
  await Promise.all(sockets.map(socket => once(socket, 'open')));
  const before = Date.now();
  child.kill('SIGTERM');
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, output);
  assert.ok(Date.now() - before < 1500, `took ${Date.now() - before} ms`);
});
