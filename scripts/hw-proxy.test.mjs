// Run with node --import tsx --test scripts/hw-proxy.test.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import Fastify from 'fastify';
import { registerHappyWheelsProxy, ROUTE } from '../src/hw-proxy.ts';

test('the Happy Wheels cache counts its keys toward the memory limit', async t => {
  setFlagsFromString('--expose_gc');
  const gc = runInNewContext('gc');
  let asked = 0;
  t.mock.method(globalThis, 'fetch', async () => { asked++; return new Response('x'); });
  const app = Fastify();
  t.after(() => app.close());
  registerHappyWheelsProxy(app);
  const search = term => app.inject({
    method: 'POST', url: `${ROUTE}?url=${encodeURIComponent('https://totaljerkface.com/get_level.hw')}`,
    headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: `action=search_by_name&sterm=${term}`,
  });
  assert.equal((await search('short')).body, 'x');
  assert.equal((await search('short')).body, 'x');
  assert.equal(asked, 1, 'a repeated search comes from the cache');
  gc();
  const before = process.memoryUsage().heapUsed;
  for (let i = 0; i < 80; i++) assert.equal((await search(String(i).padEnd(1_900_000, 'x'))).statusCode, 200);
  gc();
  const kept = (process.memoryUsage().heapUsed - before) / 1024 / 1024;
  assert.ok(kept < 100, `kept ${Math.round(kept)} MB`);
});
