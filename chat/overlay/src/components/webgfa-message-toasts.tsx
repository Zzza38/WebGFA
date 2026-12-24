'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChatInbox } from './use-chat';
import type { ChatState } from './webgfa-chat-state';

/**
 * Toasts for new messages in chats other than the open one. They look like WebGFA's site-wide ones
 * (static/assets/js/message-toasts.js, styled by /assets/css/messages.css) and follow the same
 * rules: never your own messages or a muted chat, and Global chat only when someone mentions you.
 *
 * Whatever is already in the chat list when Messages opens is the starting point; only messages after that toast.
 */
type Chat = {
  key: string; at: string; title: string; sender: string | null; preview: string | null;
  avatar: string | null; params: Record<string, string>; wanted: boolean;
};
type Toast = { key: string; chat: Chat; count: number; id: number };

const MANY = 'many';
const MAX_TOASTS = 3;

function chatsIn(inbox: ChatInbox): Chat[] {
  const chats: Chat[] = [];
  for (const row of inbox.rows) {
    if (row.state !== 'open' || !row.lastMessage) continue;
    const last = row.lastMessage;
    chats.push({ key: 'peer:' + row.peer.id, at: last.createdAt, title: row.peer.displayName, sender: null, preview: last.preview,
      avatar: row.peer.avatar, params: { with: row.peer.id }, wanted: !last.fromMe && !row.muted && row.unread > 0 && !last.deletedBy });
  }
  for (const group of inbox.groups) {
    const last = group.lastMessage;
    if (!last) continue;
    chats.push({ key: 'group:' + group.id, at: last.createdAt, title: group.name, sender: last.senderName, preview: last.preview,
      avatar: null, params: { group: group.id }, wanted: !last.fromMe && !group.muted && group.unread > 0 && !last.deletedBy });
  }
  const room = inbox.global;
  if (room.mention) {
    // The message that mentions you, which may not be the newest one.
    const { createdAt, senderName, preview } = room.mention;
    chats.push({ key: 'global', at: createdAt, title: 'Global chat', sender: senderName, preview,
      avatar: null, params: { room: 'global' }, wanted: !room.muted });
  }
  // The newest message is where Global chat has been seen up to, so an older mention that turns up later (its sender was
  // unblocked) isn't new. It comes after the mention, which it is never older than.
  if (room.lastMessage) chats.push({ key: 'global', at: room.lastMessage.createdAt, title: 'Global chat', sender: null, preview: null,
    avatar: null, params: { room: 'global' }, wanted: false });
  return chats;
}

function openKeyOf(params: URLSearchParams): string | null {
  if (params.get('view') === 'people') return null;
  const withId = params.get('with');
  if (withId) return 'peer:' + withId;
  const groupId = params.get('group');
  if (groupId) return 'group:' + groupId;
  return params.get('room') ? 'global' : null;
}

function line(toast: Toast): string {
  if (toast.key === MANY) return 'Open Messages to catch up.';
  const text = toast.chat.preview || 'Sent a photo';
  const words = toast.chat.sender ? `${toast.chat.sender}: ${text}` : text;
  const clipped = words.length > 90 ? words.slice(0, 89).trimEnd() + '…' : words;
  return toast.count > 1 ? `${toast.count} new messages · ${clipped}` : clipped;
}

export function MessageToasts({ state, inbox }: { state: ChatState; inbox: ChatInbox | null }) {
  const seen = useRef<Map<string, string> | null>(null);
  const openedAt = useRef('');
  const nextId = useRef(0);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const openKey = openKeyOf(state.params);
  const openKeyRef = useRef(openKey);
  useEffect(() => { openKeyRef.current = openKey; }, [openKey]);

  // Opening a chat clears its toast.
  useEffect(() => {
    if (openKey) setToasts((current) => current.filter((toast) => toast.key !== openKey));
  }, [openKey]);

  useEffect(() => {
    if (!inbox) return;
    const chats = chatsIn(inbox);
    const known = seen.current;
    if (!known) {
      seen.current = new Map(chats.map((chat) => [chat.key, chat.at]));
      openedAt.current = inbox.unreadAt;
      return;
    }
    // A chat that wasn't in the first list, such as one with someone just unblocked, starts from when that list was made.
    const isNew = (chat: Chat) => chat.at > (known.get(chat.key) ?? openedAt.current);
    const fresh = chats.filter((chat) => chat.wanted && isNew(chat) && chat.key !== openKeyRef.current);
    for (const chat of chats) if (isNew(chat)) known.set(chat.key, chat.at);
    if (!fresh.length) return;
    setToasts((current) => {
      // A burst across many chats becomes one toast; a burst in one chat updates that chat's toast.
      const incoming: Chat[] = fresh.length > MAX_TOASTS
        ? [{ key: MANY, at: fresh[0]!.at, title: `New messages in ${fresh.length} chats`, sender: null, preview: null, avatar: null, params: {}, wanted: true }]
        : fresh;
      let next = current;
      for (const chat of incoming) {
        const existing = next.find((toast) => toast.key === chat.key);
        const toast = { key: chat.key, chat, count: (existing?.count ?? 0) + 1, id: ++nextId.current };
        next = [...next.filter((item) => item.key !== chat.key), toast];
      }
      return next.slice(-MAX_TOASTS);
    });
  }, [inbox]);

  const dismiss = useCallback((key: string) => setToasts((current) => current.filter((toast) => toast.key !== key)), []);
  const navigate = state.navigate;
  const open = useCallback((toast: Toast) => {
    dismiss(toast.key);
    navigate('messages', toast.chat.params);
  }, [dismiss, navigate]);

  if (!toasts.length) return null;
  return <div className="wgf wgf-toasts wgf-toasts--chat" role="region" aria-label="New messages" aria-live="polite">
    {toasts.map((toast) => <ToastView key={toast.key + ':' + toast.id} toast={toast} onOpen={open} onDismiss={dismiss} />)}
  </div>;
}

function ToastView({ toast, onOpen, onDismiss }: { toast: Toast; onOpen: (toast: Toast) => void; onDismiss: (key: string) => void }) {
  const element = useRef<HTMLDivElement>(null);
  const [brokenImage, setBrokenImage] = useState(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const schedule = (ms: number) => {
      timer = setTimeout(() => {
        if (element.current?.matches(':hover, :focus-within')) schedule(4_000);
        else onDismiss(toast.key);
      }, ms);
    };
    schedule(10_000);
    return () => clearTimeout(timer);
  }, [toast.key, toast.id, onDismiss]);
  const { chat } = toast;
  return <div ref={element} className="wgf-toast wgf-toast--message" role="status" data-chat={toast.key}
    onClick={(event) => { if (!(event.target as Element).closest('button')) onOpen(toast); }}>
    <span className="wgf-avatar" aria-hidden="true">
      {toast.key === MANY ? '…' : chat.title.trim().charAt(0).toUpperCase() || '?'}
      {chat.avatar && !brokenImage && <img src={chat.avatar} alt="" loading="lazy" onError={() => setBrokenImage(true)} />}
    </span>
    <div className="wgf-toast__body">
      <div>
        <p className="wgf-toast__text">{chat.title}</p>
        <p className="wgf-toast__preview">{line(toast)}</p>
      </div>
      <div className="wgf-toast__actions">
        <button type="button" className="wgf-btn wgf-btn--primary" onClick={() => onOpen(toast)}>{toast.key === MANY ? 'Show chats' : 'Open chat'}</button>
      </div>
    </div>
    <button type="button" className="wgf-close wgf-close--small" aria-label="Dismiss" title="Dismiss" onClick={() => onDismiss(toast.key)}>
      <svg className="wgf-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>
    </button>
  </div>;
}
