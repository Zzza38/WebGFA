import { CHAT } from '@/domain/chat';
import type { Db } from './db';

// Both identities must still belong to the WebGFA directory. Archived messages
// and deleted accounts keep their user rows, but lose their school membership.
export function canMessageSql(left: string, right: string): string {
  const active = (alias: string) => `${alias}.suspended_at IS NULL AND ${alias}.display_name<>'' AND ${alias}.full_name<>''
    ${CHAT.requiresVerification ? `AND EXISTS (SELECT 1 FROM school_verifications v WHERE v.user_id=${alias}.id AND v.school_id=${alias}.school_id)` : ''}`;
  return `EXISTS (SELECT 1 FROM users a JOIN users b ON b.school_id=a.school_id
    WHERE a.id=${left} AND b.id=${right} AND a.id<>b.id AND ${active('a')} AND ${active('b')}
    AND NOT EXISTS (SELECT 1 FROM blocks bl WHERE (bl.blocker_id=a.id AND bl.blocked_id=b.id)
      OR (bl.blocker_id=b.id AND bl.blocked_id=a.id)))`;
}

export function canMessage(db: Db, viewerId: string, otherId: string): boolean {
  return !!db.prepare(`SELECT 1 WHERE ${canMessageSql('@viewerId', '@otherId')}`).get({ viewerId, otherId });
}
