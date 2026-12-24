// Game files aren't in Git. game-assets.json pins each one to a CDN object, and the
// server copies pages and scripts from the CDN into a hash-checked cache.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { readGameFile } from './games.mjs';

// Read the real bytes before pointing the server at an empty cache.
const script = '/games/2048/js/application.js';
const real = await readGameFile(script, null);
const rewrittenScript = '/games/2048/js/tile.js';
const stored = await readGameFile(rewrittenScript, null);
// A page the handler in this test doesn't take: its folder name has a dot.
const dottedPage = '/games/ovo/1.4.4/index.html';
const dottedBytes = await readGameFile(dottedPage, null);
const cache = mkdtempSync(path.join(os.homedir(), '.cache', 'webgfa-game-cache-test-'));
process.env.WEBGFA_GAME_CACHE = cache;
const { gameAsset, registerGameAssets } = await import('../src/game-assets.ts');
const { gamesFor } = await import('../src/catalog.ts');
test.after(() => rmSync(cache, { recursive: true, force: true }));

async function fakeCdn(t, body) {
  const requests = [];
  const cdn = createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(body());
  });
  await new Promise((resolve, reject) => cdn.on('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => cdn.close());
  const app = Fastify();
  t.after(() => app.close());
  await app.register(fastifyStatic, { root: path.resolve('static'), serve: false });
  registerGameAssets(app, 'http://127.0.0.1:' + cdn.address().port);
  return { app, requests };
}

test('scripts keep the site URL and only verified CDN bytes are served or cached', async t => {
  const name = script;
  let body = Buffer.from('alert("tampered")');
  const { app, requests } = await fakeCdn(t, () => body);

  const tampered = await app.inject({ url: name });
  assert.equal(tampered.statusCode, 502);
  assert.equal(tampered.headers.location, undefined);

  body = real;
  for (let i = 0; i < 2; i++) {
    const response = await app.inject({ url: name });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers.location, undefined);
    assert.match(response.headers['content-type'], /javascript/);
    assert.deepEqual(response.rawPayload, real);
  }
  // Some games ask for "js//application.js". The static file server read that as one slash.
  const doubled = await app.inject({ url: name.replace('/js/', '/js//') });
  assert.equal(doubled.statusCode, 200);
  assert.deepEqual(doubled.rawPayload, real);
  // The failed download asked twice, the good one once. The rest came from the cache.
  const object = '/games/assets/' + gameAsset(name).sha256 + '/application.js';
  assert.deepEqual(requests, [object, object + '?fresh=' + gameAsset(name).sha256, object]);
});

test('a page the CDN edge still rewrites is fetched again past the edge cache', async t => {
  // An edge that cached an object before it had no-transform keeps altering it.
  const name = rewrittenScript;
  const requests = [];
  const cdn = createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(req.url.includes('?fresh=') ? stored : Buffer.concat([stored, Buffer.from('<script src="/cdn-cgi/email-decode.min.js"></script>')]));
  });
  await new Promise((resolve, reject) => cdn.on('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => cdn.close());
  const app = Fastify();
  t.after(() => app.close());
  await app.register(fastifyStatic, { root: path.resolve('static'), serve: false });
  registerGameAssets(app, 'http://127.0.0.1:' + cdn.address().port);

  const response = await app.inject({ url: name });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.rawPayload, stored);
  const object = '/games/assets/' + gameAsset(name).sha256 + '/tile.js';
  assert.deepEqual(requests, [object, object + '?fresh=' + gameAsset(name).sha256]);
});

test('pages the page handler skips are still served, as stored', async t => {
  const cdn = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(dottedBytes);
  });
  await new Promise((resolve, reject) => cdn.on('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => cdn.close());
  const app = Fastify();
  t.after(() => app.close());
  await app.register(fastifyStatic, { root: path.resolve('static'), serve: false });
  // A rule with no dots in folder names. The server's own rule leaves out .htm pages.
  registerGameAssets(app, 'http://127.0.0.1:' + cdn.address().port, {
    servesPage: pathname => /^\/([^/?.#]+\/)*[^/?.#]+\.html$/.test(pathname),
  });
  app.get('/games/2048/index.html', (request, reply) => reply.send('from the page handler'));

  const dotted = await app.inject({ url: dottedPage });
  assert.equal(dotted.statusCode, 200);
  assert.match(dotted.headers['content-type'], /text\/html/);
  assert.deepEqual(dotted.rawPayload, dottedBytes);

  // A plain page is left to the page handler, for GET and for HEAD.
  assert.equal((await app.inject({ url: '/games/2048/index.html' })).body, 'from the page handler');
  assert.equal((await app.inject({ method: 'HEAD', url: '/games/2048/index.html' })).headers['content-length'], '21');
  const head = await app.inject({ method: 'HEAD', url: dottedPage });
  assert.equal(head.statusCode, 200);
  assert.equal(head.body, '');
  assert.equal(Number(head.headers['content-length']), dottedBytes.length);
});

test('games that load a shared copy of a script have it in their own folder', () => {
  const required = gameAsset('/games/vendor-weblfg/fbwg1/bower_components/requirejs/require.js');
  for (const game of ['fireboy-and-watergirl', 'fireboy-and-watergirl-2', 'fireboy-and-watergirl-3', 'fireboy-and-watergirl-4']) {
    assert.deepEqual(gameAsset(`/games/${game}/bower_components/requirejs/require.js`), required, game);
  }
  assert.deepEqual(gameAsset('/games/smart-ball/loader.js'), gameAsset('/games/99v-games/emu/data/loader.js'));
  // The page at the old link asks for files its bundle doesn't have.
  assert.equal(gamesFor(false)['Slendytubbies 1'], '/games/bundle-files/a40eb26e69beb7e6222c/1/index.html');
});

test('every game in the catalog has its page pinned in game-assets.json', () => {
  const missing = [];
  for (const [title, route] of Object.entries(gamesFor(true))) {
    if (!route.startsWith('/games/')) continue;
    let page = decodeURIComponent(new URL(route, 'http://x').pathname);
    if (page.endsWith('/')) page += 'index.html';
    else if (!/\.[a-z0-9]+$/i.test(page)) page += '/index.html';
    if (!gameAsset(page)?.proxied) missing.push(`${title}: ${page}`);
  }
  assert.deepEqual(missing, []);
});
