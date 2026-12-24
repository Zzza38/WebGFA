// Run with node --import tsx --test scripts/p2p-lookups.test.mjs.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import Fastify from 'fastify';

test('opening a game with hundreds of files keeps the browser connected to file sharing', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'webgfa-p2p-lookups-'));
  process.env.WEBGFA_DB = join(dir, 'synthetic.db');
  const { db } = await import('../src/database.ts');
  const { registerP2P } = await import('../src/p2p.ts');
  const site = Fastify();
  registerP2P(site, () => '/assets/js/p2p.js');
  const origin = await site.listen({ host: '127.0.0.1', port: 0 });
  const page = new AbortController();
  t.after(async () => {
    page.abort();
    await site.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // The page's own script, with the few browser objects a lookup touches.
  let source = readFileSync(resolve(import.meta.dirname, '../static/assets/js/p2p.js'), 'utf8');
  const last = 'if (navigator.serviceWorker) start(navigator.serviceWorker);';
  assert.ok(source.includes(last));
  source = source.replace(last, 'return Swarm;').replaceAll('import.meta.url', JSON.stringify(origin));
  let sent = 0;
  const closes = [];
  class Socket extends WebSocket {
    constructor(url) {
      super(url, { headers: { origin } });
      this.addEventListener('close', event => closes.push(event.code));
    }
    send(data) { sent++; super.send(data); }
  }
  const document = Object.assign(new EventTarget(), { hidden: false });
  const indexedDB = { open() { const open = {}; queueMicrotask(() => open.onerror()); return open; } };
  const Swarm = new Function('navigator', 'document', 'indexedDB', 'WebSocket', source)({}, document, indexedDB, Socket);
  const swarm = new Swarm(origin, page.signal);
  assert.equal(await swarm.ready.promise, true);

  const hash = index => String(index).padStart(43, 'A');
  const started = Date.now();
  // Four at a time, like the service worker.
  let next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < 389) assert.deepEqual(await swarm.find(hash(next++), page.signal), []);
  }));
  const seconds = (Date.now() - started) / 1000;
  await sleep(200);
  assert.deepEqual(closes, [], 'the server closed the socket');
  assert.ok(sent >= 32, `only ${sent} lookups were sent`);
  assert.ok(sent <= 34 + seconds * 12, `${sent} lookups in ${seconds} s`);
  assert.equal(swarm.debugStatus().connected, true);

  // Later lookups are sent again.
  const before = sent;
  await sleep(300);
  await swarm.find(hash(1000), page.signal);
  assert.equal(sent, before + 1);
});
