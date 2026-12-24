// Run with node --import tsx --test scripts/account-migrate.test.mjs.
// pnpm run migrate: a first import, a second run, and a database already in use.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';

const root = resolve(import.meta.dirname, '..');
const dir = mkdtempSync(join(tmpdir(), 'webgfa-migrate-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
mkdirSync(join(dir, 'data'));
cpSync(join(root, 'src'), join(dir, 'src'), { recursive: true });
copyFileSync(join(root, 'package.json'), join(dir, 'package.json'));
symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir');

const migrate = file => spawnSync(process.execPath, ['--import', 'tsx', 'src/migrate-to-sqlite.ts'],
  { cwd: dir, encoding: 'utf8', env: { ...process.env, WEBGFA_DB: join(dir, file) } });
function read(file, use) {
  const db = new Database(join(dir, file));
  try { return use(db); } finally { db.close(); }
}
const names = file => read(file, db => db.prepare('SELECT username FROM users ORDER BY username').pluck().all());

test('a new database gets an admin with a random password, once', () => {
  const first = migrate('fresh.db');
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(names('fresh.db'), ['admin', 'guest']);
  const password = read('fresh.db', db => db.prepare("SELECT password FROM users WHERE username = 'admin'").pluck().get());
  assert.notEqual(password, 'admin');
  assert.ok(password.length >= 12 && first.stdout.includes(password));
  assert.equal(migrate('fresh.db').status, 1);
  assert.equal(read('fresh.db', db => db.prepare("SELECT password FROM users WHERE username = 'admin'").pluck().get()), password);
});

test('a database with accounts is left alone when the JSON file is missing', () => {
  migrate('used.db');
  read('used.db', db => db.exec("DELETE FROM users; INSERT INTO users (username, password) VALUES ('Owner', 'x')"));
  const again = migrate('used.db');
  assert.equal(again.status, 1);
  assert.match(again.stderr, /already holds data/);
  assert.deepEqual(names('used.db'), ['Owner']);
});

test('a play recorded before the first migrate does not stop the admin from being created', () => {
  migrate('played.db');
  read('played.db', db => db.exec("DELETE FROM users; INSERT INTO game_popularity (game_name, url, all_time) VALUES ('Slope', '/games/slope/', 1)"));
  const first = migrate('played.db');
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(names('played.db'), ['admin', 'guest']);
  assert.equal(read('played.db', db => db.prepare('SELECT all_time FROM game_popularity').pluck().get()), 1);
});

test('importing twice repeats no message and keeps newer play counts', () => {
  writeFileSync(join(dir, 'data/database.json'), JSON.stringify({
    users: { Ann: { permissions: '', password: 'x', save: {}, sessionID: '' } },
    messages: { 1: { id: 1, content: 'hi', user: 'Ann', timestamp: 'now', edited: false } },
    gamePopularity: { updated: { month: '', week: '' }, Slope: { allTime: 10, monthly: 1, weekly: 1, url: '/games/slope/' } },
  }));
  const first = migrate('import.db');
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(names('import.db'), ['Ann']);
  read('import.db', db => db.exec("UPDATE game_popularity SET all_time = 60"));
  assert.equal(migrate('import.db').status, 1);
  assert.deepEqual(read('import.db', db => [db.prepare('SELECT count(*) FROM messages').pluck().get(),
    db.prepare("SELECT all_time FROM game_popularity WHERE game_name = 'Slope'").pluck().get()]), [1, 60]);
  // With a JSON file to import, plays alone are enough to refuse.
  read('import.db', db => db.exec('DELETE FROM users; DELETE FROM messages'));
  assert.equal(migrate('import.db').status, 1);
  assert.deepEqual(names('import.db'), []);
});
