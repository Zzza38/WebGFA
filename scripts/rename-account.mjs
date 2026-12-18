#!/usr/bin/env node
// Renames an account from the command line, the same way the admin panel does (src/account-rename.ts).
//   node --import tsx scripts/rename-account.mjs <old-name> <new-name> [--require-new-name] [--by <admin>]
//   node --import tsx scripts/rename-account.mjs --like <sql-like-pattern> --temporary [--require-new-name]
// --like picks the one account matching a LIKE pattern, so a name that shouldn't be typed out needn't be.
// --temporary picks an unused "Player" name with five digits. Restart the server afterwards so its caches
// (the request log lock, leaderboards) start from the new name.
import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { randomInt } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const flag = name => { const i = args.indexOf(name); return i === -1 ? undefined : args.splice(i, 2)[1]; };
const has = name => { const i = args.indexOf(name); if (i === -1) return false; args.splice(i, 1); return true; };
const like = flag('--like');
const by = flag('--by') ?? 'system';
const temporary = has('--temporary');
const requireNew = has('--require-new-name');

const { db } = await import('../src/database.ts');
const rename = await import('../src/account-rename.ts');

let oldName = like ? undefined : args.shift();
if (like) {
  const rows = db.prepare('SELECT username FROM users WHERE username LIKE ?').all(like);
  if (rows.length !== 1) { console.error(`--like matched ${rows.length} accounts, need exactly 1.`); process.exit(1); }
  oldName = rows[0].username;
}
let newName = temporary ? undefined : args.shift();
if (temporary) {
  for (let i = 0; i < 50 && !newName; i++) {
    const candidate = 'Player' + randomInt(10000, 100000);
    if (rename.checkNewUsername(candidate).ok) newName = candidate;
  }
}
if (!oldName || !newName) { console.error('Usage: see the top of this file.'); process.exit(1); }

const result = rename.renameAccount(oldName, newName, { by, keepOldLogin: requireNew });
if (!result.ok) { console.error('Refused:', result.error); process.exit(1); }
if (requireNew) rename.setRenameRequired(newName, true, by);

// The request log. A running server appends by path, so the rewrite lands as a whole new file.
const log = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../logs/webgfa.csv');
try {
  const before = statSync(log).size;
  const { text, changed } = rename.renameInRequestLog(readFileSync(log, 'utf8'), oldName, newName);
  if (changed) {
    writeFileSync(log + '.renaming', text, { mode: 0o600 });
    renameSync(log + '.renaming', log);
  }
  console.log(`Request log: ${changed} rows (${before} -> ${statSync(log).size} bytes).`);
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
console.log(`Renamed${like ? ' the matching account' : ` ${oldName}`} to ${newName}${requireNew ? ', which must choose a new name' : ''}.`);
