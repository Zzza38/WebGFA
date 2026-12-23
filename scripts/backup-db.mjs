// Run with node scripts/backup-db.mjs. The timer keeps one verified snapshot per UTC day,
// for the last 14 successful days. SQLite's online backup includes committed WAL changes.
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import Database from 'better-sqlite3';

process.umask(0o077);
const source = resolve(process.env.WEBGFA_DB || join(import.meta.dirname, '../data/webgfa.db'));
const directory = resolve(process.env.WEBGFA_BACKUP_DIR || join(homedir(), '.local/share/webgfa/backups'));
const filename = 'webgfa-' + new Date().toISOString().slice(0, 10) + '.sqlite';
const daily = /^webgfa-\d{4}-\d{2}-\d{2}\.sqlite$/;

mkdirSync(directory, { recursive: true, mode: 0o700 });
const info = lstatSync(directory);
if (!info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid()) {
  throw new Error('Use a private backup directory owned by the service user (mode 0700).');
}
if (dirname(realpathSync(source)) === realpathSync(directory)) throw new Error('Keep backups separate from the source database.');

const stage = mkdtempSync(join(directory, '.snapshot-'));
const temporary = join(stage, filename);
try {
  const live = new Database(source, { readonly: true, fileMustExist: true });
  try {
    // Hold one snapshot for the whole copy. Without it SQLite starts over whenever the running server commits.
    // BEGIN alone takes no snapshot; the first read does.
    live.exec('BEGIN');
    live.prepare('SELECT 1 FROM users LIMIT 1').get();
    await live.backup(temporary);
  } finally {
    live.close();
  }
  chmodSync(temporary, 0o600);
  const copy = new Database(temporary, { readonly: true, fileMustExist: true });
  try {
    if (copy.pragma('quick_check', { simple: true }) !== 'ok') throw new Error('SQLite quick_check failed');
    // Never rotate good backups on a healthy but empty or unrelated SQLite file.
    copy.prepare('SELECT username FROM users LIMIT 0').get();
    copy.prepare('SELECT session_id FROM user_sessions LIMIT 0').get();
  } finally {
    copy.close();
  }
  renameSync(temporary, join(directory, filename));
} finally {
  rmSync(stage, { recursive: true, force: true });
}

const backups = readdirSync(directory, { withFileTypes: true })
  .filter(entry => entry.isFile() && daily.test(entry.name))
  .map(entry => entry.name).sort().reverse();
for (const name of backups.slice(14)) unlinkSync(join(directory, name));
console.log('Verified WebGFA snapshot', filename);
