'use client';

import { useEffect, useState } from 'react';
import { api, errorMessage } from '@/client/api';
import type { ChatState } from '@/components/webgfa-chat-state';
import { Button, Callout, EmptyState, Input, PageHeader, Section } from '../primitives';
import { LoadingRows, MemberRow, ProfileSheet, useMemberSearch, type Member } from './webgfa-members';

export function PeopleView({ state }: { state: ChatState }) {
  const [revision, setRevision] = useState(0);
  const reload = () => setRevision(value => value + 1);
  const { members, query, setQuery, error, stale } = useMemberSearch(state.online, revision);
  const [blocked, setBlocked] = useState<Member[]>([]);
  const [blockError, setBlockError] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const profileId = state.params.get('member');
  const openProfile = (member: string) => state.navigate('people', { member });
  useEffect(() => {
    if (!state.online) return;
    let current = true;
    setBlockError('');
    api.community.blocked.query().then(
      result => { if (current) setBlocked(result.blocked); },
      err => { if (current) setBlockError(errorMessage(err)); },
    );
    return () => { current = false; };
  }, [state.online, revision]);
  const unblock = async (userId: string) => {
    setPending(userId);
    try {
      await api.community.block.mutate({ accountId: state.context.user.id, userId, blocked: false });
      reload();
      void state.refresh();
    } catch (err) { setBlockError(errorMessage(err)); }
    finally { setPending(null); }
  };
  return <div className="grid grid-cols-[minmax(0,1fr)] gap-5 animate-in fade-in-0 duration-300">
    <PageHeader title="People" />
    {!state.online && <Callout tone="neutral" icon="cloudOff">Connect to search for people and manage blocks.</Callout>}
    {(error || blockError) && <Callout tone="danger" icon="alert" role="alert" actions={<Button size="sm" disabled={!state.online} onClick={reload}>Try again</Button>}>{error || blockError}</Callout>}
    <Section id="find-title" title="Find people" icon="search">
      <Input autoFocus={!profileId} type="search" aria-label="Search by username" placeholder="Search by username" maxLength={80} value={query} onChange={event => setQuery(event.target.value)} disabled={!state.online} />
      {state.online && !members && !error && <LoadingRows />}
      {!stale && members?.length === 0 && <EmptyState icon="users" title="No people found">Try a different username.</EmptyState>}
      {members && members.length > 0 && <ul className="grid gap-2 md:grid-cols-2" aria-label="People" aria-busy={stale && !error}>{members.map(member =>
        <MemberRow key={member.id} member={member} onOpen={openProfile} disabled={stale || !state.online}>
          {!member.blocked && <Button size="sm" icon="message" disabled={stale || !state.online} onClick={() => state.navigate('messages', { with: member.id })}>Message</Button>}
        </MemberRow>)}</ul>}
    </Section>
    {blocked.length > 0 && <Section id="blocked-title" title="Blocked" icon="ban">
      <ul className="grid gap-2 md:grid-cols-2" aria-label="Blocked people">{blocked.map(member =>
        <MemberRow key={member.id} member={member} onOpen={openProfile} disabled={!state.online}>
          <Button size="sm" icon="unlock" disabled={!state.online || pending !== null} busy={pending === member.id} onClick={() => void unblock(member.id)}>Unblock</Button>
        </MemberRow>)}</ul>
    </Section>}
    {profileId && <ProfileSheet key={profileId} userId={profileId} state={state} onClose={() => state.navigate('people', undefined, { replace: true })} onChanged={reload} />}
  </div>;
}
