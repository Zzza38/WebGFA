'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { api, errorMessage, type RouterOutput } from '@/client/api';
import { CHAT } from '@/domain/chat';
import { formatDate, instantParts, pluralize } from '@/lib/format';
import type { ChatState as AppState } from '@/components/webgfa-chat-state';
import { Icon } from '../icon';
import { StaffBadge } from '../staff-badge';
import { MemberAvatar } from '../member-avatar';
import { Button, Callout, Chip, Eyebrow, Field, Hint, Modal, Panel, Spacer, Textarea } from '../primitives';
import { Checkbox } from '../ui/checkbox';
import { Label } from '../ui/label';
import { Skeleton } from '../ui/skeleton';

export type Member = RouterOutput['community']['members']['members'][number];
type Friends = RouterOutput['community']['friends'];
type Profile = RouterOutput['community']['profile'];

export function MemberRow({ member, onOpen, children }: { member: Member; onOpen: (id: string) => void; children?: React.ReactNode }) {
  const detailId = useId();
  const detail = [member.fullName, member.friendState === 'friends' ? 'Friend' : member.friendState === 'requested' ? 'Request sent' : member.friendState === 'incoming' ? 'Wants to be friends' : null].filter(Boolean).join(' · ') || 'Member';
  // The short label keeps the button name stable; the details (verified, full name, grade, friend state) are its description.
  return <li className="flex items-center gap-3 rounded-2xl bg-muted/60 p-3 ring-1 ring-inset ring-foreground/[0.04]">
    <button type="button" className="flex min-w-0 flex-1 items-center gap-3 text-left" onClick={() => onOpen(member.id)} aria-label={`Open ${member.displayName}’s profile`} aria-describedby={member.staff ? `${detailId} ${detailId}-role` : detailId}>
      <MemberAvatar name={member.displayName} src={member.avatar} />
      <span className="grid min-w-0">
        <strong className="flex min-w-0 items-center gap-1.5 text-sm font-bold"><span className="truncate">{member.displayName}</span>{member.verified && <Icon name="checkCircle" size={14} className="shrink-0 text-success" />}{member.staff && <span id={`${detailId}-role`}><StaffBadge rank={member.staff} /></span>}</strong>
        <Hint className="truncate"><span id={detailId}>{member.verified && <span className="sr-only">Verified · </span>}{detail}</span></Hint>
      </span>
    </button>
    {children && <div className="flex shrink-0 items-center gap-1.5">{children}</div>}
  </li>;
}

/** Placeholder rows while a list loads. */
export function LoadingRows({ count = 2 }: { count?: number }) {
  return <div role="status" aria-label="Loading" className="grid gap-2">{Array.from({ length: count }, (_, index) => <Skeleton key={index} className="h-16 rounded-2xl" />)}</div>;
}

/**
 * The People page's data and actions: both lists, the search, the open profile and proof sheets, and the friendship
 * actions with their result messages. The People page (people-now.tsx) renders it.
 */
export function usePeople(state: AppState) {
  const { context, online } = state;
  const accountId = context.user.id;
  const [friends, setFriends] = useState<Friends | null>(null);
  const [members, setMembers] = useState<Member[] | null>(null);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState(false);
  const [profileId, setProfileId] = useState<string | null>(state.params.get('member'));
  // A link such as #people?member=<id> opens that profile, also when People is already on screen.
  useEffect(() => { const member = state.params.get('member'); if (member) setProfileId(member); }, [state.params]);
  const closeProfile = () => {
    setProfileId(null);
    if (state.params.has('member')) state.navigate('people', undefined, { replace: true });
  };

  // Each list's load error, kept apart so one list loading cannot hide the other's failure. A failed list
  // also stops showing placeholders. `error` holds action errors only.
  const [failed, setFailed] = useState({ friends: '', members: '' });
  const loadFriends = useCallback(async () => {
    try { setFriends(await api.community.friends.query()); setFailed(current => ({ ...current, friends: '' })); }
    catch (err) { setFailed(current => ({ ...current, friends: errorMessage(err) })); throw err; }
  }, []);
  // Each search takes a ticket; a response is dropped once a newer search has started or the text changed.
  const searchTicket = useRef(0);
  const loadMembers = useCallback(async (text: string) => {
    const ticket = ++searchTicket.current;
    try {
      const result = await api.community.members.query({ query: text.trim().slice(0, 80) });
      if (ticket === searchTicket.current) { setMembers(result.members); setFailed(current => ({ ...current, members: '' })); }
    } catch (err) {
      if (ticket !== searchTicket.current) return; // A newer search replaced this one.
      setFailed(current => ({ ...current, members: errorMessage(err) })); throw err;
    }
  }, []);
  const queryRef = useRef(query);
  useEffect(() => { queryRef.current = query; }, [query]);

  useEffect(() => {
    if (!online) return;
    loadFriends().catch(() => undefined); // Shown through `failed`.
  }, [online, loadFriends]);
  useEffect(() => {
    if (!online) return;
    const timer = setTimeout(() => { loadMembers(query).catch(() => undefined); }, query.trim() ? 250 : 0);
    return () => { clearTimeout(timer); searchTicket.current += 1; };
  }, [online, query, loadMembers]);

  /** Reloads both lists after an action changes a friendship. */
  const refresh = useCallback(async () => {
    if (!online) return;
    await Promise.allSettled([loadFriends(), loadMembers(queryRef.current)]); // Failures show through `failed`.
  }, [online, loadFriends, loadMembers]);
  const run = async (action: () => Promise<void>, done?: string) => {
    setPending(true); setError(''); setNotice('');
    let failure: unknown = null;
    try { await action(); } catch (err) { failure = err; }
    // Reload after a refusal too: some commit first (accepting a request from someone who has since changed schools
    // deletes it), so the lists and badges must drop what is gone.
    try { await refresh(); await state.refresh(); if (failure) setError(errorMessage(failure)); else if (done) setNotice(done); } catch (err) { setError(errorMessage(failure ?? err)); } finally { setPending(false); announceFriendsChanged(); }
  };
  // Friends and both request lists have their own sections, so Schoolmates lists only everyone else.
  const directory = (members ?? []).filter(member => member.friendState === 'none');
  const friendsLoading = online && friends === null && !failed.friends;
  const membersLoading = online && members === null && !failed.members;
  const actions = {
    accept: (member: Member) => run(() => api.community.respond.mutate({ accountId, userId: member.id, accept: true }).then(() => undefined), `You and ${member.displayName} are now friends.`),
    decline: (member: Member) => run(() => api.community.respond.mutate({ accountId, userId: member.id, accept: false }).then(() => undefined)),
    cancel: (member: Member) => run(() => api.community.remove.mutate({ accountId, userId: member.id }).then(() => undefined)),
    add: (member: Member) => run(() => api.community.request.mutate({ accountId, userId: member.id }).then(() => undefined), `Request sent to ${member.displayName}.`),
    unblock: (member: Member) => run(() => api.community.block.mutate({ accountId, userId: member.id, blocked: false }).then(() => undefined), `${member.displayName} is unblocked.`),
  };
  /** The profile and proof sheets, rendered once by whichever layout is on screen. */
  const sheets = <>
    {profileId && <ProfileSheet key={profileId} userId={profileId} state={state} onClose={closeProfile} onChanged={refresh} />}
  </>;
  return { friends, members, directory, query, setQuery, error, notice, failed, pending, friendsLoading, membersLoading, actions, openProfile: setProfileId, sheets, refresh };
}

/** The site-wide Friends drawer (/assets/js/friends.js) and this page refresh each other through this window event. */
export const FRIENDS_CHANGED_EVENT = 'webgfa:friends-changed';
function announceFriendsChanged() {
  window.dispatchEvent(new CustomEvent(FRIENDS_CHANGED_EVENT, { detail: { source: 'messages' } }));
}

function ProfileSheet({ userId, state, onClose, onChanged }: { userId: string; state: AppState; onClose: () => void; onChanged: () => Promise<void> }) {
  const accountId = state.context.user.id;
  const [profile, setProfile] = useState<Profile | null>(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [reason, setReason] = useState('');
  /** Attach the chat's last CHAT.evidence messages to the report (only offered when the two of you have chatted). */
  const [includeChat, setIncludeChat] = useState(true);
  const [notice, setNotice] = useState('');
  /** Where the last action's result shows: at the top, or next to the Manage buttons that started it. */
  const [resultAt, setResultAt] = useState<'top' | 'manage'>('top');
  /** The in-place confirmation for Block or Remove friend (docs/CHAT.md §Dialogs: no native confirm()). */
  const [confirming, setConfirming] = useState<'block' | 'remove' | null>(null);
  const load = useCallback(async () => { try { setProfile(await api.community.profile.query({ userId })); } catch (err) { setError(errorMessage(err)); } }, [userId]);
  useEffect(() => { void load(); }, [load]);
  const run = async (action: () => Promise<unknown>, done?: string, at: 'top' | 'manage' = 'top') => {
    setPending(true); setError(''); setNotice(''); setResultAt(at);
    let failure: unknown = null;
    try { await action(); } catch (err) { failure = err; }
    // Reload after a refusal too, since some commit first (see the list's run); the action's error shows last.
    try { await load(); await onChanged(); await state.refresh(); if (failure) setError(errorMessage(failure)); else if (done) setNotice(done); } catch (err) { setError(errorMessage(failure ?? err)); } finally { setPending(false); announceFriendsChanged(); }
  };
  const name = profile?.displayName ?? 'Member';
  const result = <>
    {error && <Callout tone="danger" icon="alert" role="alert">{error}</Callout>}
    {notice && <Callout tone="success" icon="check" role="status">{notice}</Callout>}
  </>;
  // The footer holds only the next step in the friendship; nothing destructive sits in the thumb spot.
  const nextStep = !profile ? null
    : profile.friendState === 'none' && !profile.blocked && profile.sameSchool ? <Button variant="primary" icon="plus" busy={pending} disabled={!state.online} onClick={() => void run(() => api.community.request.mutate({ accountId, userId }), 'Request sent.')}>Add friend</Button>
    : profile.friendState === 'requested' ? <Button busy={pending} disabled={!state.online} onClick={() => void run(() => api.community.remove.mutate({ accountId, userId }), 'Request cancelled.')}>Cancel request</Button>
    : profile.friendState === 'incoming' ? <Button variant="primary" icon="check" busy={pending} disabled={!state.online} onClick={() => void run(() => api.community.respond.mutate({ accountId, userId, accept: true }), `You and ${name} are now friends.`)}>Accept request</Button>
    : profile.friendState === 'friends' ? <Button variant="primary" icon="message" disabled={pending} onClick={() => state.navigate('messages', { with: userId })}>Message</Button>
    : null;
  const attachChat = !!profile?.hasChat && includeChat;
  const sendReport = async () => {
    // With the chat attached this is a chat report (category "Something else", the typed reason as its note);
    // otherwise the phase-3 profile report, unchanged.
    if (attachChat) await api.chat.report.mutate({ accountId, userId, category: 'other', note: reason.trim(), block: false });
    else await api.community.report.mutate({ accountId, userId, reason: reason.trim() });
    setReporting(false); setReason(''); setIncludeChat(true);
  };
  const cancelReport = () => { setReporting(false); setReason(''); setIncludeChat(true); };
  return <Modal open onClose={onClose} busy={pending} dirty={reporting && reason.trim().length > 0} title={<>{name}<StaffBadge rank={profile?.staff} /></>} description={profile ? [profile.fullName, profile.school.name, `Joined ${formatDate(instantParts(profile.joinedAt, state.timeZone).date, { year: true })}`].filter(Boolean).join(' · ') : undefined}
    footer={nextStep ? <><Spacer />{nextStep}</> : undefined}>
    {(!profile || resultAt === 'top') && result}
    {!profile && !error && <Hint role="status">Loading profile…</Hint>}
    {profile && <>
      <div className="flex flex-wrap items-center gap-3">
        <MemberAvatar name={profile.displayName} src={profile.avatar} size="lg" />
        <div className="flex flex-wrap gap-1.5">
          {profile.friendState === 'friends' && <Chip tone="accent" icon="star">Friend</Chip>}
          <Chip icon="users">{pluralize(profile.friendCount, 'friend')}</Chip>
        </div>
      </div>
      <div role="group" aria-label="Manage" className="grid gap-3 border-t pt-4">
        <Eyebrow>Manage</Eyebrow>
        <div className="flex flex-wrap items-center gap-2">
          {!reporting && <Button size="sm" variant="ghost" disabled={!state.online || pending} onClick={() => { setReporting(true); setNotice(''); }}>Report</Button>}
          <Button size="sm" variant="ghost" disabled={!state.online || pending} aria-expanded={profile.blocked ? undefined : confirming === 'block'} onClick={() => {
            if (profile.blocked) void run(() => api.community.block.mutate({ accountId, userId, blocked: false }), 'Unblocked.', 'manage');
            else { setConfirming('block'); setNotice(''); }
          }}>{profile.blocked ? 'Unblock' : 'Block'}</Button>
          {profile.friendState === 'friends' && <Button size="sm" variant="ghost" className="text-destructive hover:text-destructive" disabled={!state.online || pending} aria-expanded={confirming === 'remove'} onClick={() => { setConfirming('remove'); setNotice(''); }}>Remove friend</Button>}
        </div>
        {confirming === 'block' && !profile.blocked && <Callout tone="warning" icon="alert" role="alert" title={`Block ${name}?`} actions={<>
          <Button size="sm" variant="danger" busy={pending} disabled={!state.online} onClick={() => void run(async () => { await api.community.block.mutate({ accountId, userId, blocked: true }); setConfirming(null); }, 'Blocked.', 'manage')}>Block {name}</Button>
          <Button size="sm" autoFocus disabled={pending} onClick={() => setConfirming(null)}>Cancel</Button>
        </>}>You will not see each other in the directory, their Global chat messages are hidden from you, and any friendship ends.</Callout>}
        {confirming === 'remove' && profile.friendState === 'friends' && <Callout tone="warning" icon="alert" role="alert" title={`Remove ${name} as a friend?`} actions={<>
          <Button size="sm" variant="danger" busy={pending} disabled={!state.online} onClick={() => void run(async () => { await api.community.remove.mutate({ accountId, userId }); setConfirming(null); }, 'Friend removed.', 'manage')}>Remove {name}</Button>
          <Button size="sm" autoFocus disabled={pending} onClick={() => setConfirming(null)}>Cancel</Button>
        </>}>Your private chat closes until you become friends again.</Callout>}
        {reporting && <Panel className="grid gap-3 bg-card ring-2 ring-destructive/30">
          <strong className="text-sm font-bold">Report {name} to support</strong>
          <Field label="What happened?" htmlFor="report-reason" hint="Support reads every report. Reports are private."><Textarea id="report-reason" autoFocus minLength={10} maxLength={2000} rows={4} value={reason} onChange={event => setReason(event.target.value)} /></Field>
          {profile.hasChat && <div className="flex items-center gap-2"><Checkbox id="report-include-chat" checked={includeChat} disabled={pending} onCheckedChange={checked => setIncludeChat(checked === true)} /><Label htmlFor="report-include-chat" className="text-sm font-semibold">Include our last {CHAT.evidence} messages</Label></div>}
          <div className="flex gap-2"><Button size="sm" variant="danger" busy={pending} disabled={reason.trim().length < 10} onClick={() => void run(sendReport, 'Report sent to support.', 'manage')}>Send report</Button><Button size="sm" variant="ghost" disabled={pending} onClick={cancelReport}>Cancel</Button></div>
        </Panel>}
        {resultAt === 'manage' && result}
      </div>
    </>}
  </Modal>;
}

