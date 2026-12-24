// Run with node --import tsx --test scripts/chat-proxy.test.mjs.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';

const dir = mkdtempSync(join(tmpdir(), 'chat-proxy-'));
process.env.WEBGFA_DB = join(dir, 'test.db');
const { registerChat } = await import('../src/chat.ts');
mkdirSync(join(dir, '.webgfa-chat/.next'), { recursive: true });
writeFileSync(join(dir, '.webgfa-chat/.next/BUILD_ID'), 'test');
mkdirSync(join(dir, 'chat'));
// Stands in for Messages. The header x-seen reports the session it was given.
writeFileSync(join(dir, 'chat/serve.cjs'), `const server = require('node:http').createServer((req, res) => {
  res.setHeader('x-seen', req.headers['x-webgfa-session'] || 'none');
  const json = JSON.stringify({ chats: Array.from({ length: 300 }, (_, i) => 'Chat ' + i) });
  if (req.url === '/tools/messages/') return res.setHeader('content-type', 'text/html; charset=utf-8').end('<html><head></head><body>' + 'é'.repeat(3000) + '</body></html>');
  if (req.url === '/api/trpc/small') return res.setHeader('content-type', 'application/json').setHeader('content-length', 2).end('{}');
  if (req.url === '/api/trpc/none') return res.writeHead(304, { 'content-type': 'application/json', etag: '"a"' }).end();
  if (req.url.startsWith('/api/trpc/')) return res.setHeader('content-type', 'application/json').setHeader('vary', 'trpc-accept').setHeader('etag', '"a"').setHeader('content-length', json.length).end(json);
  if (req.url.startsWith('/api/chat/images/')) return res.setHeader('content-type', 'image/png').end('p'.repeat(5000));
  res.setHeader('content-type', 'text/javascript').end('1');
});
server.listen(0, '127.0.0.1', () => process.send(server.address().port));
process.on('disconnect', () => process.exit());`);
const app = Fastify();
await app.register(cookie);
registerChat(app, dir, () => '<script id="added"></script>');
await app.listen({ host: '127.0.0.1', port: 0 });
const port = app.server.address().port;
test.after(async () => {
  app.server.closeAllConnections();
  await app.close();
  (await import('../src/database.ts')).db.close();
  rmSync(dir, { recursive: true, force: true });
});
const get = (path, headers = {}, method = 'GET') => new Promise((done, fail) => {
  const req = request({ host: '127.0.0.1', port, path, method, headers, timeout: 4000 }, res => {
    const chunks = [];
    res.on('data', chunk => chunks.push(chunk)).on('end', () => done({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })).on('error', fail);
  }).on('timeout', () => req.destroy(new Error('no answer'))).on('error', fail);
  req.end();
});

test('a malformed session cookie never leaves a Messages request hanging', async () => {
  for (const uid of ['%0A', '%E2%9C%93', 'a%20b', '%']) {
    for (const path of ['/tools/messages/sw.js', '/_next/static/chunks/a.js']) {
      const answer = await get(path, { cookie: 'uid=' + uid });
      assert.equal(answer.status, 200, uid);
      assert.equal(answer.headers['x-seen'], 'none');
    }
  }
  const session = '0c1b6a52-59b3-4f3c-9f0e-6d6c5a3f7f10';
  assert.equal((await get('/tools/messages/sw.js', { cookie: 'uid=' + session })).headers['x-seen'], session);
  assert.equal((await get('/tools/messages/sw.js', { cookie: 'uid=GUEST-ACCOUNT-1' })).headers['x-seen'], 'none');
});

test('Messages pages and lists go out compressed, and nothing else changes', async () => {
  const gzip = { 'accept-encoding': 'gzip, deflate, br' };
  const plain = await get('/api/trpc/chat.inbox');
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.equal(plain.headers.etag, '"a"');
  const small = await get('/api/trpc/chat.inbox', gzip);
  assert.equal(small.headers['content-encoding'], 'gzip');
  assert.equal(small.headers['content-length'], undefined);
  assert.equal(small.headers.vary, 'trpc-accept, Accept-Encoding');
  assert.equal(small.headers.etag, 'W/"a"');
  assert.ok(small.body.length < plain.body.length / 2);
  assert.deepEqual(gunzipSync(small.body), plain.body);

  const page = await get('/tools/messages/', gzip);
  assert.equal(page.headers['content-encoding'], 'gzip');
  assert.equal(gunzipSync(page.body).toString(), (await get('/tools/messages/')).body.toString());
  assert.match(gunzipSync(page.body).toString(), /<head><script id="added"><\/script>.*é{3000}/);

  for (const [path, headers, method] of [
    ['/api/trpc/chat.inbox', { 'accept-encoding': 'gzip;q=0, br' }], ['/api/trpc/chat.inbox', gzip, 'HEAD'],
    ['/api/trpc/small', gzip], ['/api/trpc/none', gzip], ['/api/chat/images/a/b', gzip],
  ]) assert.equal((await get(path, headers, method)).headers['content-encoding'], undefined, path);
  assert.equal((await get('/api/trpc/none', gzip)).status, 304);
});
