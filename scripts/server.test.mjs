// Run with node --import tsx --test scripts/server.test.mjs.
// Starts the real server on a scratch copy and database, with a stand-in for Messages.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { runInNewContext } from 'node:vm';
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
// A site name with everything that could break out of the script it is written into.
const siteName = `Sam's "Games" \\ </script> <!-- $& $' é`;
// Stands in for the CDN. It has nothing, and remembers what it was asked for.
const cdnRequests = [];
const cdn = createServer((req, res) => { cdnRequests.push(req.url); res.writeHead(404).end(); });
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

/** Pages where "<body>" is also written somewhere that is not a tag. */
const tagPages = {
  plain: '<!doctype html><html><head></head><body><p>game</p></body></html>',
  comment: '<!doctype html><html><head></head><!-- <body> goes here --><body><p>game</p></body></html>',
  string: `<!doctype html><html><head><script>var page = "<html><head></head><body></body>";</script></head><body><p>game</p></body></html>`,
  scriptcomment: '<!doctype html><html><head><script>// <body> is rotated\nwindow.ran = true;</script></head><body><p>game</p></body></html>',
  styled: '<!doctype html><html><head></head><body style="margin:0"><script>var page = "<body>";</script><p>game</p></body></html>',
  headless: '<!doctype html><script>var page = "<body class=x>";</script><body class="y"><p>game</p></body>',
};
/** Penguin.io, a real catalog game with a dot in its folder name. */
const dottedGame = '/games/bundle-files/0bcc8a89a1a0f46f40eb/conformance/1.7/index.html';

async function start() {
  output = '';
  child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: dir, TMPDIR: tmpdir(), PORT: String(port), HOST: '127.0.0.1', WEBGFA_DB: file,
      WEBGFA_CHAT_DB: join(dir, 'no-chat.db'), WEBGFA_YTDLP: '/bin/false', WEBGFA_GAME_CACHE: join(dir, 'cache'), WEBGFA_GAME_CDN: 'http://127.0.0.1:' + cdn.address().port },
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
const get = (path, cookie, method = 'GET', headers = {}) => new Promise((done, fail) => request({ host: '127.0.0.1', port, path, method, headers: cookie ? { cookie, ...headers } : headers }, res => {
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
  cdn.listen(0, '127.0.0.1');
  await once(cdn, 'listening');
  cpSync(join(root, 'src'), join(dir, 'src'), { recursive: true });
  copyFileSync(join(root, 'package.json'), join(dir, 'package.json'));
  const catalog = JSON.parse(readFileSync(join(root, 'games.json')));
  catalog.games['Big test game'] = '/games/downloaded/test-even/';
  writeFileSync(join(dir, 'games.json'), JSON.stringify(catalog));
  const config = JSON.parse(readFileSync(join(root, 'default-config.json')));
  config['client-config'].name = siteName;
  writeFileSync(join(dir, 'config.json'), JSON.stringify(config));
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir');
  // A copy, because the test for a new release changes its files. Local game files stay out.
  cpSync(join(root, 'static'), join(dir, 'static'), { recursive: true, filter: source => source !== join(root, 'static/games') });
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
  for (const [name, page] of Object.entries(tagPages)) addPage(assets, `test-${name}/index.html`, page);
  addPage(assets, 'test-links/index.html', '<!doctype html><html><head><link rel="stylesheet" href="the%20style.css"><script src="game.js"></script>' +
    '<script src="missing.js"></script><script src="https://example.test/x.js"></script></head><body>var config</body></html>');
  addPage(assets, 'test-links/game.js', '1');
  addPage(assets, 'test-links/the style.css', '');
  addPage(assets, '99v-games/go.html', '<!doctype html><html><head></head><body><script>config.interstellarURL</script></body></html>');
  addPage(assets, 'smart-ball/index.html', '<!doctype html><html><head></head><body><script src="loader.js"></script></body></html>');
  addPage(assets, dottedGame.slice('/games/'.length), '<!doctype html><html><head></head><body></body></html>');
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
  cdn.closeAllConnections();
  cdn.close();
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

test('a missing page shows the 404 page and is not cached', async () => {
  const expected = readFileSync(join(root, 'static/404.html'), 'utf8');
  for (const path of ['/nope/', '/nope.html', '/games/nope/', '/games/vendor-gn/999999/', '/games/catalog/open/?title=nope']) {
    const response = await get(path);
    assert.equal(response.status, 404, path);
    assert.match(response.headers['content-type'], /text\/html/, path);
    assert.match(response.headers['cache-control'], /^(?:private, )?no-store$/, path);
    assert.equal(response.body, expected, path);
  }
});

test('the toolbar names the same game and tool lists as the home page, for players and for admins', async () => {
  const lists = async (path, cookie) => {
    const { body, headers } = await get(path, cookie);
    const tag = body.match(/<meta name="webgfa-catalog"[^>]*>/)?.[0] ?? '';
    assert.doesNotMatch(tag, /data-public/);
    assert.match(headers['cache-control'], /^private, /);
    return [tag.match(/data-games="([^"]+)"/)?.[1], tag.match(/data-tools="([^"]+)"/)?.[1]];
  };
  const seen = [];
  for (const cookie of [undefined, 'uid=boss-session']) {
    const addresses = await lists('/toolbar.html', cookie);
    assert.deepEqual(addresses, await lists('/', cookie));
    for (const address of addresses) {
      assert.equal((await get(address, cookie)).headers['cache-control'], 'private, max-age=3600', address);
    }
    seen.push(...addresses);
  }
  assert.equal(new Set(seen).size, 4, 'an admin list has an address of its own');
  // Its address gives nobody else the admin list, and that answer is not kept.
  const other = await get(seen[2]);
  assert.equal(other.headers['cache-control'], 'private, no-cache');
  assert.equal(JSON.parse(other.body).base.Roblox, undefined);
  const saved = await get('/offline-page.html?path=' + encodeURIComponent('/toolbar.html'), 'uid=boss-session');
  assert.equal(saved.status, 200);
  assert.match(saved.body, /<nav|toolbar/);
  assert.doesNotMatch(saved.body, /webgfa-catalog/, 'the offline copy is the same for everyone');
});

test('Messages reads the account list without touching the saves', () => {
  const source = readFileSync(join(root, 'chat/overlay/src/server/webgfa-identity.ts'), 'utf8');
  const columns = source.match(/const memberColumns = '([^']+)'/)[1], active = source.match(/const active = "([^"]+)"/)[1];
  assert.ok(source.includes('SELECT ${memberColumns} FROM users WHERE ${active}`'));
  const [plan] = db.prepare(`EXPLAIN QUERY PLAN SELECT ${columns} FROM users WHERE ${active}`).all();
  assert.match(plan.detail, /USING COVERING INDEX idx_users_directory/);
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

test('tags never land inside a script or a comment', async () => {
  for (const [name, page] of Object.entries(tagPages)) {
    const { body } = await get(`/games/test-${name}/`);
    // Without the tags, which all come in one or two blocks, the page is the original.
    for (const [script] of page.matchAll(/<script>[^]*?<\/script>|<!-- .*? -->/g)) assert.ok(body.includes(script), name);
    assert.match(body, /panic-key\.js/, name);
    assert.equal(body.split('data-webgfa-saves').length, 2, name);
    if (name === 'styled' || name === 'headless') assert.match(body, /<\/body>(?:<\/html>)?<script type="importmap"/, name);
    else assert.match(body, /<body><script type="importmap".*<p>game/, name);
  }
  assert.match((await get('/games/test-headless/')).body, /<body class="y"><script src="\/assets\/js\/panic-key/);
});

test('a site name with quotes and tags reaches the pages unchanged', async () => {
  for (const path of ['/', '/settings/', '/account/', '/games/99v-games/go.html']) {
    const [, script] = /<script>( const config = [^]*?)<\/script>/.exec((await get(path)).body);
    assert.equal(runInNewContext(script + '; config.name'), siteName, path);
  }
});

test('a game page keeps the name config for itself, except where the config is used', async () => {
  assert.doesNotMatch((await get('/games/test-plain/')).body, /const config/);
  assert.match((await get('/games/99v-games/go.html?id=1')).body, /const config/);
});

test('a game page links its own scripts and styles with the start of their checksum', async () => {
  const { body } = await get('/games/test-links/');
  const stamp = text => createHash('sha256').update(text).digest('hex').slice(0, 10);
  assert.ok(body.includes(`href="the%20style.css?v=${stamp('')}"`));
  assert.ok(body.includes(`src="game.js?v=${stamp('1')}"`));
  assert.ok(body.includes('src="missing.js"'));
  assert.ok(body.includes('src="https://example.test/x.js"'));
});

test('a new release only gives changed site files a new address and a new ETag', async () => {
  const files = ['/assets/js/site.js', '/assets/js/panic-key.js', '/assets/js/message-toasts.js', '/assets/css/messages.css', '/assets/js/about-blank-navigation.js',
    '/assets/js/announcements.js', '/assets/json/game-artwork.json', '/favicon.ico', '/sw.js', '/tools/soundboard/loader.js'];
  const etags = async () => Object.fromEntries(await Promise.all(files.map(async path => [path, (await get(path)).headers.etag])));
  const stamps = async () => Object.fromEntries([...(await get('/toolbar.html', 'uid=boss-session')).body.matchAll(/(\/assets\/[\w./-]+)\?v=(\w+)/g)].map(([, path, stamp]) => [path, stamp]));
  const known = path => get(path, undefined, 'GET', { 'if-none-match': before.etags[path] });
  const before = { etags: await etags(), stamps: await stamps() };
  assert.ok(before.stamps['/assets/js/panic-key.js'] && before.stamps['/assets/js/message-toasts.js'] && before.stamps['/assets/js/about-blank-navigation.js']);
  for (const stamp of Object.values(before.stamps)) assert.match(stamp, /^[0-9a-f]{10}$/);
  // A deploy gives every file the time of its commit.
  const release = new Date(Date.now() + 86_400_000);
  for (const entry of readdirSync(join(dir, 'static'), { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) utimesSync(join(entry.parentPath, entry.name), release, release);
  }
  assert.deepEqual({ etags: await etags(), stamps: await stamps() }, before);
  for (const path of files) {
    const response = await known(path);
    assert.deepEqual([response.status, response.body, response.headers.etag], [304, '', before.etags[path]], path);
  }
  const stamped = '/assets/js/panic-key.js?v=' + before.stamps['/assets/js/panic-key.js'];
  assert.match((await get(stamped)).headers['cache-control'], /immutable/);
  assert.ok(JSON.parse((await get('/api/content-hashes?u=' + encodeURIComponent(stamped))).body)[stamped]);
  assert.equal((await get(stamped)).headers['x-webgfa-offline'], 'asset');
  // Old tabs still get the file under another release's stamp (now and from before stamps were checksums), but nothing may keep it.
  for (const stamp of ['0123456789', 'mb1x2y3z']) {
    const { status, headers } = await get('/assets/js/panic-key.js?v=' + stamp);
    assert.deepEqual([status, headers['cache-control'], headers['x-webgfa-offline']], [200, 'no-store', undefined], stamp);
  }
  // The artwork list numbers some images by hand.
  const numbered = (await get('/assets/media/images/game-artwork/tool-quasar.webp?v=3')).headers;
  assert.match(numbered['cache-control'], /^public, max-age=86400/);
  assert.equal(numbered['x-webgfa-offline'], 'asset');

  // message-toasts.js loads messages.css under its own stamp, so new styles need a new stamp for both.
  const css = join(dir, 'static/assets/css/messages.css');
  writeFileSync(css, readFileSync(css, 'utf8') + '\n/* new */');
  utimesSync(css, release, release);
  const after = { etags: await etags(), stamps: await stamps() };
  const changed = kind => Object.keys(after[kind]).filter(path => after[kind][path] !== before[kind][path]).sort();
  assert.deepEqual(changed('etags'), ['/assets/css/messages.css']);
  assert.deepEqual(changed('stamps'), ['/assets/css/messages.css', '/assets/js/message-toasts.js']);
  assert.equal(after.stamps['/assets/css/messages.css'], after.stamps['/assets/js/message-toasts.js']);
  assert.match((await get('/assets/css/messages.css?v=' + after.stamps['/assets/js/message-toasts.js'])).headers['cache-control'], /immutable/);
  const changedFile = await known('/assets/css/messages.css');
  assert.equal(changedFile.status, 200);
  assert.match(changedFile.body, /new \*\/$/);
  // Part of a file still works, with and without the ETag.
  const part = await get('/favicon.ico', undefined, 'GET', { range: 'bytes=0-9' });
  assert.deepEqual([part.status, part.bytes.length], [206, 10]);
  assert.equal(statSync(css).size, changedFile.bytes.length);
});

test('a game with a dot in its folder name gets the tags and counts as played', async () => {
  // Its folder looks like a file, with or without the slash.
  for (const end of ['', '/']) assert.equal((await get(dottedGame.replace('/index.html', end))).headers.location, dottedGame);
  const { status, body } = await get(dottedGame);
  assert.equal(status, 200);
  for (const part of ['panic-key.js', '__webgfaAdShield', 'data-save-game="Penguin.io"', 'data-game="Penguin.io"']) assert.ok(body.includes(part), part);
  assert.ok(db.prepare("SELECT 1 FROM game_popularity WHERE game_name = 'Penguin.io'").get());
  for (const path of ['/x.y/../admin/index.html', '/x.y/%2e%2e/admin/index.html', '/x.y/./../admin/']) {
    assert.doesNotMatch((await get(path)).body, /<title>Admin Panel/, path);
  }
});

test('Smart Ball gets the emulator from the 99v games', async () => {
  assert.match((await get('/games/smart-ball/')).body, /<head>.*EJS_pathtodata = "\/games\/99v-games\/emu\/data\/".*<script src="loader\.js\?v=/s);
});

test('long odd paths are answered quickly, and long tool addresses still work', async () => {
  const fastest = async path => {
    let best = Infinity;
    for (let i = 0; i < 7; i++) {
      const before = performance.now();
      await get(path);
      best = Math.min(best, performance.now() - before);
    }
    return best;
  };
  for (const path of ['/'.repeat(15_800) + 'x', '/assets/js/a' + '.'.repeat(15_800) + '/']) {
    const time = await fastest(path);
    assert.ok(time < 50, `${path.slice(0, 14)} took ${time} ms`);
  }
  assert.equal((await get('/scramjet/go/' + encodeURIComponent('https://login.example.test/' + 'a'.repeat(5000)), 'uid=boss-session')).status, 200);
  assert.equal((await get('/about.html?q=' + 'a'.repeat(5000))).status, (await get('/about.html')).status);
  for (const path of ['/', '//', '/settings/', '/settings///']) assert.equal((await get(path)).status, 200, path);
});

test('made-up bundle files are not looked for on the CDN when they cannot exist', async () => {
  const folder = '/games/bundle-files/' + 'ab'.repeat(10) + '/';
  cdnRequests.length = 0;
  for (const name of ['a'.repeat(600) + '.png', 'sub/', 'sub%2F']) assert.notEqual((await get(folder + name)).status, 302, name);
  assert.deepEqual(cdnRequests, []);
  await get(folder + 'a.png');
  assert.deepEqual(cdnRequests, [folder + 'a.png']);
});

test('a null byte in a bundle path is a bad request that names no folder', async () => {
  const response = await get('/games/bundle-files/a%00b');
  assert.equal(response.status, 400);
  assert.equal(response.body, '');
});

test('HEAD answers like GET and records nothing', async () => {
  const plays = () => db.prepare('SELECT * FROM game_popularity ORDER BY 1').all();
  // The server writes the lines just after it answers, so this waits until no more come.
  const log = async () => {
    for (let last; ;) {
      const now = readFileSync(join(dir, 'logs/webgfa.csv'), 'utf8');
      if (now === last) return now;
      last = now;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
  };
  const statuses = async method => Promise.all(['/', '/settings/', '/settings', '/games/downloaded/test-even/', '/games/test-plain/index.html', '/tools/calculator/', '/nope/', '/admin/']
    .map(async path => { const { status, headers, body } = await get(path, undefined, method); return { path, status, location: headers.location, cache: headers['cache-control'], empty: method === 'GET' || body === '' }; }));
  const expected = await statuses('GET');
  const before = [plays(), await log()];
  assert.deepEqual(await statuses('HEAD'), expected);
  assert.deepEqual([plays(), await log()], before);
});

test('a password in the address of the login page never reaches the request log', async () => {
  for (const path of ['/login/', '/login/index.html', '/%6cogin/', '/login//']) await get(path + '?username=ann&password=secret1');
  await get('/settings/?tab=a');
  // The server writes the line just after it answers.
  const read = () => readFileSync(join(dir, 'logs/webgfa.csv'), 'utf8');
  for (let i = 0; i < 50 && !read().includes('?tab=a'); i++) await new Promise(resolve => setTimeout(resolve, 50));
  const log = read();
  assert.doesNotMatch(log, /secret1/);
  assert.match(log, /"\/login\/index\.html"/);
  assert.match(log, /"\/settings\/index\.html\?tab=a"/, 'other pages keep theirs');
});

test('a login form sent without its script goes on to the site or back to the form', async () => {
  const login = async (body, headers) => {
    const response = await fetch(origin + '/login', { method: 'POST', redirect: 'manual', body: new URLSearchParams(body), headers });
    return [response.status, response.headers.get('location'), Boolean(response.headers.get('set-cookie')), await response.text()];
  };
  assert.deepEqual(await login({ page: '1', username: 'boss', password: 'x' }), [303, '/', true, '']);
  assert.deepEqual(await login({ page: '1', username: 'boss', password: 'wrong' }), [303, '/login/#failed', false, '']);
  // What the page's script reads stays as it was.
  assert.deepEqual(await login({ username: 'boss', password: 'x' }), [200, null, true, 'Login successful']);
  assert.deepEqual(await login({ username: 'boss', password: 'wrong' }), [401, null, false, 'Invalid credentials']);
  // The launcher's worker reads the address from its own header.
  const launcher = await fetch(origin + '/login', { method: 'POST', body: new URLSearchParams({ page: '1', username: 'boss', password: 'x' }),
    headers: { origin: 'https://education-6f3b91.s3.us-east-2.amazonaws.com' } });
  assert.deepEqual([launcher.status, launcher.headers.get('x-webgfa-location'), launcher.headers.get('x-webgfa-status')], [200, '/', '303']);
});

test('saving one game of a shared bundle lists only its own files', async () => {
  const files = async path => JSON.parse((await get('/api/content-hashes/game?path=' + encodeURIComponent(path))).body).files.map(file => file.path);
  const shared = '/games/bundle-files/7477dd7d84c88fb783f9/';
  const own = await files(shared + 'tube-jumpers/index.html');
  assert.ok(own.length > 1);
  assert.ok(own.every(path => path.startsWith(shared + 'tube-jumpers/')));
  // Slope v1.2 and Baseball Fury share one folder, so both keep the whole bundle.
  const both = 'bundle-files/9e952b62b53645400f8b/';
  const all = Object.keys(JSON.parse(readFileSync(join(dir, 'game-assets.json')))).filter(name => name.startsWith(both));
  assert.equal((await files(`/games/${both}games/slope-v12.html`)).length, all.length);
});

test('the launcher can read the name of the account that logged in', async () => {
  const response = await fetch(origin + '/login', { method: 'POST', headers: {
    origin: 'https://education-6f3b91.s3.us-east-2.amazonaws.com', 'content-type': 'application/x-www-form-urlencoded',
  }, body: 'username=boss&password=x' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-webgfa-username'), 'Boss');
  assert.ok(response.headers.get('access-control-expose-headers').split(', ').includes('X-WebGFA-Username'));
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
