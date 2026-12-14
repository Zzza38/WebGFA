import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import Fastify from 'fastify';
import { gameAssetsIn, registerGameAssets } from '../src/game-assets.ts';
import { LAUNCHER_ORIGIN, registerLauncher } from '../src/launcher.ts';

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
