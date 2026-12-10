'use client';

import { pluralize } from '@/lib/format';
import { useEffect } from 'react';
import type { ChatState as AppState } from '@/components/webgfa-chat-state';
import { Button, Callout, EmptyState, IconButton, PageHeader, Section } from '../primitives';
import { FRIENDS_CHANGED_EVENT, LoadingRows, MemberRow, usePeople, type Member } from './webgfa-members';

type People = ReturnType<typeof usePeople>;
function Notices({ state, people }: { state: AppState; people: People }) {
  const failure = people.error || people.failed.friends || people.failed.members;
  return <>
    {!state.online && <Callout tone="neutral" icon="cloudOff">Connect to browse members and manage friends.</Callout>}
    {failure && <Callout tone="danger" icon="alert" role="alert">{failure}</Callout>}
    {people.notice && <Callout tone="success" icon="check" role="status">{people.notice}</Callout>}
  </>;
}

function AcceptDecline({ state, people, member }: { state: AppState; people: People; member: Member }) {
  const busy = !state.online || people.pending;
  return <>
    <Button size="sm" variant="primary" icon="check" disabled={busy} onClick={() => void people.actions.accept(member)}>Accept</Button>
    <Button size="sm" variant="ghost" disabled={busy} onClick={() => void people.actions.decline(member)}>Decline</Button>
  </>;
}

function MessageButton({ state, member, compact }: { state: AppState; member: Member; compact?: boolean }) {
  const open = () => state.navigate('messages', { with: member.id });
  if (compact) return <IconButton size="sm" variant="secondary" icon="message" label={`Message ${member.displayName}`} onClick={open} />;
  return <Button size="sm" icon="message" onClick={open}>Message</Button>;
}

/**
 * Searching, sent requests and the blocked list live in the site-wide Friends drawer (/assets/js/friends.js), which
 * opens from any WebGFA page. The data-friends-open attribute is what that script listens for.
 */
function FindPeople() {
  return <Section id="find-title" title="Find people" icon="search">
    <p className="text-sm text-muted-foreground">See everyone on WebGFA, search for people, check requests you sent, and manage who you blocked from the Friends panel. It opens from the Friends button on every page.</p>
    <div><Button size="sm" variant="primary" icon="userPlus" data-friends-open>Open Friends</Button></div>
  </Section>;
}

function NoFriends() {
  return <EmptyState icon="users" title="No friends yet">Open Friends to find someone and send them a friend request. Friends can chat privately.</EmptyState>;
}

function Friends({ state, people }: { state: AppState; people: People }) {
  const incoming = people.friends?.incoming ?? [];
  const friends = people.friends?.friends ?? [];
  return <>
    {incoming.length > 0 && <Section id="classes-requests" title="Wants to be friends" icon="userPlus">
      <ul className="grid gap-2 sm:grid-cols-2" aria-label="Incoming friend requests">{incoming.map(member => <MemberRow key={member.id} member={member} onOpen={people.openProfile}><AcceptDecline state={state} people={people} member={member} /></MemberRow>)}</ul>
    </Section>}
    <Section id="classes-friends" title="Friends" icon="star" description={people.friends ? pluralize(friends.length, 'friend') : undefined}>
      {people.friendsLoading && <LoadingRows />}
      {people.friends && friends.length === 0 && <NoFriends />}
      {friends.length > 0 && <ul className="grid gap-2 md:grid-cols-2" aria-label="Friends">{[...friends].sort((a, b) => a.displayName.localeCompare(b.displayName)).map(friend => <MemberRow key={friend.id} member={friend} onOpen={people.openProfile}>
        <MessageButton state={state} member={friend} compact />
      </MemberRow>)}</ul>}
    </Section>
    <FindPeople />
  </>;
}

/* ---------- The page ---------- */

export function PeopleView({ state }: { state: AppState }) {
  const people = usePeople(state);
  const { refresh } = people;
  // Changes made in the Friends drawer show up here without a reload.
  useEffect(() => {
    const changed = (event: Event) => { if ((event as CustomEvent).detail?.source !== 'messages') void refresh(); };
    window.addEventListener(FRIENDS_CHANGED_EVENT, changed);
    return () => window.removeEventListener(FRIENDS_CHANGED_EVENT, changed);
  }, [refresh]);
  return <div className="grid grid-cols-[minmax(0,1fr)] gap-5 animate-in fade-in-0 duration-300">
    <PageHeader title="People" />
    <Notices state={state} people={people} />
    <Friends state={state} people={people} />
    {people.sheets}
  </div>;
}
