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
  // One failed and one good download. The second request came from the cache.
  assert.equal(requests.length, 2);
  assert.match(requests[1], new RegExp('^/games/assets/' + gameAsset(name).sha256 + '/application\\.js$'));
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
