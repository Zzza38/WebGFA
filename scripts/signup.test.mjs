// Run with node --import tsx --test scripts/signup.test.mjs.
// Creating, deleting and exporting accounts through the API, with a local mail server.
import assert from 'node:assert/strict';
import { Resolver } from 'node:dns/promises';
import { copyFileSync, cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';

const root = resolve(import.meta.dirname, '..');
const dir = mkdtempSync(join(tmpdir(), 'webgfa-signup-'));
cpSync(join(root, 'src'), join(dir, 'src'), { recursive: true });
for (const name of ['package.json', 'games.json']) copyFileSync(join(root, name), join(dir, name));
for (const name of ['node_modules', 'static']) symlinkSync(join(root, name), join(dir, name), 'dir');
const config = JSON.parse(readFileSync(join(root, 'default-config.json')));
Object.assign(config.features.login, { emailEnabled: true, email: 'site@example.com', url: 'https://site.example' });
writeFileSync(join(dir, 'config.json'), JSON.stringify(config));

Resolver.prototype.resolveMx = async () => [{ exchange: 'mx.example', priority: 1 }];
const mail = [];
const smtp = createServer(socket => {
  let data = false, text = '';
  socket.on('error', () => {});
  socket.write('220 test\r\n');
  socket.on('data', chunk => {
    text += chunk;
    for (let end; (end = text.indexOf(data ? '\r\n.\r\n' : '\r\n')) !== -1;) {
      const line = text.slice(0, end);
      text = text.slice(end + (data ? 5 : 2));
      if (data) { mail.push(line); data = false; socket.write('250 ok\r\n'); }
      else if (/^DATA/i.test(line)) { data = true; socket.write('354 go\r\n'); }
      else if (/^QUIT/i.test(line)) socket.end('221 bye\r\n');
      else socket.write('250 ok\r\n');
    }
  });
});
await new Promise(done => smtp.listen(0, '127.0.0.1', done));

process.env.SMTP_URL = `smtp://127.0.0.1:${smtp.address().port}`;
process.env.WEBGFA_DB = join(dir, 'synthetic.db');
process.env.WEBGFA_CHAT_DB = join(dir, 'no-chat.db');
const load = file => import(pathToFileURL(join(dir, 'src', file)));
const { db, users, metadata } = await load('database.ts');
const { handleLogin, handleApiRequest } = await load('api.ts');
const { registerSaves } = await load('saves.ts');
const rename = await load('account-rename.ts');
const app = Fastify();
await app.register(cookie);
registerSaves(app);
app.post('/login', handleLogin);
app.all('/api/*', handleApiRequest);
test.after(async () => { await app.close(); smtp.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });

const created = { creation_date: '2026-01-02T03:04:05.000Z' };
users.create({ username: 'Boss', password: 'pw', permissions: 'admin', session_id: 'boss-session', email: 'boss@site.example', ...created });
let visitor = 0;
const guest = () => `GUEST-ACCOUNT-${++visitor}`;
const post = (service, payload, session = 'boss-session', ip = '192.0.2.1') =>
  app.inject({ method: 'POST', url: service === '/login' ? service : '/api/' + service, cookies: { uid: session }, headers: { 'cf-connecting-ip': ip }, payload });
const login = (username, password) => post('/login', { username, password }, guest());
async function signup(username, email, session = guest(), ip = '198.51.100.' + visitor) {
  const sent = await post('quick-signup', { username, email, password: 'password' }, session, ip);
  if (sent.statusCode !== 200) return sent;
  const code = users.get(username).creation_id.split(':')[1];
  return post('verify-signup', { username, code }, session, ip);
}

test('the account link form is limited like the other code emails', async () => {
  const session = guest();
  const ask = (username, email, from = session, ip = '203.0.113.1') => post('request-account-creation', { username, email }, from, ip);
  for (let i = 1; i <= 5; i++) assert.equal((await ask('Linked' + i, `linked${i}@site.example`)).statusCode, 200);
  assert.equal(mail.length, 5);
  const sixth = await ask('Linked6', 'linked6@site.example');
  assert.equal(sixth.statusCode, 429);
  assert.equal(users.get('Linked6'), undefined);
  assert.equal(mail.length, 5);
  // A new session each time runs into the limit per address.
  let sent = 5;
  for (let i = 0; i < 30; i++) if ((await ask('Many' + i, `many${i}@site.example`, guest())).statusCode === 200) sent++;
  assert.equal(sent, 30);
  assert.equal((await ask('Elsewhere', 'elsewhere@site.example', guest(), '203.0.113.2')).statusCode, 200);
  assert.equal((await ask('x', 'short@site.example', guest(), '203.0.113.2')).statusCode, 400);
});

test("a reserved old name can't be taken by anyone else", async () => {
  users.create({ username: 'Oldname', password: 'pw-old', ...created });
  assert.equal((await post('admin-rename-user', { username: 'Oldname', newUsername: 'Player55555', requireNewName: true })).statusCode, 200);
  assert.equal((await signup('Oldname', 'taker@site.example')).statusCode, 409);
  assert.equal((await signup('oldname', 'taker@site.example')).statusCode, 409);
  assert.equal((await post('admin-create-user', { username: 'Oldname', password: 'x' })).statusCode, 409);
  assert.equal((await post('request-account-creation', { username: 'Oldname', email: 'taker@site.example' }, guest(), '203.0.113.3')).statusCode, 409);
  users.create({ username: 'Invited', password: 'x', creation_id: 'invite' });
  const finish = updatedUsername => post('create-account', { username: 'Invited', password: 'password', creationID: 'invite', updatedUsername }, guest());
  assert.equal((await finish('Oldname')).statusCode, 409);
  assert.equal((await finish('Invited')).statusCode, 409);
  assert.equal((await finish('INVITED')).statusCode, 200, 'only the capitals change');
  assert.equal((await login('Oldname', 'pw-old')).statusCode, 200);
});

test('signing up still works, including a second code and an expired signup', async () => {
  const session = guest();
  const again = () => post('quick-signup', { username: 'Fresh', email: 'fresh@site.example', password: 'password' }, session, '198.51.100.250');
  assert.equal((await again()).statusCode, 200);
  assert.equal((await again()).statusCode, 200);
  assert.match((await signup('Fresh', 'other@site.example')).body, /signing up with that username right now/);
  users.setCreationId('Fresh', users.get('Fresh').creation_id.replace(/^(signup:\d+:)\d+/, '$11'));
  assert.equal((await signup('Fresh', 'other@site.example')).body, 'Account Created!');
  assert.equal((await signup('fresh', 'third@site.example')).body, 'That username is taken.');
});

test('an admin cannot create a second account for a name or email', async () => {
  const create = body => post('admin-create-user', { password: 'pw', ...body });
  assert.equal((await create({ username: 'boss' })).statusCode, 409);
  assert.equal((await create({ username: 'x'.repeat(60) })).statusCode, 400);
  const taken = await create({ username: 'Second', email: ' BOSS@site.example ' });
  assert.equal(taken.statusCode, 409);
  assert.deepEqual(taken.json(), { error: 'Boss already uses that email.' });
  assert.equal((await create({ username: 'Second', email: 'not an email' })).statusCode, 400);
  assert.equal((await create({ username: 'Second', email: 5 })).statusCode, 400);
  for (const [username, email] of [['Second', ''], ['Third', undefined]]) {
    assert.equal((await create({ username, email })).statusCode, 200);
    assert.equal(users.get(username).email, null);
  }
  assert.equal((await create({ username: 'Fourth', email: 'fourth@site.example' })).statusCode, 200);
});

test("a deleted account's rename lock and cloak don't pass to the next one", async () => {
  users.create({ username: 'Gone', password: 'x', session_id: 'gone-session', ...created });
  metadata.set('cloak:Gone', JSON.stringify({ title: 'Old', icon: 'x', updatedAt: 1 }));
  assert.equal(rename.setRenameRequired('Gone', true, 'Boss'), true);
  assert.equal((await post('admin-delete-user', { username: 'Gone' })).statusCode, 200);
  assert.equal((await signup('Gone', 'gone@site.example')).body, 'Account Created!');
  assert.equal(rename.renameRequired('Gone'), false);
  assert.equal(metadata.get('cloak:Gone'), undefined);
});

test('the export and the user details hold the current saves', async () => {
  users.create({ username: 'Saver', password: 'x', session_id: 'saver-session', ...created });
  // Never migrated: only the old whole-account backup exists.
  const backup = JSON.stringify({ localStorage: { best: '3' } });
  users.create({ username: 'Untouched', password: 'x', save_data: backup, ...created });
  const upload = await post('saves/upload', { games: [{ game: 'Slope', data: { localStorage: { best: '10' } } }] }, 'saver-session');
  assert.equal(upload.json().results.Slope.status, 'saved');
  const { users: exported } = (await app.inject({ url: '/api/admin-export-database', cookies: { uid: 'boss-session' } })).json();
  assert.equal(exported.Saver.save.localStorage.best, '10');
  assert.equal(exported.Untouched.save.localStorage.best, '3');
  assert.equal(exported.Saver.password, 'x');
  const details = await app.inject({ url: '/api/admin-get-user-details?username=Saver', cookies: { uid: 'boss-session' } });
  assert.equal(details.json().save.localStorage.best, '10');
  const list = await app.inject({ url: '/api/admin-get-users', cookies: { uid: 'boss-session' } });
  assert.equal(list.json().users.find(user => user.username === 'Untouched').saveDataSize, backup.length);
});

test('account lookups leave the old backup out, and updates and renames keep it', () => {
  const backup = JSON.stringify({ localStorage: { best: '7' } });
  users.create({ username: 'Backup', password: 'x', session_id: 'backup-session', email: 'backup@site.example', save_data: backup, ...created });
  for (const user of [users.get('Backup'), users.findByName('backup'), users.getBySessionId('backup-session'), users.getByEmail('backup@site.example')]) {
    assert.equal(user.username, 'Backup');
    assert.equal('save_data' in user, false);
  }
  users.update({ ...users.get('Backup'), coins: 5 });
  assert.equal(users.getSaveData('Backup'), backup);
  assert.equal(rename.renameAccount('Backup', 'Kept', { by: 'Boss' }).ok, true);
  assert.equal(users.getSaveData('Kept'), backup);
  assert.match(db.prepare("EXPLAIN QUERY PLAN SELECT username FROM users WHERE email = 'x' COLLATE NOCASE").all()[0].detail, /idx_users_email_nocase/);
});
