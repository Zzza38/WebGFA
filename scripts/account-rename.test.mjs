// Run with node --import tsx --test scripts/account-rename.test.mjs.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';

const dir = mkdtempSync(join(tmpdir(), 'account-rename-'));
process.env.WEBGFA_DB = join(dir, 'test.db');
process.env.WEBGFA_CHAT_DB = join(dir, 'chat.db');
const chat = new Database(process.env.WEBGFA_CHAT_DB);
chat.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, google_sub TEXT UNIQUE, email TEXT, display_name TEXT, full_name TEXT, school_id TEXT)`);

// Every module that makes tables, so the rename meets the real schema.
const { db, users } = await import('../src/database.ts');
for (const module of ['announcements', 'message-board', 'app-logins', 'debug-reports', 'game-activity', 'game-reports', 'player-analytics', 'quasar',
  'recommendations', 'saves', 'selfplay-optout', 'selfplay-stats', 'taste-activity', 'load-failures', 'leaderboards/index']) {
  await import(`../src/${module}.ts`);
}
const rename = await import('../src/account-rename.ts');

test.after(() => {
  chat.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const tables = () => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map(row => row.name);
const columns = table => db.prepare(`PRAGMA table_info("${table}")`).all();

/** Adds a row with `value` in `column`, filling the other required columns with throwaway values. */
function plant(table, column, value) {
  const row = {};
  for (const info of columns(table)) {
    if (info.name === column) row[info.name] = value;
    else if (info.pk && /INT/i.test(info.type) && columns(table).filter(c => c.pk).length === 1) continue;
    else if (info.notnull || info.pk) row[info.name] = /INT|REAL/i.test(info.type) ? Math.floor(Math.random() * 1e9) : `x${Math.random()}`;
  }
  const names = Object.keys(row);
  db.prepare(`INSERT OR IGNORE INTO "${table}" (${names.map(n => `"${n}"`).join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(...names.map(n => row[n]));
}

function everywhere(text) {
  const hits = [];
  for (const table of tables()) {
    for (const info of columns(table)) {
      const count = db.prepare(`SELECT count(*) n FROM "${table}" WHERE CAST("${info.name}" AS TEXT) = ? OR CAST("${info.name}" AS TEXT) = ? OR CAST("${info.name}" AS TEXT) LIKE ?`)
        .get(text, 'account:' + text, '%:' + text).n;
      if (count) hits.push(`${table}.${info.name}`);
    }
  }
  return hits;
}

function makeAccount(name, extra = {}) {
  users.create({ username: name, password: 'synthetic', creation_date: '2026-01-02T03:04:05.000Z', session_id: `session-${name}`, ...extra });
}

test('every column that can hold an account name is known to the rename', () => {
  const dropped = rename.DROPPED_TABLES.map(table => [table, 'username']);
  const known = new Set([...rename.NAME_COLUMNS, ...rename.PLAYER_COLUMNS, ...dropped].map(([t, c]) => `${t}.${c}`));
  // Columns whose names say "person" but that hold something else.
  const notNames = new Set(['selfplay_batches.runner']);
  const suspicious = [];
  for (const table of tables()) {
    for (const { name } of columns(table)) {
      if (/^(user(name)?|player(_key)?|account|reporter|author|by|set_by|owner(_id)?|runner)$/i.test(name) &&
          !known.has(`${table}.${name}`) && !notNames.has(`${table}.${name}`)) suspicious.push(`${table}.${name}`);
    }
  }
  assert.deepEqual(suspicious, [], 'a new table stores account names: add it to NAME_COLUMNS or PLAYER_COLUMNS');
});

test('renaming moves every record and leaves nothing behind', async () => {
  makeAccount('OldName', { email: 'old@example.invalid' });
  db.prepare('INSERT INTO coin_history (username, timestamp, amount, reason, balance) VALUES (?, ?, 1, ?, 1)').run('OldName', 'now', 'test');
  db.prepare('INSERT INTO verified_emails (username, email) VALUES (?, ?)').run('OldName', 'old@example.invalid');
  for (const [table, column] of rename.NAME_COLUMNS) {
    if (table !== 'users' && table !== 'verified_emails' && table !== 'coin_history' && table !== 'user_sessions' && columns(table).length) plant(table, column, 'OldName');
  }
  for (const [table, column] of rename.PLAYER_COLUMNS) if (columns(table).length) plant(table, column, 'account:OldName');
  db.prepare("INSERT INTO metadata (key, value) VALUES ('cloak:OldName', '{}'), ('saves_migrated:OldName', '1'), ('app_owner:OldName', 'x')").run();
  db.prepare("INSERT INTO app_logins (username, app, blob, updated_at) VALUES ('OldName', 'tiktok', '{}', 1)").run();
  chat.prepare('INSERT INTO users VALUES (?, ?, ?, ?, ?, ?)').run('chat-1', 'webgfa:' + JSON.stringify(['OldName', '2026-01-02T03:04:05.000Z']), 'x@webgfa.invalid', 'OldName', 'OldName', 'school');
  // Someone else's rows stay where they are.
  makeAccount('Bystander');
  plant('game_saves', 'username', 'Bystander');
  plant('lb_current', 'player', 'account:Bystander');
  assert.ok(everywhere('OldName').length > 30);

  const result = rename.renameAccount('OldName', 'Player48213', { by: 'admin' });
  assert.deepEqual(result, { ok: true, username: 'Player48213' });
  assert.deepEqual(everywhere('OldName'), []);
  assert.equal(users.get('Player48213')?.email, 'old@example.invalid');
  assert.equal(users.getBySessionId('session-OldName')?.username, 'Player48213', 'still signed in');
  assert.equal(db.prepare('SELECT count(*) n FROM coin_history WHERE username = ?').get('Player48213').n, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM verified_emails WHERE username = ?').get('Player48213').n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM metadata WHERE key IN ('cloak:Player48213', 'saves_migrated:Player48213', 'app_owner:Player48213')").get().n, 3);
  assert.equal(db.prepare('SELECT count(*) n FROM app_logins WHERE username = ?').get('Player48213').n, 0, 'name-bound app sign-ins are dropped');
  assert.equal(db.prepare('SELECT count(*) n FROM game_saves WHERE username = ?').get('Bystander').n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM lb_current WHERE player = 'account:Bystander'").get().n, 1);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
  const person = chat.prepare('SELECT google_sub, display_name, full_name FROM users WHERE id = ?').get('chat-1');
  assert.deepEqual(person, { google_sub: 'webgfa:' + JSON.stringify(['Player48213', '2026-01-02T03:04:05.000Z']), display_name: 'Player48213', full_name: 'Player48213' });
});

test('renames refuse taken, invalid, blocked and haunted names', () => {
  makeAccount('Alpha');
  makeAccount('Beta');
  const refuse = (name, status) => {
    const result = rename.renameAccount('Alpha', name, { by: 'admin' });
    assert.equal(result.ok, false, name);
    assert.equal(result.status, status, name);
    return result.error;
  };
  refuse('Beta', 409);
  refuse('bEtA', 409);
  refuse('guest', 409);
  refuse('a', 400);
  refuse('has space', 400);
  refuse('x'.repeat(31), 400);
  assert.equal(refuse('fuuuck_this', 400), "That username isn't allowed. Pick another.");
  plant('lb_current', 'player', 'account:Ghost');
  refuse('Ghost', 409);
  assert.equal(rename.renameAccount('Nobody', 'Gamma', { by: 'admin' }).status, 404);
  assert.ok(users.get('Alpha'), 'nothing moved');
  // Changing only the capitals of your own name is fine.
  assert.equal(rename.renameAccount('Alpha', 'ALPHA', { by: 'admin' }).ok, true);
  assert.equal(rename.renameAccount('ALPHA', 'Alpha', { by: 'admin' }).ok, true, 'and back');
  // Unless a deleted account left data behind under that spelling.
  plant('lb_current', 'player', 'account:alpha');
  refuse('alpha', 409);
  assert.equal(db.prepare("SELECT count(*) n FROM lb_current WHERE player = 'account:alpha'").get().n, 1);
});

test('the request log follows the rename', () => {
  const log = 'Path,Username,UID,Date\n"/","Delta","GUEST-1","d"\n"/a,b","Deltas","u2","d"\n"/x","Delta","u3","d"\n';
  const { text, changed } = rename.renameInRequestLog(log, 'Delta', 'Echo');
  assert.equal(changed, 2);
  assert.equal(text, 'Path,Username,UID,Date\n"/","Echo","GUEST-1","d"\n"/a,b","Deltas","u2","d"\n"/x","Echo","u3","d"\n');
});

test('a required rename keeps the old name as a login until a new name is chosen', () => {
  makeAccount('Foxtrot');
  assert.equal(rename.renameAccount('Foxtrot', 'Player11111', { by: 'admin', keepOldLogin: true }).ok, true);
  assert.equal(rename.accountForOldName('foxtrot'), undefined, 'only while a new name is required');
  assert.ok(rename.setRenameRequired('Player11111', true, 'admin'));
  assert.equal(rename.accountForOldName('FOXTROT')?.username, 'Player11111');
  assert.equal(rename.checkNewUsername('Foxtrot').status, 409, 'the old name stays reserved');
  assert.equal(db.prepare('SELECT count(*) n FROM login_aliases WHERE alias_hash LIKE ?').get('%oxtrot%').n, 0, 'stored hashed');
  assert.equal(rename.chooseNewUsername('Player11111', 'Golf').ok, true);
  assert.equal(rename.renameRequired('Golf'), false);
  assert.equal(rename.accountForOldName('Foxtrot'), undefined);
  assert.equal(rename.chooseNewUsername('Golf', 'Hotel').status, 409, 'nothing to choose once done');
});

test('other capitals do not count as a new username', () => {
  makeAccount('Badname');
  rename.setRenameRequired('Badname', true, 'admin');
  for (const name of ['badname', 'BADNAME', 'Badname']) assert.equal(rename.chooseNewUsername('Badname', name).status, 409, name);
  assert.equal(rename.renameRequired('Badname'), true);
  assert.equal(rename.chooseNewUsername('Badname', 'Goodname').ok, true);
});
