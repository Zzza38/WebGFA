// Run with node --import tsx --test scripts/quasar.test.mjs.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';

test('Quasar receives only the current WebGFA identity and loses chat access on logout', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'quasar-proxy-'));
  process.env.WEBGFA_DB = join(dir, 'test.db');
  process.env.QUASAR_BRIDGE_SECRET = randomUUID();
  const { registerQuasar } = await import('../src/quasar.ts');
  const { db, users, markEmailVerified } = await import('../src/database.ts');
  const app = Fastify();
  let state = 'linked';
  const backend = createServer((req, res) => {
    if (req.url.endsWith('/api/webgfa')) {
      res.statusCode = state === 'denied' ? 403 : state === 'down' ? 503 : 200;
      return res.end(JSON.stringify({ status: state }));
    }
    if (req.url.endsWith('/events')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('first');
      const timer = setInterval(() => res.write('ping'), 50);
      res.on('close', () => clearInterval(timer));
      return;
    }
    res.setHeader('set-cookie', 'other=ignored');
    res.end(JSON.stringify(req.headers));
  });
  t.after(async () => {
    backend.closeAllConnections();
    backend.close();
    await app.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
  process.env.QUASAR_TOOL_URL = 'http://127.0.0.1:' + backend.address().port;
  await app.register(cookie);
  registerQuasar(app);
  const url = (await app.listen({ host: '127.0.0.1', port: 0 })) + '/tools/quasar';
  const headers = { cookie: 'uid=sample', authorization: 'ignored', 'x-webgfa-user': 'ignored', 'x-webgfa-bridge': 'ignored' };
  const read = async () => {
    const response = await fetch(url + '/api/read', { headers });
    assert.equal(response.headers.get('set-cookie'), null);
    assert.match(response.headers.get('cache-control'), /no-store/);
    const forwarded = await response.json();
    assert.equal(forwarded.cookie, undefined);
    assert.equal(forwarded.authorization, undefined);
    assert.equal(forwarded['x-webgfa-bridge'], process.env.QUASAR_BRIDGE_SECRET);
    return forwarded['x-webgfa-user'] && JSON.parse(Buffer.from(forwarded['x-webgfa-user'], 'base64url'));
  };
  assert.equal(await read(), undefined);
  const prompt = await (await fetch(url, { headers })).text();
  assert.match(prompt, /Create account/);
  assert.match(prompt, /Sign in/);
  const toolbar = url + '/api/toolbar';
  const guest = await fetch(toolbar, { headers });
  assert.deepEqual(await guest.json(), { status: 'guest' });
  assert.match(guest.headers.get('cache-control'), /no-store/);
  const member = { username: 'test', password: 'unused', session_id: 'sample', email: 'Test@example.org' };
  users.create({ ...member, creation_id: 'pending' });
  assert.equal(await read(), undefined);
  db.prepare('UPDATE users SET creation_id=NULL').run();
  assert.deepEqual(await (await fetch(toolbar, { headers })).json(), { status: 'setup', webgfaUsername: member.username });
  assert.equal((await fetch(toolbar, { method: 'POST', headers })).status, 409);
  const block = await (await fetch(url + '/toolbar-block', { headers })).json();
  assert.equal(block['x-webgfa-user'], undefined);
  assert.equal(db.prepare('SELECT COUNT(*) FROM quasar_identities').pluck().get(), 0);
  assert.match(await (await fetch(url, { headers })).text(), /Create or connect Quasar account/);
  const start = origin => fetch(url + '?start=1', { method: 'POST', headers: { ...headers, origin } });
  assert.equal((await start('https://untrusted.example')).status, 403);
  assert.equal(db.prepare('SELECT COUNT(*) FROM quasar_identities').pluck().get(), 0);
  assert.ok((await (await start(new URL(url).origin)).json())['x-webgfa-user']);
  state = 'new';
  assert.match(await (await fetch(url, { headers })).text(), /Create or connect Quasar account/);
  state = 'guest';
  assert.match(await (await fetch(url, { headers })).text(), /Create account/);
  state = 'denied';
  assert.equal((await fetch(url, { headers })).status, 403);
  state = 'down';
  assert.equal((await fetch(url, { headers })).status, 502);
  state = 'linked';
  assert.ok((await (await fetch(url, { headers })).json())['x-webgfa-user']);
  const first = await read();
  const linked = await (await fetch(toolbar, { headers })).json();
  assert.equal(JSON.parse(Buffer.from(linked['x-webgfa-user'], 'base64url')).id, first.id);
  assert.equal(first.email, 'test@example.org');
  assert.equal(first.username, member.username);
  assert.equal(first.emailVerified, false);
  assert.match(first.session, /^[a-f0-9]{64}$/);
  assert.ok(first.signedAt > 0);
  markEmailVerified(member.username, member.email);
  assert.equal((await read()).emailVerified, true);
  assert.equal((await read()).session, first.session);
  db.prepare("UPDATE users SET email='other@example.org'").run();
  assert.equal((await read()).id, first.id);
  assert.equal((await read()).emailVerified, false);
  const stream = await fetch(url + '/events', { headers, signal: AbortSignal.timeout(5000) });
  const reader = stream.body.getReader();
  assert.equal((await reader.read()).done, false);
  db.prepare('DELETE FROM user_sessions').run();
  while (!(await reader.read()).done) { /* drain already queued events */ }
  assert.equal(await read(), undefined);
  users.delete(member.username);
  users.create(member);
  assert.notEqual((await read()).id, first.id);
});
