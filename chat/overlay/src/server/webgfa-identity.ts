import Database from 'better-sqlite3';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { CHAT, messageText } from '@/domain/chat';
import { getDb, type Db } from './db';
import type { Auth } from './auth';

const communityId = 'a29e2b07-5049-4d91-8d35-3229c6ba50a1';
const signedOut: Auth = { userId: null, authAt: null };
type Member = { username: string; creation_date: string | null; permissions: string | null };
type LegacyMessage = { id: number; username: string; content: string; timestamp: string; edited: number };
const memberColumns = 'username, creation_date, permissions';
const active = "username <> 'guest' AND coalesce(creation_id,'') = ''";
let sourceDb: Db | undefined;
let nextDirectoryCheck = 0;
let lastVersion: unknown;
let lastMembers = '';

export function bridgeAuthorized(headers: Pick<Headers, 'get'>): boolean {
  const supplied = Buffer.from(headers.get('x-webgfa-bridge') ?? '');
  const expected = Buffer.from(process.env.WEBGFA_CHAT_SECRET ?? '');
  return expected.length > 0 && expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

function source(): Db {
  if (!sourceDb) {
    if (!process.env.WEBGFA_DB_PATH) throw new Error('WebGFA database path is missing.');
    sourceDb = new Database(process.env.WEBGFA_DB_PATH, { readonly: true, fileMustExist: true });
  }
  return sourceDb;
}

// The creation date distinguishes a deleted account from someone who later registers its name.
function subject(member: Member): string {
  return 'webgfa:' + JSON.stringify([member.username, member.creation_date]);
}

/** The sessions of a person in Messages, by their google_sub. */
export function sessionsOf(key: string): string[] {
  if (!key.startsWith('webgfa:')) return [];
  const [username] = JSON.parse(key.slice('webgfa:'.length)) as [string, string | null];
  return source().prepare('SELECT session_id FROM user_sessions WHERE username=?').pluck().all(username) as string[];
}

function provision(chat: Db, key: string, name: string, created: string | null, member: boolean): string {
  const old = chat.prepare('SELECT id,school_id FROM users WHERE google_sub=?').get(key) as
    { id: string; school_id: string | null } | undefined;
  if (old) {
    if (member && !old.school_id) chat.prepare('UPDATE users SET school_id=? WHERE id=?').run(communityId, old.id);
    return old.id;
  }
  const id = randomUUID();
  chat.prepare(`INSERT INTO users(id,google_sub,email,display_name,full_name,school_id,created_at)
    VALUES(?,?,?,?,?,?,?)`).run(id, key, id + '@webgfa.invalid', name, name, member ? communityId : null,
    iso(created) ?? new Date().toISOString());
  return id;
}

function iso(value: string | null): string | null {
  const time = value ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function setRole(chat: Db, id: string, permissions: string | null) {
  if (permissions?.split(',').some(role => role.trim() === 'admin')) {
    chat.prepare("INSERT INTO staff_roles(user_id,role,granted_at) VALUES(?,'administrator',?) ON CONFLICT(user_id) DO NOTHING")
      .run(id, new Date().toISOString());
  } else {
    chat.prepare('DELETE FROM staff_roles WHERE user_id=?').run(id);
  }
}

function importHistory(chat: Db, db: Db, members: Map<string, Member>) {
  chat.exec('CREATE TABLE IF NOT EXISTS webgfa_imports(name TEXT PRIMARY KEY, last_seq INTEGER NOT NULL)');
  if (chat.prepare("SELECT 1 FROM webgfa_imports WHERE name='legacy-messages'").get()) return;
  const insert = chat.prepare(`INSERT INTO global_messages(id,sender_id,body,original,created_at,edited_at,edited_rank,revision)
    VALUES(?,?,?,?,?,?,?,?)`);
  const bump = chat.prepare('UPDATE global_chat SET revision=revision+1, last_message_at=? WHERE id=1 RETURNING revision');
  for (const row of db.prepare('SELECT id,username,content,timestamp,edited FROM messages ORDER BY id').iterate() as Iterable<LegacyMessage>) {
    const member = members.get(row.username);
    const created = iso(row.timestamp) ?? '1970-01-01T00:00:00.000Z';
    const joined = iso(member?.creation_date ?? null);
    const current = member && (!joined || joined <= created);
    const sender = current ? provision(chat, subject(member), row.username, member.creation_date, true)
      : provision(chat, 'archive:' + row.username, row.username, created, false);
    const { body, original } = messageText(row.content);
    const revision = bump.get(created) as { revision: number };
    insert.run(randomUUID(), sender, body, original, created, row.edited ? created : null, row.edited ? 'member' : null, revision.revision);
  }
  chat.prepare("INSERT INTO webgfa_imports SELECT 'legacy-messages', coalesce(max(seq),0) FROM global_messages").run();
}

function syncDirectory(chat: Db, db: Db) {
  const now = Date.now();
  if (now < nextDirectoryCheck) return;
  const version = db.pragma('data_version', { simple: true });
  if (version !== lastVersion) {
    const members = db.prepare(`SELECT ${memberColumns} FROM users WHERE ${active}`).all() as Member[];
    // Saves, logins and play counts change the version too. Without a new, removed, renamed or promoted
    // account there is nothing to sync. The first check after a start always runs.
    const list = JSON.stringify(members);
    if (list !== lastMembers) chat.transaction(() => {
      const schedule = { version: 1, timeZone: CHAT.fallbackTimeZone, periods: [{ id: 'community', label: 'WebGFA', kind: 'other' }],
        cycleDays: [{ id: 'day', label: 'Day', slots: [] }], anchorDate: '2020-01-06',
        anchorCycleDayId: 'day', schoolWeekdays: [1, 2, 3, 4, 5, 6, 7], advanceWeekdays: [], exceptions: [] };
      chat.prepare('INSERT OR IGNORE INTO schools(id,name,location,schedule,approved,created_at) VALUES(?,?,?,?,1,?)')
        .run(communityId, 'WebGFA', '', JSON.stringify(schedule), new Date(now).toISOString());
      // Quiet hours follow this zone. Older databases were made with UTC, which is evening in the US.
      chat.prepare(`UPDATE schools SET schedule=json_set(schedule,'$.timeZone',?)
        WHERE id=? AND json_extract(schedule,'$.timeZone')='UTC'`).run(CHAT.fallbackTimeZone, communityId);
      const subjects = new Set(members.map(subject));
      for (const member of members) {
        const id = provision(chat, subject(member), member.username, member.creation_date, true);
        setRole(chat, id, member.permissions);
      }
      for (const row of chat.prepare('SELECT id, google_sub FROM users WHERE school_id=?').all(communityId) as { id: string; google_sub: string }[]) {
        if (subjects.has(row.google_sub)) continue;
        chat.prepare('UPDATE users SET school_id=NULL WHERE id=?').run(row.id);
        setRole(chat, row.id, null);
      }
      importHistory(chat, db, new Map(members.map(member => [member.username, member])));
    }).immediate();
    lastMembers = list;
    lastVersion = version;
  }
  nextDirectoryCheck = now + 15_000;
}

export function validateWebgfaSession(token: string | null): Auth {
  if (!token || token.startsWith('GUEST-ACCOUNT-')) return signedOut;
  const db = source();
  // Same check as WebGFA's users.getBySessionId: one user_sessions row per signed-in device. The old
  // users.session_id column only holds the latest login. Checking it would sign people out of
  // Messages on every other device.
  const member = db.prepare(`SELECT ${memberColumns} FROM users
    WHERE username = (SELECT username FROM user_sessions WHERE session_id=?) AND ${active}`).get(token) as Member | undefined;
  if (!member) return signedOut;
  const chat = getDb();
  syncDirectory(chat, db);
  const key = subject(member);
  const isAdmin = !!member.permissions?.split(',').some(role => role.trim() === 'admin');
  const current = chat.prepare(`SELECT u.id, u.suspended_at, r.role FROM users u LEFT JOIN staff_roles r ON r.user_id=u.id
    WHERE u.google_sub=? AND u.school_id=?`).get(key, communityId) as
    { id: string; suspended_at: string | null; role: string | null } | undefined;
  if (current?.suspended_at) return signedOut;
  if (current && isAdmin === (current.role === 'administrator')) return { userId: current.id, authAt: null };
  return chat.transaction(() => {
    const id = provision(chat, key, member.username, member.creation_date, true);
    setRole(chat, id, member.permissions);
    return { userId: id, authAt: null };
  }).immediate();
}
