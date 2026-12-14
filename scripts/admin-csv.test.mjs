// Run with node --import tsx --test scripts/admin-csv.test.mjs.
import assert from 'node:assert/strict';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';

test('only admins can download the request log from the server directory', async t => {
  // Keep the real log, configuration and accounts out of this test.
  const root = resolve(import.meta.dirname, '..');
  const dir = mkdtempSync(join(tmpdir(), 'webgfa-csv-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(join(root, 'src'), join(dir, 'src'), { recursive: true });
  for (const name of ['package.json', 'games.json']) copyFileSync(join(root, name), join(dir, name));
  copyFileSync(join(root, 'default-config.json'), join(dir, 'config.json'));
  for (const name of ['node_modules', 'static']) symlinkSync(join(root, name), join(dir, name), 'dir');
  process.env.WEBGFA_DB = join(dir, 'test.db');
  const { db, users } = await import(pathToFileURL(join(dir, 'src/database.ts')));
  const app = Fastify();
  t.after(async () => {
    await app.close();
    db.close();
  });
  const { handleApiRequest } = await import(pathToFileURL(join(dir, 'src/api.ts')));
  await app.register(cookie);
  app.get('/api/getCSV', handleApiRequest);
  const download = uid => app.inject({ method: 'GET', url: '/api/getCSV', cookies: { uid } });
  users.create({ username: 'member', password: 'unused', permissions: 'nonadmin', session_id: 'regular' });
  users.create({ username: 'owner', password: 'unused', permissions: 'test, admin', session_id: 'owner' });
  assert.equal((await download('unknown')).statusCode, 401);
  assert.equal((await download('GUEST-ACCOUNT-guest')).statusCode, 403);
  assert.equal((await download('regular')).statusCode, 403);
  assert.equal((await download('owner')).statusCode, 404);
  const csv = 'Path,Username,UID,Date\r\n/,member,example,2026-01-01\r\n';
  mkdirSync(join(dir, 'logs'));
  writeFileSync(join(dir, 'logs/webgfa.csv'), csv);
  const result = await download('owner');
  assert.equal(result.statusCode, 200);
  assert.equal(result.body, csv);
  assert.match(result.headers['content-type'], /^text\/csv/);
  assert.equal(result.headers['content-disposition'], 'attachment; filename="webgfa.csv"');
  assert.equal(result.headers['cache-control'], 'private, no-store');
});
