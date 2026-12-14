// Run with node --import tsx --test scripts/krillion.test.mjs.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';

test('Krillion refreshes launcher pages without Accept while keeping Next asset validators', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'krillion-cache-'));
  process.env.WEBGFA_DB = join(dir, 'test.db');
  const app = Fastify();
  const upstream = createServer((req, res) => {
    if (req.headers['if-none-match'] || req.headers['if-modified-since']) {
      res.writeHead(304).end();
    } else {
      res.writeHead(200, { 'content-type': 'text/html', etag: '"page"', 'last-modified': new Date().toUTCString() });
      res.end('<html><head></head></html>');
    }
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const mock = t.mock.method(https, 'request', (options, callback) => {
    assert.equal(options.hostname, 'krillion.io');
    return request({ ...options, hostname: '127.0.0.1', port: upstream.address().port }, callback);
  });
  syncBuiltinESMExports();
  t.after(async () => {
    mock.mock.restore();
    syncBuiltinESMExports();
    await app.close();
    upstream.closeAllConnections();
    upstream.close();
    (await import('../src/database.ts')).db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { registerKrillion, PREFIX } = await import('../src/krillion.ts');
  registerKrillion(app);
  const validators = { 'if-none-match': '"page"', 'if-modified-since': new Date().toUTCString() };
  for (const [path, accept] of [['/', null], ['/unlimited/classic?round=1', '*/*'], ['/archive', 'text/html']]) {
    const headers = accept ? { ...validators, accept } : validators;
    const response = await app.inject({ url: PREFIX + path, headers });
    assert.equal(response.statusCode, 200);
    assert.match(response.body, /__webgfa-sw\.js/);
    assert.equal(response.headers.etag, undefined);
    assert.equal(response.headers['last-modified'], undefined);
  }
  const asset = await app.inject({ url: PREFIX + '/_next/static/chunks/app.js', headers: validators });
  assert.equal(asset.statusCode, 304);
});
