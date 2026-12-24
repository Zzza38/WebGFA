// Run with node --import tsx --test scripts/relayed-sockets.test.mjs.
// Web SSH and Roblox sockets are checked once when they open. They must also end when the admin signs out.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { connect, createServer } from 'node:net';
import tls from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';

test('an open terminal or Roblox socket ends when the admin loses access', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'relayed-sockets-'));
  process.env.WEBGFA_DB = join(dir, 'test.db');
  const open = new Set();
  const backend = createServer(socket => {
    open.add(socket);
    socket.on('close', () => open.delete(socket)).on('error', () => {});
    socket.once('data', () => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
      socket.on('data', data => socket.write('ran:' + data));
    });
  });
  await new Promise(done => backend.listen(0, '127.0.0.1', done));
  const backendPort = backend.address().port;
  const mock = t.mock.method(tls, 'connect', (_, ready) => connect(backendPort, '127.0.0.1', ready));
  syncBuiltinESMExports();
  const { db, users } = await import('../src/database.ts');
  const { registerWebSsh } = await import('../src/webssh.ts');
  const { registerRobloxWebPlay } = await import('../src/roblox.ts');
  const app = Fastify();
  await app.register(cookie);
  registerWebSsh(app, backendPort, () => {}, 100);
  registerRobloxWebPlay(app, 100);
  await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    mock.mock.restore();
    syncBuiltinESMExports();
    for (const socket of open) socket.destroy();
    backend.close();
    await app.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const start = async (path, session) => {
    const socket = connect(app.server.address().port, '127.0.0.1');
    socket.on('error', () => {});
    socket.write(`GET ${path} HTTP/1.1\r\nHost: h\r\nCookie: uid=${session}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
    const [answer] = await once(socket, 'data');
    return { socket, answer: answer.toString() };
  };
  const say = async socket => {
    socket.write('whoami');
    return String((await once(socket, 'data', { signal: AbortSignal.timeout(1000) }))[0]);
  };
  const ends = {
    'signing out': name => { users.endSession(name + '-session'); users.setSessionId(name, ''); },
    'losing the admin role': name => { db.prepare("UPDATE users SET permissions = '' WHERE username = ?").run(name); },
    'a deleted account': name => { users.delete(name); },
  };
  let count = 0;
  for (const path of ['/ssh/socket.io/', '/games/roblox/play/www.roblox.com/socket']) {
    for (const [reason, end] of Object.entries(ends)) {
      const name = 'admin' + ++count;
      users.create({ username: name, password: 'x', permissions: 'admin', session_id: name + '-session' });
      const { socket, answer } = await start(path, name + '-session');
      assert.match(answer, /^HTTP\/1\.1 101/);
      await sleep(350);
      assert.equal(await say(socket), 'ran:whoami', 'an admin who stays signed in keeps the socket');
      const closed = once(socket, 'close', { signal: AbortSignal.timeout(1500) });
      end(name);
      await closed.catch(() => assert.fail(`${path} stayed open after ${reason}`));
      await sleep(50);
      assert.equal(open.size, 0, 'the backend side closes too');
      assert.match((await start(path, name + '-session')).answer, /^HTTP\/1\.1 403/);
    }
  }
  // Someone just closes the tab.
  users.create({ username: 'last', password: 'x', permissions: 'admin', session_id: 'last-session' });
  const { socket } = await start('/ssh/socket.io/', 'last-session');
  socket.resetAndDestroy();
  await sleep(150);
  assert.equal(open.size, 0);
});
