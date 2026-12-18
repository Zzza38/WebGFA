// Run with node --import tsx --test scripts/forced-rename.test.mjs.
// An account an admin asked to pick a new username: logging in with its old name, the blocked site, the choice.
import assert from 'node:assert/strict';
import { copyFileSync, cpSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import formbody from '@fastify/formbody';

test('a required rename blocks the site until a new name is chosen', async t => {
  const root = resolve(import.meta.dirname, '..');
  const dir = mkdtempSync(join(tmpdir(), 'webgfa-forced-rename-'));
  cpSync(join(root, 'src'), join(dir, 'src'), { recursive: true });
  for (const name of ['package.json', 'games.json']) copyFileSync(join(root, name), join(dir, name));
  copyFileSync(join(root, 'default-config.json'), join(dir, 'config.json'));
  for (const name of ['node_modules', 'static']) symlinkSync(join(root, name), join(dir, name), 'dir');
  process.env.WEBGFA_DB = join(dir, 'synthetic.db');
  process.env.WEBGFA_CHAT_DB = join(dir, 'no-chat.db');
  const load = file => import(pathToFileURL(join(dir, 'src', file)));
  const { db, users, coinHistory } = await load('database.ts');
  const { handleLogin, handleApiRequest } = await load('api.ts');
  const rename = await load('account-rename.ts');

  const app = Fastify();
  await app.register(cookie);
  await app.register(formbody);
  app.addHook('onRequest', rename.renameGate(path => path.endsWith('/') || path.endsWith('.html')));
  app.post('/login', handleLogin);
  app.all('/api/*', handleApiRequest);
  for (const path of ['/', '/games/slope/', '/account/rename/', '/tools/messages/']) app.get(path, (_, reply) => reply.type('text/html').send('<h1>page</h1>'));
  app.get('/assets/js/site.js', (_, reply) => reply.type('text/javascript').send('// script'));
  t.after(async () => { await app.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });

  users.create({ username: 'Rudename', password: 'pw-synthetic', creation_date: new Date().toISOString() });
  users.create({ username: 'Boss', password: 'pw-boss', permissions: 'admin', session_id: 'boss-session', creation_date: new Date().toISOString() });
  users.create({ username: 'Taken', password: 'x', creation_date: new Date().toISOString() });
  coinHistory.add({ username: 'Rudename', timestamp: 'now', amount: 5, reason: 'synthetic', balance: 5 });
  db.prepare("INSERT INTO game_saves (username, game, data, hash, size, updated_at, uploaded_at) VALUES ('Rudename', 'Slope', '{}', 'h', 2, 1, 1)").run();
  db.prepare("INSERT INTO lb_current (board, stat, cat, player, value, updated_at, first_at) VALUES ('slope', 'best', '', 'account:Rudename', 42, 1, 1)").run();

  const send = (method, url, { session, body, json } = {}) => app.inject({
    method, url, cookies: session ? { uid: session } : {},
    ...(json ? { payload: json } : body ? { payload: new URLSearchParams(body).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } } : {}),
  });
  const login = async (name, password = 'pw-synthetic') => {
    const response = await send('POST', '/login', { body: { username: name, password } });
    return { response, session: response.cookies.find(c => c.name === 'uid')?.value };
  };

  // The admin renames the account and asks for a new name, from the admin panel's endpoints.
  assert.equal((await send('POST', '/api/admin-rename-user', { session: 'boss-session', json: { username: 'Rudename', newUsername: 'Player12345', requireNewName: true } })).statusCode, 200);
  assert.equal((await send('POST', '/api/admin-rename-user', { session: 'boss-session', json: { username: 'Taken', newUsername: 'Boss' } })).statusCode, 409);
  const users1 = (await send('GET', '/api/admin-get-users', { session: 'boss-session' })).json().users;
  assert.equal(users1.find(u => u.username === 'Player12345').renameRequired, true);
  assert.equal(users1.some(u => u.username === 'Rudename'), false);

  // A wrong password through the old name doesn't use it up.
  assert.equal((await login('rudename', 'wrong-password')).response.statusCode, 401);
  // The old name (any capitalization) and the temporary one both log in, straight to the rename screen.
  for (const name of ['rudename', 'Player12345']) {
    const { response, session } = await login(name);
    assert.equal(response.statusCode, 200, name);
    assert.equal(response.headers['x-webgfa-username'], 'Player12345');
    assert.equal(response.headers['x-webgfa-rename'], '/account/rename/');
    assert.ok(session);
  }
  // The old name logs in once. After that only the temporary name works, and the old one stays reserved.
  for (const name of ['Rudename', 'rudename']) assert.equal((await login(name)).response.statusCode, 403, name);
  const { session } = await login('Player12345');

  // Until then the site is closed to it: pages lead to the rename screen, APIs refuse, files still load.
  for (const url of ['/', '/games/slope/', '/tools/messages/']) {
    const response = await send('GET', url, { session });
    assert.equal(response.statusCode, 302, url);
    assert.equal(response.headers.location, '/account/rename/');
  }
  assert.equal((await send('GET', '/api/getGames', { session })).statusCode, 403);
  assert.equal((await send('POST', '/api/save-data', { session, json: { data: '{}' } })).statusCode, 403);
  assert.equal((await send('GET', '/account/rename/', { session })).statusCode, 200);
  assert.equal((await send('GET', '/assets/js/site.js', { session })).statusCode, 200);
  assert.deepEqual((await send('GET', '/api/get-user', { session })).json(), { user: 'Player12345' });
  // Other people are not affected.
  assert.equal((await send('GET', '/', { session: 'boss-session' })).statusCode, 200);

  // The rename screen: same rules and filter as sign-up, plain errors.
  const choose = username => send('POST', '/api/choose-username', { session, json: { username } });
  assert.equal((await choose('x')).statusCode, 400);
  assert.deepEqual((await choose('xX_shpx_Xx'.replace(/[a-z]/g, c => String.fromCharCode((c.charCodeAt(0) - 84) % 26 + 97)))).json(),
    { error: "That username isn't allowed. Pick another." });
  assert.equal((await choose('taken')).statusCode, 409);
  assert.equal((await choose('Rudename')).statusCode, 409, "can't take the old name back");
  const chosen = await choose('NewHandle');
  assert.equal(chosen.statusCode, 200);
  assert.deepEqual(chosen.json(), { username: 'NewHandle' });

  // Done: the same session works everywhere under the new name, and everything came along.
  assert.equal((await send('GET', '/', { session })).statusCode, 200);
  assert.deepEqual((await send('GET', '/api/get-user', { session })).json(), { user: 'NewHandle' });
  assert.equal(coinHistory.get('NewHandle').length, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM game_saves WHERE username = 'NewHandle'").get().n, 1);
  assert.equal(db.prepare("SELECT value FROM lb_current WHERE player = 'account:NewHandle'").get().value, 42);
  assert.equal((await choose('Another')).statusCode, 409, 'only once');
  // The old and temporary names no longer log in; the new one does.
  assert.equal((await login('Rudename')).response.statusCode, 403);
  assert.equal((await login('Player12345')).response.statusCode, 403);
  const fresh = await login('NewHandle');
  assert.equal(fresh.response.statusCode, 200);
  assert.equal(fresh.response.headers['x-webgfa-rename'], undefined);

  // Only admins can rename or require a rename.
  assert.equal((await send('POST', '/api/admin-require-rename', { session, json: { username: 'Boss', required: true } })).statusCode, 403);
  assert.equal((await send('POST', '/api/admin-require-rename', { session: 'boss-session', json: { username: 'NewHandle', required: true } })).statusCode, 200);
  assert.equal((await send('GET', '/', { session })).statusCode, 302);
  assert.equal((await send('POST', '/api/admin-require-rename', { session: 'boss-session', json: { username: 'NewHandle', required: false } })).statusCode, 200);
  assert.equal((await send('GET', '/', { session })).statusCode, 200);
  // Sign-up paths use the filter too.
  const filtered = await send('POST', '/api/admin-create-user', { session: 'boss-session', json: { username: 'big_' + 'nff'.replace(/[a-z]/g, c => String.fromCharCode((c.charCodeAt(0) - 84) % 26 + 97)), password: 'x' } });
  assert.equal(filtered.statusCode, 400);
  assert.equal(filtered.json().error, "That username isn't allowed. Pick another.");
});
