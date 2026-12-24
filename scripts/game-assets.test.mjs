import assert from 'node:assert/strict';
import { createServer, get } from 'node:http';
import { once } from 'node:events';
import { setImmediate, setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import Fastify from 'fastify';
import { gameAssetsIn, registerGameAssets } from '../src/game-assets.ts';
import { LAUNCHER_ORIGIN, registerLauncher } from '../src/launcher.ts';

test('canceling a game audio stream does not run the static file handler a second time', { timeout: 5000 }, async t => {
  const path = gameAssetsIn('/games/fnatp/').find(name => name.endsWith('.mp3'));
  assert.ok(path);
  const cdn = createServer((req, res) => {
    res.writeHead(206, { 'content-type': 'audio/mpeg', 'content-range': 'bytes 0-999/1000' });
    res.write('partial audio');
  });
  cdn.listen(0, '127.0.0.1');
  await once(cdn, 'listening');
  t.after(() => cdn.close());

  const app = Fastify();
  t.after(() => app.close());
  const closed = Promise.withResolvers();
  app.addHook('onRequest', async (_, reply) => {
    reply.raw.once('close', closed.resolve);
  });
  registerGameAssets(app, 'http://127.0.0.1:' + cdn.address().port);
  let fellThrough = false;
  app.get(path, (_, reply) => {
    fellThrough = true;
    reply.hijack();
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const request = get(origin + path, { headers: { 'sec-fetch-mode': 'no-cors', range: 'bytes=0-' } });
  const [response] = await once(request, 'response');
  assert.equal(response.statusCode, 206);
  await once(response, 'data');
  response.destroy();
  await closed.promise;
  await setImmediate();
  assert.equal(fellThrough, false);
});

test('only game bytes can enter the shared cache, even when it ignores Vary', async t => {
  const path = gameAssetsIn('/games/10-minutes-till-dawn/').find(name => name.endsWith('.png'));
  assert.ok(path, 'expected an image in the public game asset index');
  const cdn = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end('image bytes');
  });
  await new Promise((resolve, reject) => cdn.on('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => cdn.close());
  const origin = 'http://127.0.0.1:' + cdn.address().port;
  const app = Fastify();
  t.after(() => app.close());
  registerLauncher(app);
  registerGameAssets(app, origin);

  for (const method of ['GET', 'HEAD']) {
    for (const headers of [{}, { 'sec-fetch-mode': 'cors' }, { 'sec-fetch-mode': 'navigate' }]) {
      const redirect = await app.inject({ method, url: path, headers });
      assert.equal(redirect.statusCode, 302);
      assert.equal(new URL(redirect.headers.location).origin, origin);
      assert.match(redirect.headers['cache-control'], /no-store/);
    }
    const launcher = await app.inject({ method, url: path, headers: { origin: LAUNCHER_ORIGIN, 'sec-fetch-mode': 'cors' } });
    assert.equal(launcher.statusCode, 200);
    assert.equal(new URL(launcher.headers['x-webgfa-location']).origin, origin);
    assert.match(launcher.headers['cache-control'], /no-store/);

    for (const mode of ['no-cors', 'same-origin']) {
      const image = await app.inject({ method, url: path, headers: { 'sec-fetch-mode': mode } });
      assert.equal(image.statusCode, 200);
      assert.equal(image.headers.location, undefined);
      assert.equal(image.headers.vary, 'Sec-Fetch-Mode');
      assert.equal(image.headers['x-webgfa-offline'], 'asset');
      assert.match(image.headers['cache-control'], /public/);
      assert.equal(image.body, method === 'GET' ? 'image bytes' : '');
    }
  }
});

test('a browser that still has the image gets a 304 without the bytes', async t => {
  const path = gameAssetsIn('/games/fnatp/').find(name => name.endsWith('.png'));
  const seen = [];
  const cdn = createServer((req, res) => {
    seen.push(req.headers);
    const headers = { 'content-type': 'image/png', etag: '"one"' };
    if (req.headers['if-none-match'] === '"one"') return res.writeHead(304, headers).end();
    if (req.headers.range) return res.writeHead(206, { ...headers, 'content-range': 'bytes 0-1/5' }).end('im');
    res.writeHead(200, headers).end('image');
  });
  cdn.listen(0, '127.0.0.1');
  await once(cdn, 'listening');
  t.after(() => { cdn.closeAllConnections(); cdn.close(); });
  const app = Fastify();
  t.after(() => app.close());
  registerGameAssets(app, 'http://127.0.0.1:' + cdn.address().port);
  const load = headers => app.inject({ url: path, headers: { 'sec-fetch-mode': 'no-cors', ...headers } });
  const first = await load();
  assert.deepEqual([first.statusCode, first.body, first.headers.etag], [200, 'image', '"one"']);
  const again = await load({ 'if-none-match': '"one"' });
  assert.deepEqual([again.statusCode, again.body, again.headers.etag], [304, '', '"one"']);
  assert.match(again.headers['cache-control'], /public/);
  assert.equal(again.headers.vary, 'Sec-Fetch-Mode');
  assert.equal((await load({ 'if-none-match': '"old"' })).body, 'image');
  assert.equal((await load({ range: 'bytes=0-1' })).statusCode, 206);
  assert.equal((await load({ range: 'bytes=0-1', 'if-none-match': '"old"' })).statusCode, 206);
  assert.equal(seen.at(-1).range, 'bytes=0-1');
});

test('a slow download is not cut off, but a CDN that never answers is', { timeout: 10_000 }, async t => {
  const path = gameAssetsIn('/games/fnatp/').find(name => name.endsWith('.mp3'));
  let answer = true;
  const cdn = createServer(async (_, res) => {
    if (!answer) return;
    res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': 6 });
    for (const byte of 'slowly') { res.write(byte); await sleep(100); }
    res.end();
  });
  cdn.listen(0, '127.0.0.1');
  await once(cdn, 'listening');
  t.after(() => { cdn.closeAllConnections(); cdn.close(); });
  const app = Fastify();
  t.after(() => app.close());
  registerGameAssets(app, 'http://127.0.0.1:' + cdn.address().port, { headerTimeoutMs: 200 });
  const slow = await app.inject({ url: path, headers: { 'sec-fetch-mode': 'no-cors' } });
  assert.equal(slow.statusCode, 200);
  assert.equal(slow.body, 'slowly');
  answer = false;
  assert.equal((await app.inject({ url: path, headers: { 'sec-fetch-mode': 'no-cors' } })).statusCode, 502);
});
