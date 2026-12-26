import { createHash } from 'node:crypto';
import type { Db } from './db';
import { sessionsOf } from './webgfa-identity';

const hash = (session: string) => createHash('sha256').update(session).digest('hex');

function createTable(db: Db) {
  db.exec(`CREATE TABLE IF NOT EXISTS webgfa_push_sessions(subscription_id TEXT PRIMARY KEY
    REFERENCES push_subscriptions(id) ON DELETE CASCADE, session_hash TEXT NOT NULL)`);
}

/** Remembers which WebGFA session a browser with notifications belongs to. Messages calls this on every visit. */
export function recordPushSession(db: Db, ownerId: string, endpoint: string, session: string | null | undefined) {
  if (!session) return;
  createTable(db);
  db.prepare(`INSERT INTO webgfa_push_sessions(subscription_id, session_hash)
    SELECT id, ? FROM push_subscriptions WHERE owner_id=? AND endpoint=?
    ON CONFLICT(subscription_id) DO UPDATE SET session_hash=excluded.session_hash WHERE session_hash<>excluded.session_hash`)
    .run(hash(session), ownerId, endpoint);
}

/**
 * Whether a browser's session is still signed in. A signed-out browser keeps its subscription, so notifications
 * resume when the same person signs in and opens Messages. One saved before sessions were recorded counts as signed in
 * while the account is signed in anywhere.
 */
export function pushSignedIn(db: Db): (subscriptionId: string) => boolean {
  createTable(db);
  const find = db.prepare(`SELECT s.session_hash, u.google_sub FROM push_subscriptions p JOIN users u ON u.id=p.owner_id
    LEFT JOIN webgfa_push_sessions s ON s.subscription_id=p.id WHERE p.id=?`);
  return subscriptionId => {
    const row = find.get(subscriptionId) as { session_hash: string | null; google_sub: string } | undefined;
    return !row || sessionsOf(row.google_sub).some(session => !row.session_hash || hash(session) === row.session_hash);
  };
}
