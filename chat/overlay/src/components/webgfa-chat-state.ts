import type { AppState } from './app-state';

export type ChatContext = {
  user: Pick<AppState['context']['user'], 'id' | 'displayName'>;
  school: Pick<AppState['context']['school'], 'id' | 'name'>;
  community: Pick<AppState['context']['community'], 'chatPush' | 'unreadChats' | 'unreadAt' | 'incomingRequests'>;
  staff: AppState['context']['staff'];
};

export type ChatState = Pick<AppState, 'now' | 'timeZone' | 'today' | 'online' | 'params' | 'refresh' | 'setChatUnread'> & {
  context: ChatContext;
  navigate: (view: 'messages' | 'people', params?: Record<string, string>, options?: { replace?: boolean }) => void;
};
