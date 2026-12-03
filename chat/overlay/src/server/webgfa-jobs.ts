import { CHAT } from '@/domain/chat';
import { pruneChat } from './chat';
import { pruneGroupChat } from './group-chat';
import { getDb, type Db } from './db';
import { NotificationService } from './notifications';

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
      const { failed } = await new NotificationService(db).deliverChat(now);
      if (failed) console.warn('WebGFA chat push deliveries failed:', failed);
    } catch {
      console.warn('WebGFA chat background job could not run.');
    } finally {
      setTimeout(tick, 60_000).unref();
    }
  }
  void tick();
}
