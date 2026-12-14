import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
    env: { ...process.env, WEBGFA_DB: path, WEBGFA_BACKUP_DIR: dir }, encoding: 'utf8',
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
