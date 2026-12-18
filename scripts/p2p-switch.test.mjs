// Run with node --import tsx --test scripts/p2p-switch.test.mjs.
import assert from 'node:assert/strict';
import { copyFileSync, cpSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import Fastify from 'fastify';
import { WebSocket } from 'ws';

test('the admin switch turns P2P signaling off and back on', async t => {
  const root = resolve(import.meta.dirname, '..');
  const dir = mkdtempSync(join(tmpdir(), 'webgfa-p2p-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(join(root, 'src'), join(dir, 'src'), { recursive: true });
  for (const name of ['package.json', 'games.json']) copyFileSync(join(root, name), join(dir, name));
  copyFileSync(join(root, 'default-config.json'), join(dir, 'config.json'));
  for (const name of ['node_modules', 'static']) symlinkSync(join(root, name), join(dir, name), 'dir');
  process.env.WEBGFA_DB = join(dir, 'synthetic.db');
  const { db, metadata } = await import(pathToFileURL(join(dir, 'src/database.ts')));
  const { registerP2P } = await import(pathToFileURL(join(dir, 'src/p2p.ts')));
  const { p2pDisabled } = await import(pathToFileURL(join(dir, 'src/p2p-switch.ts')));
  const site = Fastify();
  registerP2P(site, () => '/assets/js/p2p.js');
  const origin = await site.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await site.close();
    db.close();
  });

  const config = async () => (await fetch(origin + '/api/p2p/config')).json();
  // Resolves "hello" once the server greets the socket, or the refusal's HTTP status.
  const connect = () => new Promise((done, fail) => {
    const socket = new WebSocket(origin.replace('http', 'ws') + '/api/p2p/signal', { origin });
    socket.once('message', data => done({ socket, hello: JSON.parse(data.toString()).t === 'hello' }));
    socket.once('unexpected-response', (_, response) => {
      socket.terminate();
      done({ status: response.statusCode });
    });
    socket.once('error', fail);
  });

  assert.equal(p2pDisabled(), false);
  assert.equal((await config()).enabled, true);
  const first = await connect();
  assert.equal(first.hello, true);

  metadata.set('p2p_disabled', '1');
  assert.equal((await config()).enabled, false);
  assert.equal((await connect()).status, 503);

  metadata.set('p2p_disabled', '0');
  assert.equal((await config()).enabled, true);
  const again = await connect();
  assert.equal(again.hello, true);
  first.socket.terminate();
  again.socket.terminate();
});
