// Run with node --import tsx --test scripts/proxy-framing.test.mjs.
// Backend connections are shared by all visitors, so a body sent without clear framing would become the start of the
// next visitor's request. Each proxy gets the attack over a raw socket, then ordinary traffic.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';

const dir = mkdtempSync(join(tmpdir(), 'proxy-framing-'));
const seen = [];
const sockets = new Map();
const backend = createServer((req, res) => {
  if (!sockets.has(req.socket)) sockets.set(req.socket, sockets.size + 1);
  const entry = { socket: sockets.get(req.socket), method: req.method, url: req.url, headers: req.headers, body: '' };
  seen.push(entry);
  if (req.url.includes('events')) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: first\n\n');
    return;
  }
  req.setEncoding('utf8').on('data', chunk => { entry.body += chunk; }).on('end', () => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`${req.method} ${req.url}`);
  });
});
await new Promise(done => backend.listen(0, '127.0.0.1', done));
const backendPort = backend.address().port;
process.env.WEBGFA_DB = join(dir, 'test.db');
process.env.QUASAR_BRIDGE_SECRET = 's'.repeat(40);
process.env.QUASAR_TOOL_URL = 'http://127.0.0.1:' + backendPort;
process.env.WEBGFA_ROOKERY_PORT = String(backendPort);
process.env.STUB_PORT = String(backendPort);
// Krillion and Roblox are reached over HTTPS. Nothing here may leave this machine.
const direct = https.request;
https.request = (options, callback) => request({ ...options, hostname: '127.0.0.1', port: backendPort }, callback);
syncBuiltinESMExports();
mkdirSync(join(dir, '.webgfa-chat/.next'), { recursive: true });
writeFileSync(join(dir, '.webgfa-chat/.next/BUILD_ID'), 'test');
mkdirSync(join(dir, 'chat'));
writeFileSync(join(dir, 'chat/serve.cjs'), "process.send(Number(process.env.STUB_PORT)); process.on('disconnect', () => process.exit());");

const { db, users } = await import('../src/database.ts');
const app = Fastify();
await app.register(cookie);
(await import('../src/quasar.ts')).registerQuasar(app);
(await import('../src/chat.ts')).registerChat(app, dir, () => '');
(await import('../src/krillion.ts')).registerKrillion(app);
(await import('../src/unkrillion.ts')).registerUnkrillion(app);
(await import('../src/selfplay.ts')).registerSelfplay(app);
(await import('../src/roblox.ts')).registerRobloxWebPlay(app);
(await import('../src/webssh.ts')).registerWebSsh(app, backendPort, () => {});
users.create({ username: 'victim', password: 'x', session_id: 'victim-session', email: 'victim@example.org', permissions: 'admin' });
await app.listen({ host: '127.0.0.1', port: 0 });
const port = app.server.address().port;

test.after(async () => {
  https.request = direct;
  syncBuiltinESMExports();
  backend.closeAllConnections();
  backend.close();
  app.server.closeAllConnections();
  await app.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const proxies = [
  // The attacker needs no account where one isn't checked first.
  { name: 'Quasar', path: '/tools/quasar/_next/x', victim: '/tools/quasar/api/read', attacker: '' },
  { name: 'Messages', path: '/api/trpc/x.y', attacker: '' },
  { name: 'Krillion', path: '/games/krillion/play/x', upstream: '/x', attacker: '' },
  { name: 'Unkrillion', path: '/games/unkrillion/play/api/x', upstream: '/api/x', attacker: '' },
  { name: 'self-play', path: '/api/upload', attacker: '' },
  { name: 'Roblox', path: '/games/roblox/play/www.roblox.com/v1/thing', upstream: '/v1/thing' },
  { name: 'Web SSH', path: '/ssh/x' },
];

/** Sends bytes as written and resolves whatever has come back once the connection goes quiet. */
const raw = text => new Promise((done, fail) => {
  let answer = '';
  const socket = connect(port, '127.0.0.1', () => socket.write(text));
  const finish = () => { socket.destroy(); done(answer); };
  let timer = setTimeout(finish, 5000);
  socket.on('data', chunk => {
    answer += chunk;
    clearTimeout(timer);
    timer = setTimeout(finish, 60);
  }).on('error', fail);
});
const message = (method, path, cookieLine, headers, body) =>
  `${method} ${path} HTTP/1.1\r\nHost: h\r\nConnection: keep-alive\r\n${cookieLine ? `Cookie: ${cookieLine}\r\n` : ''}${headers}\r\n${body}`;
const asChunks = body => `${Buffer.byteLength(body).toString(16)}\r\n${body}\r\n0\r\n\r\n`;
const member = 'uid=victim-session';

for (const { name, path, victim = path, upstream = path, attacker = member } of proxies) {
  const victimUpstream = victim === path ? upstream : victim;

  test(`a second request hidden in a body never reaches ${name}`, async () => {
    let reused = 0;
    const hidden = 'POST /smuggled HTTP/1.1\r\nHost: h\r\nX-S: ';
    for (const method of ['GET', 'HEAD', 'DELETE', 'OPTIONS', 'POST', 'PUT']) {
      for (const [framing, body] of [['Transfer-Encoding: chunked\r\n', asChunks(hidden)], [`Content-Length: ${hidden.length}\r\n`, hidden]]) {
        seen.length = 0;
        await raw(message(method, path, attacker, framing, body));
        const answer = await raw(message('GET', victim, member, '', ''));
        assert.deepEqual(seen.map(entry => [entry.method, entry.url]), [[method, upstream], ['GET', victimUpstream]], `${method} ${framing}`);
        assert.equal(seen[0].body, method === 'GET' || method === 'HEAD' ? '' : hidden, `${method} ${framing}`);
        assert.equal(seen[1].body, '');
        if (seen[0].socket === seen[1].socket) reused++;
        assert.match(answer, /^HTTP\/1\.1 200/);
        assert.ok(answer.includes(`GET ${victimUpstream}`), answer);
      }
    }
    assert.ok(reused >= 6, `only ${reused} of 12 pairs shared a backend connection, so this proves little`);
  });

  test(`${name} still gets ordinary requests and whole bodies`, async () => {
    const big = 'é'.repeat(200_000);
    const json = '{"id":5}';
    for (const [method, body] of [['POST', json], ['DELETE', json], ['POST', big], ['PUT', big]]) {
      for (const framing of ['chunked', 'length']) {
        seen.length = 0;
        const answer = await raw(message(method, path, member, 'Content-Type: application/json\r\n' +
          (framing === 'chunked' ? 'Transfer-Encoding: chunked\r\n' : `Content-Length: ${Buffer.byteLength(body)}\r\n`),
        framing === 'chunked' ? asChunks(body) : body));
        assert.match(answer, /^HTTP\/1\.1 200/);
        assert.equal(seen.length, 1);
        assert.ok(seen[0].body === body, `${method} ${framing} arrived whole`);
      }
    }
    for (const method of ['GET', 'HEAD', 'POST', 'DELETE', 'OPTIONS']) {
      seen.length = 0;
      assert.match(await raw(message(method, path, member, '', '')), /^HTTP\/1\.1 200/);
      assert.deepEqual(seen.map(entry => [entry.method, entry.url, entry.body]), [[method, upstream, '']]);
    }
  });
}

test('event streams still arrive as they are written', async () => {
  for (const path of ['/tools/quasar/api/events', '/api/chat/events']) {
    const first = await new Promise((done, fail) => {
      const req = request({ host: '127.0.0.1', port, path, headers: { cookie: member, 'accept-encoding': 'gzip' } }, res => {
        res.once('data', chunk => { done([res.headers['content-encoding'], chunk.toString()]); req.destroy(); }).on('error', () => {});
      }).on('error', fail).end();
      setTimeout(() => fail(new Error(path + ' sent nothing')), 3000).unref();
    });
    assert.deepEqual(first, [undefined, 'data: first\n\n']);
  }
});
