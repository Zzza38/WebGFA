import { CHAT } from '@/domain/chat';
import { pruneChat } from './chat';
import { leaveGroup, pruneGroupChat } from './group-chat';
import { getDb, type Db } from './db';
import { NotificationService } from './notifications';
import { pushSignedIn } from './webgfa-push-sessions';

const day = 86_400_000;

function pruneRooms(db: Db, now: Date) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='webgfa_imports'").get()) return;
  const archiveEnd = db.prepare("SELECT last_seq FROM webgfa_imports WHERE name='legacy-messages'").pluck().get();
  if (typeof archiveEnd !== 'number') return;
  const before = (days: number) => new Date(now.getTime() - day * days).toISOString();
  db.transaction(() => {
    // The old WebGFA global archive had no age limit. New room messages follow Quasar's retention.
    db.prepare('DELETE FROM global_messages WHERE created_at < ? AND seq > ?').run(before(CHAT.retentionDays), archiveEnd);
    db.prepare('DELETE FROM school_messages WHERE created_at < ?').run(before(CHAT.retentionDays));
    for (const table of ['global_messages', 'school_messages']) {
      db.prepare(`UPDATE ${table} SET body='', image=NULL, original=NULL, edited_from=NULL WHERE deleted_at < ?
        AND (body <> '' OR image IS NOT NULL OR original IS NOT NULL OR edited_from IS NOT NULL)`).run(before(CHAT.deletedTextDays));
    }
  }).immediate();
}

let removed = new Set<string>();
/**
 * Takes people whose account is gone out of their groups, which hands the admin role to the longest-standing member.
 * An account being renamed can look deleted for a moment (src/account-rename.ts), so someone must still be missing on
 * the next run. A group with nobody else left stays as it is, because leaving would delete it.
 */
export function leaveGroupsOfRemoved(db: Db, now: Date) {
  const find = db.prepare(`SELECT m.group_id, m.user_id FROM chat_group_members m JOIN users u ON u.id=m.user_id
    WHERE m.left_at IS NULL AND u.school_id IS NULL AND u.google_sub LIKE 'webgfa:%'
    AND EXISTS (SELECT 1 FROM chat_group_members o JOIN users p ON p.id=o.user_id
      WHERE o.group_id=m.group_id AND o.left_at IS NULL AND p.school_id IS NOT NULL)`);
  const members = () => find.all() as { group_id: string; user_id: string }[];
  const missing = members();
  if (missing.some(row => removed.has(row.user_id))) {
    db.transaction(() => {
      for (const row of members()) if (removed.has(row.user_id)) leaveGroup(db, row.group_id, row.user_id, now.toISOString());
    }).immediate();
  }
  removed = new Set(missing.map(row => row.user_id));
}

export function startChatJobs() {
  const runtime = globalThis as typeof globalThis & { webgfaChatJobsStarted?: boolean };
  if (runtime.webgfaChatJobsStarted) return;
  runtime.webgfaChatJobsStarted = true;
  let nextPrune = 0;
  async function tick() {
    try {
      const db = getDb();
      const now = new Date();
      if (nextPrune <= now.getTime()) {
        pruneChat(db, now);
        pruneGroupChat(db, now);
        pruneRooms(db, now);
        nextPrune = now.getTime() + day;
      }
      leaveGroupsOfRemoved(db, now);
      const { failed } = await new NotificationService(db).deliverChat(now, pushSignedIn(db));
      if (failed) console.warn('WebGFA chat push deliveries failed:', failed);
    } catch {
      console.warn('WebGFA chat background job could not run.');
    } finally {
      setTimeout(tick, 60_000).unref();
    }
  }
  void tick();
}
