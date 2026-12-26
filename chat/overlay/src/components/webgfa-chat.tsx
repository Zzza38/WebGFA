'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MessagesView } from './views/messages';
import { PeopleView } from './views/webgfa-people';
import { MessageToasts } from './webgfa-message-toasts';
import { CHAT_ACTIVITY_EVENT, clearChatMemory, resumeChatSends, useChatInbox } from './use-chat';
import { Icon } from './icon';
import { instantParts } from '@/lib/format';
import { cn } from '@/lib/utils';
import type { ChatContext, ChatState } from './webgfa-chat-state';

const path = '/tools/messages/';
// Quasar's own top-bar buttons: a muted hover and its focus ring.
const navTab = 'inline-flex min-h-10 items-center gap-2 rounded-lg px-3 text-sm font-semibold outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background';
// The same count pill as the unread badges in the chat list.
const countPill = 'grid h-5 min-w-5 place-items-center rounded-full bg-primary px-1.5 text-[11px] font-bold leading-none tabular-nums text-primary-foreground';

export function WebGfaChat({ initial, initialQuery, renderedAt }: {
  initial: ChatContext;
  initialQuery: string;
  renderedAt: number;
}) {
  const [context, setContext] = useState(initial);
  const [query, setQuery] = useState(initialQuery);
  const [online, setOnline] = useState(true);
  const [now, setNow] = useState(() => new Date(renderedAt));
  const [timeZone, setTimeZone] = useState('UTC');
  const [unread, setUnread] = useState(initial.community.unreadChats);
  const unreadAt = useRef(initial.community.unreadAt);
  const latestRequest = useRef(0);
  const params = useMemo(() => new URLSearchParams(query), [query]);
  const viewingPeople = params.get('view') === 'people';
  const threadOpen = !viewingPeople && ['room', 'group', 'with'].some(key => params.has(key));

  const setChatUnread = useCallback((count: number, at: string) => {
    if (at < unreadAt.current) return;
    unreadAt.current = at;
    setUnread(count);
    if (parent !== window) {
      try {
        parent.dispatchEvent(new CustomEvent('webgfa:chat-unread', { detail: { id: initial.user.id, count, at } }));
      } catch { /* A cross-origin embed cannot update the toolbar directly. */ }
    }
  }, [initial.user.id]);

  const refresh = useCallback(async () => {
    const request = ++latestRequest.current;
    try {
      const response = await fetch(path + 'context', { cache: 'no-store' });
      // Only the rename screen takes this address elsewhere (src/account-rename.ts). A reload leads there.
      if (response.redirected) {
        location.reload();
        return false;
      }
      if (!response.ok && response.status !== 401) return false;
      const next: ChatContext | null = await response.json();
      if (request !== latestRequest.current) return false;
      if (!next || next.user.id !== initial.user.id) {
        clearChatMemory();
        location.reload();
        return false;
      }
      setContext(next);
      setChatUnread(next.community.unreadChats, next.community.unreadAt);
      return true;
    } catch { return false; }
  }, [initial.user.id, setChatUnread]);

  useEffect(() => {
    const connection = () => setOnline(navigator.onLine);
    const pop = () => setQuery(location.search.slice(1));
    const visibility = () => { if (!document.hidden) void refresh(); };
    const restored = (event: PageTransitionEvent) => { if (event.persisted) void refresh(); };
    const activity = (event: MessageEvent) => {
      if (event.data?.type === 'CHAT_ACTIVITY') window.dispatchEvent(new Event(CHAT_ACTIVITY_EVENT));
    };
    connection();
    setTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
    const timer = window.setInterval(() => setNow(new Date()), 30_000);
    window.addEventListener('online', connection);
    window.addEventListener('offline', connection);
    window.addEventListener('popstate', pop);
    window.addEventListener('pageshow', restored);
    document.addEventListener('visibilitychange', visibility);
    navigator.serviceWorker?.addEventListener('message', activity);
    return () => {
      ++latestRequest.current;
      window.clearInterval(timer);
      window.removeEventListener('online', connection);
      window.removeEventListener('offline', connection);
      window.removeEventListener('popstate', pop);
      window.removeEventListener('pageshow', restored);
      document.removeEventListener('visibilitychange', visibility);
      navigator.serviceWorker?.removeEventListener('message', activity);
    };
  }, [refresh]);

  // Messages that failed while the connection was down go out when it comes back.
  const wasOnline = useRef(online);
  useEffect(() => {
    if (online && !wasOnline.current) resumeChatSends(initial.user.id);
    wasOnline.current = online;
  }, [online, initial.user.id]);

  const navigate: ChatState['navigate'] = useCallback((view, values, options) => {
    const next = new URLSearchParams(values);
    if (view === 'people') next.set('view', 'people');
    const search = next.toString();
    if (search === location.search.slice(1)) return;
    const target = path + (search ? '?' + search : '');
    if (options?.replace) history.replaceState(null, '', target);
    else history.pushState(null, '', target);
    setQuery(search);
    window.scrollTo(0, 0);
  }, []);

  const state: ChatState = {
    context, now, timeZone, today: instantParts(now.toISOString(), timeZone).date,
    online, params, navigate, refresh, setChatUnread,
  };
  // One chat list for the view and the toasts. It stays active, because a phone with a chat open still toasts.
  const inbox = useChatInbox(state);
  return <>
    <header className="app-topbar sticky top-0 z-30 border-b bg-background pt-[env(safe-area-inset-top)]">
      <nav aria-label="WеbGFА chat" className="mx-auto flex h-14 max-w-[1440px] items-center gap-2 px-4 sm:px-6">
        <a href="/" aria-label="WеbGFА home" className="mr-auto inline-flex min-h-10 items-center rounded-lg font-bold tracking-tight outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background">WеbGFА</a>
        <button type="button" aria-current={!viewingPeople ? 'page' : undefined} onClick={() => navigate('messages')}
          className={cn(navTab, !viewingPeople && 'bg-primary-soft text-primary-soft-foreground hover:bg-primary-soft')}>
          <Icon name="message" size={16} />Messages{unread > 0 && <span className={countPill} aria-label={unread + ' unread chats'}>{unread > 99 ? '99+' : unread}</span>}
        </button>
        <button type="button" aria-current={viewingPeople ? 'page' : undefined} onClick={() => navigate('people')}
          className={cn(navTab, viewingPeople && 'bg-primary-soft text-primary-soft-foreground hover:bg-primary-soft')}>
          <Icon name="users" size={16} />People
        </button>
      </nav>
    </header>
    <main id="main" tabIndex={-1} className={cn('mx-auto w-full max-w-[1440px] px-4 py-5 sm:px-6 lg:p-8',
      !viewingPeople && 'lg:flex lg:h-[calc(100dvh-3.5rem)] lg:flex-col',
      threadOpen && 'max-lg:flex max-lg:h-[var(--chat-h,calc(100dvh-3.5rem))] max-lg:flex-col max-lg:pb-0')}>
      {viewingPeople ? <PeopleView state={state} /> : <MessagesView state={state} inbox={inbox} />}
    </main>
    <MessageToasts state={state} inbox={inbox.inbox} />
  </>;
}

