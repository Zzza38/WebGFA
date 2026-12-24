import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';

test('backup includes committed WAL data, protects the previous copy on failure and caps daily files', t => {
  const root = mkdtempSync(join(tmpdir(), 'webgfa-db-'));
  const dir = join(root, 'backups');
  const source = join(root, 'source.db');
  const db = new Database(source);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  db.pragma('journal_mode = WAL');
  db.exec("CREATE TABLE users(username TEXT); CREATE TABLE user_sessions(session_id TEXT); INSERT INTO users VALUES ('sample')");
  mkdirSync(dir, { mode: 0o700 });
  for (let day = 10; day <= 24; day++) writeFileSync(join(dir, 'webgfa-2000-01-' + day + '.sqlite'), '');
  writeFileSync(join(dir, 'manual.sqlite'), 'keep');

  const run = path => spawnSync(process.execPath, [join(import.meta.dirname, 'backup-db.mjs')], {
    env: { ...process.env, WEBGFA_DB: path, WEBGFA_CHAT_DB: '', WEBGFA_BACKUP_DIR: dir }, encoding: 'utf8',
  });
  const first = run(source);
  assert.equal(first.status, 0, first.stderr);
  const files = readdirSync(dir).sort();
  assert.equal(files.length, 15);
  assert.equal(files[1], 'webgfa-2000-01-12.sqlite');
  assert.equal(readFileSync(join(dir, 'manual.sqlite'), 'utf8'), 'keep');
  const latest = join(dir, files.at(-1));
  assert.equal(statSync(latest).mode & 0o777, 0o600);
  const copy = new Database(latest, { readonly: true });
  try {
    assert.equal(copy.prepare('SELECT username FROM users').pluck().get(), 'sample');
  } finally {
    copy.close();
  }
  const previous = readFileSync(latest);
  const empty = join(root, 'empty.db');
  new Database(empty).close();
  writeFileSync(join(dir, 'webgfa-2000-01-11.sqlite'), '');
  const before = readdirSync(dir).sort();
  for (const file of [empty, join(root, 'missing.db')]) {
    assert.notEqual(run(file).status, 0);
    assert.deepEqual(readFileSync(latest), previous);
    assert.deepEqual(readdirSync(dir).sort(), before);
  }
});

test('backup covers the Messages database on its own schedule and clears stopped runs', t => {
  const root = mkdtempSync(join(tmpdir(), 'webgfa-db-chat-'));
  const dir = join(root, 'backups');
  const source = join(root, 'data/source.db');
  mkdirSync(join(root, 'data/chat'), { recursive: true });
  mkdirSync(dir, { mode: 0o700 });
  const db = new Database(source);
  const chat = new Database(join(root, 'data/chat/messages.sqlite'));
  t.after(() => { db.close(); chat.close(); rmSync(root, { recursive: true, force: true }); });
  db.exec('CREATE TABLE users(username TEXT); CREATE TABLE user_sessions(session_id TEXT)');
  chat.pragma('journal_mode = WAL');
  chat.exec("CREATE TABLE chat_messages(id TEXT, body TEXT); INSERT INTO chat_messages VALUES ('1', 'hello')");
  for (let day = 10; day <= 24; day++) writeFileSync(join(dir, 'messages-2000-01-' + day + '.sqlite'), '');
  writeFileSync(join(dir, 'webgfa-2000-01-10.sqlite'), '');
  const hoursAgo = hours => new Date(Date.now() - hours * 60 * 60_000);
  for (const [name, hours] of [['.snapshot-old', 5], ['.snapshot-fresh', 1], ['mine', 5]]) {
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, 'partial.sqlite'), '');
    utimesSync(join(dir, name), hoursAgo(hours), hoursAgo(hours));
  }
  const run = () => spawnSync(process.execPath, [join(import.meta.dirname, 'backup-db.mjs')], {
    env: { ...process.env, WEBGFA_DB: source, WEBGFA_CHAT_DB: '', WEBGFA_BACKUP_DIR: dir }, encoding: 'utf8',
  });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  const files = name => readdirSync(dir).filter(file => file.startsWith(name + '-')).sort();
  assert.equal(files('messages').length, 14);
  assert.equal(files('messages')[0], 'messages-2000-01-12.sqlite');
  assert.equal(files('webgfa').length, 2, 'the two kinds rotate separately');
  const latest = join(dir, files('messages').at(-1));
  assert.equal(statSync(latest).mode & 0o777, 0o600);
  const copy = new Database(latest, { readonly: true });
  assert.equal(copy.prepare('SELECT body FROM chat_messages').pluck().get(), 'hello');
  copy.close();
  assert.deepEqual(readdirSync(dir).filter(name => !name.includes('20')).sort(), ['.snapshot-fresh', 'mine']);

  // A Messages database that is not one fails the run without costing the main backup or the older copies.
  chat.exec('DROP TABLE chat_messages');
  rmSync(join(dir, files('webgfa').at(-1)));
  const before = files('messages');
  assert.equal(run().status, 1);
  assert.equal(files('webgfa').length, 2);
  assert.deepEqual(files('messages'), before);
});

test('backup finishes while another process keeps writing', { timeout: 60_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'webgfa-db-busy-'));
  const source = join(root, 'source.db');
  const db = new Database(source);
  let writer;
  t.after(() => { writer?.kill('SIGKILL'); db.close(); rmSync(root, { recursive: true, force: true }); });
  db.pragma('journal_mode = WAL');
  db.exec("CREATE TABLE users(username TEXT); CREATE TABLE user_sessions(session_id TEXT); INSERT INTO users VALUES ('sample'); CREATE TABLE big(data BLOB)");
  const add = db.prepare('INSERT INTO big VALUES (zeroblob(1048576))');
  for (let i = 0; i < 40; i++) add.run();
  writer = spawn(process.execPath, ['--input-type=module', '-e', `
    import Database from 'better-sqlite3';
    const db = new Database(${JSON.stringify(source)});
    db.pragma('busy_timeout = 5000');
    db.pragma('synchronous = OFF');
    const write = db.prepare("INSERT INTO user_sessions VALUES ('x')");
    setInterval(() => write.run(), 3);
    console.log('writing');`], { cwd: join(import.meta.dirname, '..'), stdio: ['ignore', 'pipe', 'inherit'] });
  await once(writer.stdout, 'data');
  const backup = spawnSync(process.execPath, [join(import.meta.dirname, 'backup-db.mjs')], {
    env: { ...process.env, WEBGFA_DB: source, WEBGFA_CHAT_DB: '', WEBGFA_BACKUP_DIR: join(root, 'backups') }, encoding: 'utf8', timeout: 20_000,
  });
  assert.equal(writer.exitCode, null, 'still writing');
  assert.equal(backup.status, 0, backup.stderr || 'timed out');
});
