// Run with node --import tsx --test scripts/spotify-web.test.mjs. The Wisp relay behind the streaming tools.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import Fastify from 'fastify';
import { WebSocket } from 'ws';

const dir = mkdtempSync(join(tmpdir(), 'webgfa-relay-'));
process.env.WEBGFA_DB = join(dir, 'test.db');
const { db, users } = await import('../src/database.ts');
const { hostAllowed, registerSpotifyWeb } = await import('../src/spotify-web.ts');
users.create({ username: 'viewer', password: 'x', session_id: 'viewer-session' });
const app = Fastify();
registerSpotifyWeb(app);
await app.listen({ host: '127.0.0.1', port: 0 });
const site = `127.0.0.1:${app.server.address().port}`;
after(async () => { app.server.closeAllConnections(); await app.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });

const CONTINUE = 3;
const open = async (path, protocols = []) => {
  const socket = new WebSocket(`ws://${site}${path}`, protocols, { origin: 'http://' + site, headers: { cookie: 'uid=viewer-session' } });
  socket.on('error', () => {});
  const [first] = await once(socket, 'message', { signal: AbortSignal.timeout(2000) }).catch(() => assert.fail(path + ' got no answer'));
  return { socket, first };
};

test('an address with a query opens the same relay, and an invalid frame does not stop the server', async () => {
  for (const path of ['/wisp/', '/wisp/?x', '/wisp/?/open.spotify.com:443']) {
    const { socket, first } = await open(path);
    assert.equal(first[0], CONTINUE, path + ' speaks Wisp');
    socket._socket.write(Buffer.from([0xff, 0xff, 0xff, 0xff]));
    await once(socket, 'close');
  }
  assert.equal((await fetch(`http://${site}/api/spotify-web/me`)).status, 200);
});

test('a text message is never read as a length', async () => {
  const { socket, first } = await open('/wisp/', ['wisp']);
  assert.equal(first[0], CONTINUE);
  const before = process.memoryUsage().arrayBuffers;
  let most = 0;
  socket.send('200000000');
  for (let i = 0; i < 50; i++) { most = Math.max(most, process.memoryUsage().arrayBuffers - before); await sleep(4); }
  assert.ok(most < 20_000_000, `allocated ${Math.round(most / 1e6)} MB`);
  socket.close();
  await once(socket, 'close');
});

test('a refused socket is closed even if the visitor keeps it open', async () => {
  const socket = connect({ port: app.server.address().port, host: '127.0.0.1', allowHalfOpen: true });
  socket.on('error', () => {});
  const upgraded = once(app.server, 'upgrade');
  socket.write(`GET /wisp/ HTTP/1.1\r\nHost: ${site}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
  const [, serverSide] = await upgraded;
  assert.match(String((await once(socket, 'data'))[0]), /^HTTP\/1\.1 401/);
  await sleep(200);
  assert.equal(serverSide.destroyed, true);
  socket.destroy();
});

test("Prime Video's backup CDNs are allowed, their neighbours are not", () => {
  for (const host of ['vod-dash-pv.amazon.fastly-edge.com', 'avoddashs3ww-a.akamaihd.net', 'a25vod-dash-pv-ta-amazon.akamaized.net']) assert.ok(hostAllowed(host), host);
  for (const host of ['fastly-edge.com', 'other.amazon.fastly-edge.com', 'akamaihd.net', 'other.akamaihd.net', 'x.avoddashs3ww-a.akamaihd.net']) assert.ok(!hostAllowed(host), host);
});
