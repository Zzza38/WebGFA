'use client';

import { pluralize } from '@/lib/format';
import { cn } from '@/lib/utils';
import type { ChatState as AppState } from '@/components/webgfa-chat-state';
import { Icon } from '../icon';
import { Button, Callout, EmptyState, Eyebrow, Hint, IconButton, Input, PageHeader, Section } from '../primitives';
import { LoadingRows, MemberRow, usePeople, type Member } from './webgfa-members';

type People = ReturnType<typeof usePeople>;
function Notices({ state, people }: { state: AppState; people: People }) {
  const failure = people.error || people.failed.friends || people.failed.members;
  return <>
    {!state.online && <Callout tone="neutral" icon="cloudOff">Connect to browse members and manage friends.</Callout>}
    {failure && <Callout tone="danger" icon="alert" role="alert">{failure}</Callout>}
    {people.notice && <Callout tone="success" icon="check" role="status">{people.notice}</Callout>}
  </>;
}

function SearchField({ people, label = 'Search members', className }: { people: People; label?: string; className?: string }) {
  return <div className={cn('relative', className)}>
    <Icon name="search" size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
    <Input className="pl-9" type="search" aria-label={label} placeholder="Search by name" maxLength={80} value={people.query} onChange={event => people.setQuery(event.target.value)} />
  </div>;
}

function AcceptDecline({ state, people, member }: { state: AppState; people: People; member: Member }) {
  const busy = !state.online || people.pending;
  return <>
    <Button size="sm" variant="primary" icon="check" disabled={busy} onClick={() => void people.actions.accept(member)}>Accept</Button>
    <Button size="sm" variant="ghost" disabled={busy} onClick={() => void people.actions.decline(member)}>Decline</Button>
  </>;
}

function AddButton({ state, people, member, compact }: { state: AppState; people: People; member: Member; compact?: boolean }) {
  const disabled = !state.online || people.pending;
  if (compact) return <IconButton size="sm" variant="secondary" icon="userPlus" label={`Add ${member.displayName} as a friend`} disabled={disabled} onClick={() => void people.actions.add(member)} />;
  return <Button size="sm" icon="plus" disabled={disabled} onClick={() => void people.actions.add(member)}>Add friend</Button>;
}

function MessageButton({ state, member, compact }: { state: AppState; member: Member; compact?: boolean }) {
  const open = () => state.navigate('messages', { with: member.id });
  if (compact) return <IconButton size="sm" variant="secondary" icon="message" label={`Message ${member.displayName}`} onClick={open} />;
  return <Button size="sm" icon="message" onClick={open}>Message</Button>;
}

function BlockedList({ state, people }: { state: AppState; people: People }) {
  const blocked = people.friends?.blocked ?? [];
  if (!blocked.length) return null;
  return <details className="group text-sm"><summary className="inline-flex cursor-pointer list-none items-center gap-1 font-semibold text-muted-foreground marker:hidden [&::-webkit-details-marker]:hidden">Blocked ({blocked.length})<Icon name="chevronDown" size={14} className="transition-transform group-open:rotate-180" /></summary>
    <ul className="mt-2 grid gap-2">{blocked.map(member => <li key={member.id} className="flex items-center justify-between gap-3 rounded-xl bg-muted/60 px-3 py-2"><span>{member.displayName}</span><Button size="sm" variant="ghost" disabled={!state.online || people.pending} onClick={() => void people.actions.unblock(member)}>Unblock</Button></li>)}</ul>
  </details>;
}

function DirectoryHint({ people }: { people: People }) {
  if (!people.members || people.directory.length) return null;
  return <Hint>{people.query.trim() ? 'No other members match that name.' : people.members.length ? 'Everyone here is already a friend or has a pending request.' : 'Nobody else has joined yet.'}</Hint>;
}

/** Sent requests, members to add, and the blocked list: the "find" half of the page. */
function FindPeople({ state, people }: { state: AppState; people: People }) {
  const outgoing = people.friends?.outgoing ?? [];
  return <Section id="find-title" title="Find people" icon="search">
    <SearchField people={people} className="sm:max-w-80" />
    {outgoing.length > 0 && <div className="grid gap-2">
      <Eyebrow>Waiting for a reply</Eyebrow>
      <ul className="grid gap-2 sm:grid-cols-2" aria-label="Sent friend requests">{outgoing.map(member => <MemberRow key={member.id} member={member} onOpen={people.openProfile}>
        <Button size="sm" variant="ghost" disabled={!state.online || people.pending} onClick={() => void people.actions.cancel(member)}>Cancel</Button>
      </MemberRow>)}</ul>
    </div>}
    {people.membersLoading && <LoadingRows count={3} />}
    <DirectoryHint people={people} />
    {people.directory.length > 0 && <ul className="grid gap-2 sm:grid-cols-2" aria-label="Members">{people.directory.map(member => <MemberRow key={member.id} member={member} onOpen={people.openProfile}>
      <AddButton state={state} people={people} member={member} />
    </MemberRow>)}</ul>}
    <BlockedList state={state} people={people} />
  </Section>;
}

function NoFriends() {
  return <EmptyState icon="users" title="No friends yet">Find someone and send them a friend request to start a private chat.</EmptyState>;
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
    <FindPeople state={state} people={people} />
  </>;
}

/* ---------- The page ---------- */

export function PeopleView({ state }: { state: AppState }) {
  const people = usePeople(state);
  return <div className="grid grid-cols-[minmax(0,1fr)] gap-5 animate-in fade-in-0 duration-300">
    <PageHeader title="People" />
    <Notices state={state} people={people} />
    <Friends state={state} people={people} />
    {people.sheets}
  </div>;
}
