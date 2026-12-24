// Run with node scripts/backup-db.mjs. The timer keeps one verified snapshot per UTC day of the
// WebGFA database and of the Messages database next to it, for the last 14 successful days each.
// SQLite's online backup includes committed WAL changes.
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import Database from 'better-sqlite3';

process.umask(0o077);
const source = resolve(process.env.WEBGFA_DB || join(import.meta.dirname, '../data/webgfa.db'));
const messages = resolve(process.env.WEBGFA_CHAT_DB || join(dirname(source), 'chat/messages.sqlite'));
const directory = resolve(process.env.WEBGFA_BACKUP_DIR || join(homedir(), '.local/share/webgfa/backups'));
const today = new Date().toISOString().slice(0, 10);

mkdirSync(directory, { recursive: true, mode: 0o700 });
const info = lstatSync(directory);
if (!info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid()) {
  throw new Error('Use a private backup directory owned by the service user (mode 0700).');
}

// A run that was stopped, such as at the timer's 30 minute limit, leaves its partial copy behind.
for (const entry of readdirSync(directory, { withFileTypes: true })) {
  const leftover = join(directory, entry.name);
  if (entry.isDirectory() && entry.name.startsWith('.snapshot-') && lstatSync(leftover).mtimeMs < Date.now() - 3 * 60 * 60_000) {
    rmSync(leftover, { recursive: true, force: true });
  }
}

// Never rotate good backups on a healthy but empty or unrelated SQLite file, so the checks name what must be there.
async function snapshot(name, source, checks) {
  if (dirname(realpathSync(source)) === realpathSync(directory)) throw new Error('Keep backups separate from the source database.');
  const filename = name + '-' + today + '.sqlite';
  const stage = mkdtempSync(join(directory, '.snapshot-'));
  const temporary = join(stage, filename);
  try {
    const live = new Database(source, { readonly: true, fileMustExist: true });
    try {
      // Hold one snapshot for the whole copy. Without it SQLite starts over whenever the running server commits.
      // BEGIN alone takes no snapshot; the first read does.
      live.exec('BEGIN');
      live.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
      await live.backup(temporary);
    } finally {
      live.close();
    }
    chmodSync(temporary, 0o600);
    const copy = new Database(temporary, { readonly: true, fileMustExist: true });
    try {
      if (copy.pragma('quick_check', { simple: true }) !== 'ok') throw new Error('SQLite quick_check failed');
      for (const check of checks) copy.prepare(check).get();
    } finally {
      copy.close();
    }
    renameSync(temporary, join(directory, filename));
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }

  const daily = /^-\d{4}-\d{2}-\d{2}\.sqlite$/;
  const backups = readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.startsWith(name) && daily.test(entry.name.slice(name.length)))
    .map(entry => entry.name).sort().reverse();
  for (const old of backups.slice(14)) unlinkSync(join(directory, old));
  console.log('Verified WebGFA snapshot', filename);
}

// The main database comes first, and trouble with either one never costs the other its backup.
const databases = [['webgfa', source, ['SELECT username FROM users LIMIT 0', 'SELECT session_id FROM user_sessions LIMIT 0']]];
// There is no Messages database until someone opens Messages.
if (existsSync(messages)) databases.push(['messages', messages, ['SELECT id FROM chat_messages LIMIT 0']]);
for (const [name, file, checks] of databases) {
  try {
    await snapshot(name, file, checks);
  } catch (error) {
    console.error(`Could not back up the ${name} database.`, error);
    process.exitCode = 1;
  }
}
