import { getUserId } from './auth';
import { getDb } from './db';
import { Service } from './service';
import { CommunityService } from './community';
import type { ChatContext } from '@/components/webgfa-chat-state';

export async function chatContext(): Promise<ChatContext | null> {
  const userId = await getUserId();
  if (!userId) return null;
  const service = new Service(getDb());
  const { id, displayName, schoolId } = service.user(userId);
  if (!schoolId) throw new Error('WebGFA chat community is missing.');
  const { name } = service.school(schoolId);
  const { chatPush, unreadChats, unreadAt, incomingRequests } = new CommunityService(service).summary(id);
  return {
    user: { id, displayName },
    school: { id: schoolId, name },
    community: { chatPush, unreadChats, unreadAt, incomingRequests },
    staff: service.staffAccess(id),
  };
}
