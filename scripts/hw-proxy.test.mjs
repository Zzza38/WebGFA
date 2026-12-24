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

const TARGET = `${ROUTE}?url=${encodeURIComponent('https://totaljerkface.com/get_level.hw')}`;
const post = (app, payload, url = TARGET) => app.inject({
  method: 'POST', url, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload,
});

test('players who ask for the same levels at once share one upstream request', async t => {
  let asked = 0;
  // Like the real site: one answer, then empty ones.
  t.mock.method(globalThis, 'fetch', async () => {
    const first = ++asked === 1;
    await new Promise(done => setTimeout(done, 50));
    return new Response(first ? 'LEVELS' : '');
  });
  const app = Fastify();
  t.after(() => app.close());
  registerHappyWheelsProxy(app);
  const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => post(app, `action=get_all&page=1&ip_tracking=${i}`)));
  assert.equal(asked, 1);
  assert.deepEqual(new Set(answers.map(answer => answer.body)), new Set(['LEVELS']));
  // Saving a level is never shared.
  const save = TARGET.replace('get_level', 'set_level');
  await Promise.all([post(app, 'action=set_level&id=1', save), post(app, 'action=set_level&id=1', save)]);
  assert.equal(asked, 3);
});

test('an expired list is still served while totaljerkface.com is down', async t => {
  const broken = () => new Response(new ReadableStream({ start(out) { out.enqueue(new Uint8Array(3)); }, pull(out) { out.error(new Error('cut')); } }));
  const failures = {
    unreachable: [() => { throw new Error('down'); }, 502],
    busy: [() => new Response('busy', { status: 503 }), 503],
    cut: [broken, 502],
    huge: [() => new Response('x', { headers: { 'content-length': '99999999' } }), 502],
    empty: [() => new Response(''), 200],
  };
  let answer = () => new Response('OLD', { headers: { 'content-type': 'text/x-levels' } });
  let asked = 0;
  t.mock.method(globalThis, 'fetch', async () => { asked++; return answer(); });
  const app = Fastify();
  t.after(() => app.close());
  registerHappyWheelsProxy(app);
  const kept = 'action=get_all&page=77';
  assert.equal((await post(app, kept)).body, 'OLD');
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 301_000);
  for (const [name, [fail, status]] of Object.entries(failures)) {
    answer = fail;
    const before = asked;
    const old = await post(app, kept);
    assert.deepEqual([old.statusCode, old.body, old.headers['content-type'], old.headers['cache-control']], [200, 'OLD', 'text/x-levels', 'no-store'], name);
    await post(app, kept);
    assert.equal(asked, before + 2, 'the old copy does not count as fresh, and a failure is not kept');
    // With nothing saved, or for a save, the player sees the real error.
    assert.equal((await post(app, 'action=get_all&page=' + name)).statusCode, status, name);
    assert.equal((await post(app, 'action=set_level')).statusCode, status, name);
  }
  answer = () => new Response('NEW');
  assert.equal((await post(app, kept)).body, 'NEW');
});
