// Run with node --import tsx --test scripts/selfplay-proxy.test.mjs.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import Fastify from 'fastify';

const dir = mkdtempSync(join(tmpdir(), 'selfplay-proxy-'));
process.env.WEBGFA_DB = join(dir, 'test.db');
const engine = Buffer.concat([randomBytes(50_000), Buffer.alloc(100_000, 'engine ')]);
const backend = createServer((req, res) => {
  if (req.url.startsWith('/api/')) return res.setHeader('content-type', 'application/json').end(JSON.stringify({ model: 'x'.repeat(5000) }));
  if (req.headers['if-none-match'] === 'W/"e"') return res.writeHead(304, { etag: 'W/"e"' }).end();
  const headers = { 'content-type': 'application/wasm', etag: 'W/"e"', 'accept-ranges': 'bytes', 'cache-control': 'no-cache' };
  if (req.headers.range) return res.writeHead(206, { ...headers, 'content-range': `bytes 0-1999/${engine.length}`, 'content-length': 2000 }).end(engine.subarray(0, 2000));
  res.writeHead(200, { ...headers, 'content-length': engine.length }).end(req.method === 'HEAD' ? undefined : engine);
});
await new Promise(done => backend.listen(0, '127.0.0.1', done));
process.env.WEBGFA_ROOKERY_PORT = String(backend.address().port);
const { db, users } = await import('../src/database.ts');
const { registerSelfplay } = await import('../src/selfplay.ts');
const selfplay = await import('../src/selfplay-optout.ts');
const app = Fastify();
// The launcher's own Vary value has to survive.
app.addHook('onRequest', async (_, reply) => { reply.raw.setHeader('vary', 'Origin'); });
registerSelfplay(app);
await app.listen({ host: '127.0.0.1', port: 0 });
const port = app.server.address().port;
test.after(async () => {
  backend.closeAllConnections();
  backend.close();
  app.server.closeAllConnections();
  await app.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
const get = (path, headers = {}, method = 'GET') => new Promise((done, fail) => request({ host: '127.0.0.1', port, path, method, headers }, res => {
  const chunks = [];
  res.on('data', chunk => chunks.push(chunk)).on('end', () => done({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
}).on('error', fail).end());

test('the self-play engine goes out compressed, and ranges and revalidation still work', async () => {
  const gzip = { 'accept-encoding': 'gzip, br' };
  const path = '/engine/engine.wasm';
  const packed = await get(path, gzip);
  assert.equal(packed.headers['content-encoding'], 'gzip');
  assert.equal(packed.headers['accept-ranges'], undefined);
  assert.equal(packed.headers['content-length'], undefined);
  assert.equal(packed.headers.vary, 'Origin, Accept-Encoding');
  assert.equal(packed.headers.etag, 'W/"e"');
  assert.ok(packed.body.length < engine.length / 2);
  assert.ok(gunzipSync(packed.body).equals(engine));

  const plain = await get(path);
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.equal(plain.headers['content-length'], String(engine.length));
  assert.ok(plain.body.equals(engine));
  assert.equal((await get(path, { ...gzip, 'if-none-match': 'W/"e"' })).status, 304);
  const part = await get(path, { ...gzip, range: 'bytes=0-1999' });
  assert.equal(part.status, 206);
  assert.ok(part.body.equals(engine.subarray(0, 2000)));
  assert.equal((await get(path, gzip, 'HEAD')).headers['content-length'], String(engine.length));
  assert.equal((await get('/api/model', gzip)).headers['content-encoding'], undefined);
});

test('a new account never gets the self-play settings of a deleted one', async () => {
  const { renameAccount } = await import('../src/account-rename.ts');
  const settings = name => [selfplay.selfplayCores(name), selfplay.selfplayOptedOut(name), selfplay.selfplayOptIns().some(row => row.username === name)];
  for (const optedOut of [true, false]) {
    users.create({ username: 'bob', password: 'x' });
    selfplay.setSelfplayCores('bob', 16, 'admin');
    selfplay.setSelfplayOptOut('bob', optedOut, 'admin');
    assert.deepEqual(settings('bob'), [16, optedOut, !optedOut]);
    users.delete('bob');
    users.create({ username: 'bob', password: 'y' });
    assert.deepEqual(settings('bob'), [null, false, false]);
    users.delete('bob');
  }
  // Settings an admin made for someone else stay when that admin's account goes, and a rename keeps them all.
  for (const username of ['admin', 'casey']) users.create({ username, password: 'x' });
  selfplay.setSelfplayCores('casey', 4, 'admin');
  selfplay.setSelfplayOptOut('casey', true, 'admin');
  users.delete('admin');
  assert.deepEqual(settings('casey'), [4, true, false]);
  assert.equal(renameAccount('casey', 'robin', { by: 'admin' }).ok, true);
  assert.deepEqual(settings('robin'), [4, true, false]);
});
