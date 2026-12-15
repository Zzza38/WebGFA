import { getUserId } from './auth';
import { getDb } from './db';
import { Service } from './service';
import { ChatService } from './chat';
import type { ChatContext } from '@/components/webgfa-chat-state';

export async function chatContext(): Promise<ChatContext | null> {
  const userId = await getUserId();
  if (!userId) return null;
  const service = new Service(getDb());
  const { id, displayName, schoolId } = service.user(userId);
  if (!schoolId) throw new Error('WebGFA chat community is missing.');
  const { name } = service.school(schoolId);
  const { unreadChats, unreadAt } = new ChatService(service).unreadChats(id);
  const settings = service.db.prepare('SELECT chat_push FROM users WHERE id=?').get(id) as { chat_push: number };
  return {
    user: { id, displayName },
    school: { id: schoolId, name },
    community: { chatPush: settings.chat_push !== 0, unreadChats, unreadAt },
    staff: service.staffAccess(id),
  };
}
