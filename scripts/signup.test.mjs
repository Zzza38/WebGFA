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
let mailDown = false;
const smtp = createServer(socket => {
  if (mailDown) return socket.destroy();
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
const { coinHistory, db, users, metadata } = await load('database.ts');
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
  assert.equal(list.json().users.find(user => user.username === 'Untouched').password, 'x');
});

test('an account renamed during the export is listed once, with its own saves', async t => {
  users.create({ username: 'Mover', password: 'pw-Mover', session_id: 'mover-session', ...created });
  await post('saves/upload', { games: [{ game: 'Slope', data: { localStorage: { best: 'Mover' } } }] }, 'mover-session');
  const history = coinHistory.get;
  t.after(() => { coinHistory.get = history; });
  // The coin history is the last thing read for an account, so the rename lands right after its turn.
  coinHistory.get = name => {
    if (name === 'Mover') setImmediate(() => {
      coinHistory.get = history;
      assert.equal(rename.renameAccount('Mover', 'Moved', { by: 'Boss' }).ok, true);
      users.create({ username: 'Mover', password: 'someone else', ...created });
    });
    return history(name);
  };
  const { users: exported, gamePopularity } = (await app.inject({ url: '/api/admin-export-database', cookies: { uid: 'boss-session' } })).json();
  assert.ok(gamePopularity.updated);
  assert.ok(users.exists('Moved'));
  assert.deepEqual(Object.values(exported).filter(user => user.password === 'pw-Mover').map(user => user.save.localStorage.best), ['Mover']);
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

const expire = name => users.setCreationId(name, users.get(name).creation_id.replace(/^(signup:\d+:)\d+/, '$11'));
const start = (username, email, session = guest()) =>
  post('quick-signup', { username, email, password: 'password' }, session, '198.51.100.' + visitor);

test('an abandoned popup signup stops holding its name and email once it runs out', async () => {
  // A new address each round, because one address only gets 5 emails an hour.
  let email;
  const link = (username, email) => post('request-account-creation', { username, email }, guest(), '203.0.113.50');
  const ways = {
    'the account link form, same name': () => link('Casey', email),
    'the account link form, same email': () => link('Someone', email),
    'the popup with other capitals': () => start('casey', 'new@site.example'),
    'an admin creating the account': () => post('admin-create-user', { username: 'Casey', password: 'x' }),
    'an admin renaming someone': () => post('admin-rename-user', { username: 'Renamed', newUsername: 'Casey' }),
    'a link signup changing its name': () => post('create-account', { username: 'Waiting', password: 'password', creationID: 'link-id', updatedUsername: 'Casey' }, guest()),
    'the forced rename screen': () => post('choose-username', { username: 'casey' }, 'forced-session'),
  };
  for (const [i, [way, attempt]] of Object.entries(ways).entries()) {
    email = `casey${i}@site.example`;
    for (const name of ['Casey', 'casey', 'Someone', 'Renamed', 'Waiting', 'Forced']) users.delete(name);
    users.create({ username: 'Renamed', password: 'x', ...created });
    users.create({ username: 'Waiting', password: 'x', creation_id: 'link-id' });
    users.create({ username: 'Forced', password: 'x', session_id: 'forced-session', ...created });
    rename.setRenameRequired('Forced', true, 'Boss');
    assert.equal((await start('Casey', email)).statusCode, 200);
    assert.equal((await attempt()).statusCode, 409, `${way}: still waiting`);
    assert.equal((await login('Casey', 'password')).body, 'Finish verifying your email first.');
    expire('Casey');
    assert.equal((await login('Casey', 'password')).body, "User doesn't exist");
    const after = await attempt();
    assert.equal(after.statusCode, 200, `${way}: ${after.body}`);
  }
  // A link in an email never runs out.
  users.create({ username: 'Linkonly', password: 'x', email: 'linkonly@site.example', creation_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' });
  assert.equal((await start('linkonly', 'free@site.example')).statusCode, 409);
  assert.equal((await start('Free', 'linkonly@site.example')).statusCode, 409);
  assert.ok(users.get('Linkonly'));
});

test('a waiting signup can fix the capitals of its name, and a refused change keeps its code', async () => {
  const session = guest();
  assert.equal((await start('Sammy', 'sammy@site.example', session)).statusCode, 200);
  assert.equal((await start('sammy', 'sammy@site.example', session)).statusCode, 200);
  assert.equal(users.get('Sammy'), undefined);
  assert.equal((await start('SAMMY', 'sammy2@site.example', session)).statusCode, 200, 'the capitals and the email');
  assert.equal(users.get('sammy'), undefined);
  assert.equal((await start('sAmmy', 'thief@site.example')).statusCode, 409, 'not from another browser');
  assert.equal((await start('boss', 'sammy2@site.example', session)).body, 'That username is taken.');
  const code = users.get('SAMMY').creation_id.split(':')[1];
  assert.equal((await post('verify-signup', { username: 'SAMMY', code }, session)).statusCode, 200);
  assert.equal((await start('sammy', 'sammy3@site.example', session)).statusCode, 409, 'a finished account is taken');
});

test('new names stop at 30 characters, and accounts that already have an odd one still work', async () => {
  users.create({ username: 'Longer', password: 'x', creation_id: 'longer' });
  const finish = updatedUsername => post('create-account', { username: 'Longer', password: 'password', creationID: 'longer', updatedUsername }, guest());
  for (const name of ['x'.repeat(31), 'c'.repeat(100_000) + 'x']) {
    const started = performance.now();
    assert.equal((await finish(name)).statusCode, 400);
    assert.equal((await post('admin-create-user', { username: name, password: 'x' })).statusCode, 400);
    assert.ok(performance.now() - started < 1000);
  }
  const long = 'c'.repeat(3000) + 'x';
  for (const name of [long, 'Two Words', 'ab']) {
    users.create({ username: name, password: 'pw-odd', ...created });
    assert.equal((await login(name, 'pw-odd')).statusCode, 200, name.slice(0, 20));
  }
  const started = performance.now();
  assert.equal((await app.inject({ url: '/api/admin-username-filter', cookies: { uid: 'boss-session' } })).statusCode, 200);
  assert.ok(performance.now() - started < 1000);
  assert.equal((await post('admin-reset-password', { username: long, newPassword: 'other' })).statusCode, 200);
  assert.equal((await post('admin-rename-user', { username: long, newUsername: 'Shorter' })).statusCode, 200);
  assert.equal((await login('Shorter', 'other')).statusCode, 200);
});

test('login ignores spaces around the username but not around the password', async () => {
  for (const name of ['Boss ', ' boss']) {
    const response = await login(name, 'pw');
    assert.equal(response.statusCode, 200, JSON.stringify(name));
    assert.equal(response.headers['x-webgfa-username'], 'Boss');
    assert.equal((await login(name, 'pw ')).statusCode, 401);
  }
  users.create({ username: 'Spaced ', password: 'pw-spaced', ...created });
  assert.equal((await login('Spaced ', 'pw-spaced')).statusCode, 200);
});

test('an old name that still logs in can also reset the password', async () => {
  users.create({ username: 'Forgetful', password: 'pw-lost', email: 'forgetful@site.example', ...created });
  assert.equal((await post('admin-rename-user', { username: 'Forgetful', newUsername: 'Player77777', requireNewName: true })).statusCode, 200);
  const before = mail.length;
  const arrived = async () => { for (let i = 0; i < 100 && mail.length === before; i++) await new Promise(done => setTimeout(done, 20)); return mail.length - before; };
  assert.equal((await post('request-password-reset', { username: 'forgetful' }, guest())).statusCode, 200);
  assert.equal(await arrived(), 1);
  const code = /\b\d{6}\b/.exec(mail.at(-1).replace(/^[\s\S]*?\r\n\r\n/, ''))[0];
  const done = await post('confirm-password-reset', { username: 'Forgetful', code, password: 'pw-found' }, guest());
  assert.deepEqual([done.statusCode, done.json()], [200, { username: 'Player77777' }]);
  assert.equal((await login('Forgetful', 'pw-found')).statusCode, 200);
  // The login used the old name up.
  assert.equal((await post('confirm-password-reset', { username: 'Forgetful', code, password: 'pw-again' }, guest())).statusCode, 410);
});

const codeFrom = message => /\b\d{6}\b/.exec(message.replace(/^[\s\S]*?\r\n\r\n/, ''))[0];
const until = async ready => { for (let i = 0; i < 150 && !await ready(); i++) await new Promise(done => setTimeout(done, 20)); };

test('a password code can be asked for again right away once the last one is gone', async () => {
  users.create({ username: 'Locked', password: 'x', email: 'locked@site.example', ...created });
  const ask = username => post('request-password-reset', { username }, guest());
  const guess = code => post('confirm-password-reset', { username: 'Locked', code, password: 'pw-new' }, guest());
  let before = mail.length;
  await ask('Locked');
  await until(() => mail.length > before);
  await ask('Locked');
  await new Promise(done => setTimeout(done, 200));
  assert.equal(mail.length, before + 1, 'the code just sent still works, so no second email');
  const wrong = codeFrom(mail.at(-1)) === '000000' ? '111111' : '000000';
  for (let i = 1; i <= 5; i++) assert.equal((await guess(wrong)).statusCode, i < 5 ? 400 : 429);
  await ask('Locked');
  await until(() => mail.length > before + 1);
  assert.equal(mail.length, before + 2);
  assert.equal((await guess(codeFrom(mail.at(-1)))).statusCode, 200);

  // The first email fails and the next request goes through.
  users.create({ username: 'Unlucky', password: 'x', email: 'unlucky@site.example', ...created });
  before = mail.length;
  mailDown = true;
  assert.equal((await ask('Unlucky')).statusCode, 200);
  await new Promise(done => setTimeout(done, 300));
  mailDown = false;
  await ask('Unlucky');
  await until(() => mail.length > before);
  assert.equal(mail.length, before + 1);
});

test('emailed links ask for the same password length as the popup', async () => {
  users.create({ username: 'Linkmade', password: 'x', creation_id: 'made', ...created });
  const make = password => post('create-account', { username: 'Linkmade', password, creationID: 'made' }, guest());
  for (const password of ['a', '12345', 'x'.repeat(101)]) {
    const response = await make(password);
    assert.deepEqual([response.statusCode, response.body], [400, 'Passwords need 6 to 100 characters.']);
  }
  assert.equal((await make('123456')).statusCode, 200);
  users.setResetId('Linkmade', 'reset-me');
  const reset = password => post('reset-password', { username: 'Linkmade', password, resetID: 'reset-me' }, guest());
  assert.deepEqual([(await reset('12345')).statusCode, (await reset('654321')).statusCode], [400, 200]);
});

test('admins can rename themselves but not lock themselves out', async () => {
  users.create({ username: 'Chief', password: 'x', permissions: 'admin', session_id: 'chief-session', ...created });
  const change = body => post('admin-rename-user', { username: 'Chief', newUsername: 'ChiefTwo', ...body }, 'chief-session');
  const refused = await change({ requireNewName: true });
  assert.deepEqual([refused.statusCode, refused.json()], [400, { error: "You can't lock yourself out." }]);
  assert.ok(users.exists('Chief'), 'nothing was renamed');
  assert.equal((await change({ requireNewName: false })).statusCode, 200);
  assert.equal(rename.renameRequired('ChiefTwo'), false);
});

test('a lock left behind by an older delete is gone after a restart', async () => {
  users.create({ username: 'Stays', password: 'x', ...created });
  rename.setRenameRequired('Stays', true, 'Boss');
  db.prepare("INSERT INTO rename_required VALUES ('Orphan', 1, 'Boss')").run();
  db.prepare("INSERT INTO login_aliases (alias_hash, username, created_at) VALUES ('hash', 'Orphan', 1)").run();
  await import(pathToFileURL(join(dir, 'src/account-rename.ts')) + '?restarted');
  assert.equal(rename.renameRequired('Orphan'), false);
  assert.equal(db.prepare("SELECT count(*) FROM login_aliases WHERE username = 'Orphan'").pluck().get(), 0);
  assert.equal(rename.renameRequired('Stays'), true);
});

test('names every object has are not API services', async () => {
  // admin-update-user-save changed only the old backup, which no player reads, so it is gone.
  for (const service of ['toString', 'constructor', 'valueOf', 'hasOwnProperty', '__proto__', 'no-such-service', 'admin-update-user-save']) {
    for (const method of ['GET', 'POST']) {
      const response = await Promise.race([
        app.inject({ method, url: '/api/' + service, cookies: { uid: 'boss-session' } }),
        new Promise(done => setTimeout(done, 2000, { statusCode: 'no answer' }).unref()),
      ]);
      assert.equal(response.statusCode, 400, `${method} ${service}`);
    }
  }
});
