'use client';

import { useCallback, useEffect, useId, useState } from 'react';
import { api, errorMessage, type RouterOutput } from '@/client/api';
import { CHAT } from '@/domain/chat';
import { formatDate, instantParts } from '@/lib/format';
import type { ChatState as AppState } from '@/components/webgfa-chat-state';
import { Icon } from '../icon';
import { StaffBadge } from '../staff-badge';
import { MemberAvatar } from '../member-avatar';
import { Button, Callout, Eyebrow, Field, Hint, Modal, Panel, Spacer, Textarea } from '../primitives';
import { Checkbox } from '../ui/checkbox';
import { Label } from '../ui/label';
import { Skeleton } from '../ui/skeleton';

export type Member = RouterOutput['community']['members']['members'][number];
type Profile = RouterOutput['community']['profile'];

export function MemberRow({ member, onOpen, disabled, children }: { member: Member; disabled?: boolean; onOpen: (id: string) => void; children?: React.ReactNode }) {
  const detailId = useId();
  const detail = member.fullName && member.fullName !== member.displayName ? member.fullName : null;
  return <li className="flex items-center gap-3 rounded-2xl bg-muted/60 p-3 ring-1 ring-inset ring-foreground/[0.04]">
    <button type="button" disabled={disabled} className="flex min-w-0 flex-1 items-center gap-3 text-left" onClick={() => onOpen(member.id)} aria-label={`Open ${member.displayName}’s profile`} aria-describedby={detail ? detailId : undefined}>
      <MemberAvatar name={member.displayName} src={member.avatar} />
      <span className="grid min-w-0">
        <strong className="flex min-w-0 items-center gap-1.5 text-sm font-bold"><span className="truncate">{member.displayName}</span>{member.verified && <Icon name="checkCircle" size={14} className="shrink-0 text-success" />}{member.staff && <StaffBadge rank={member.staff} />}</strong>
        {detail && <Hint className="truncate"><span id={detailId}>{detail}</span></Hint>}
      </span>
    </button>
    {children && <div className="flex shrink-0 items-center gap-1.5">{children}</div>}
  </li>;
}

/** Placeholder rows while a list loads. */
export function LoadingRows({ count = 2 }: { count?: number }) {
  return <div role="status" aria-label="Loading" className="grid gap-2">{Array.from({ length: count }, (_, index) => <Skeleton key={index} className="h-16 rounded-2xl" />)}</div>;
}

export function useMemberSearch(online: boolean, revision = 0) {
  const [result, setResult] = useState<{ query: string; revision: number; members: Member[] } | null>(null);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    setError('');
    if (!online) { setResult(null); return; }
    let current = true;
    const timer = setTimeout(async () => {
      try {
        const { members } = await api.community.members.query({ query: query.trim().slice(0, 80) });
        if (current) setResult({ members, query, revision });
      } catch (err) {
        if (current) setError(errorMessage(err));
      }
    }, query.trim() ? 250 : 0);
    return () => { current = false; clearTimeout(timer); };
  }, [online, query, revision]);
  // Keep the previous rows in place while typing, but don't act on an outdated match.
  const members = online && result?.revision === revision ? result.members : null;
  return { query, setQuery, members, error, stale: result?.query !== query || !!error };
}

export function ProfileSheet({ userId, state, onClose, onChanged }: { userId: string; state: AppState; onClose: () => void; onChanged: () => void }) {
  const accountId = state.context.user.id;
  const [profile, setProfile] = useState<Profile | null>(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [reason, setReason] = useState('');
  /** Attach the chat's last CHAT.evidence messages to the report (only offered when the two of you have chatted). */
  const [includeChat, setIncludeChat] = useState(true);
  const [notice, setNotice] = useState('');
  const [confirming, setConfirming] = useState(false);
  const load = useCallback(async () => { try { setProfile(await api.community.profile.query({ userId })); } catch (err) { setProfile(null); setError(errorMessage(err)); } }, [userId]);
  useEffect(() => { void load(); }, [load]);
  const run = async (action: () => Promise<unknown>, done: string) => {
    setPending(true); setError(''); setNotice('');
    try {
      await action();
      setNotice(done);
      onChanged();
      await Promise.all([load(), state.refresh()]);
    } catch (err) { setError(errorMessage(err)); }
    finally { setPending(false); }
  };
  const name = profile?.displayName ?? 'Member';
  const result = <>
    {error && <Callout tone="danger" icon="alert" role="alert">{error}</Callout>}
    {notice && <Callout tone="success" icon="check" role="status">{notice}</Callout>}
  </>;
  const nextStep = profile?.canMessage && !profile.blocked && !reporting && !confirming
    ? <Button variant="primary" icon="message" disabled={pending || !state.online} onClick={() => state.navigate('messages', { with: userId })}>Message</Button>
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
  return <Modal open onClose={onClose} busy={pending} dirty={reporting && reason.trim().length > 0} title={<>{name}<StaffBadge rank={profile?.staff} /></>} description={profile ? [profile.fullName !== name ? profile.fullName : null, profile.school.name, `Joined ${formatDate(instantParts(profile.joinedAt, state.timeZone).date, { year: true })}`].filter(Boolean).join(' · ') : undefined}
    footer={nextStep ? <><Spacer />{nextStep}</> : undefined}>
    {!profile && result}
    {!profile && !error && <Hint role="status">Loading profile…</Hint>}
    {profile && <>
      <MemberAvatar name={profile.displayName} src={profile.avatar} size="lg" />
      <div role="group" aria-label="Manage" className="grid gap-3 border-t pt-4">
        <Eyebrow>Manage</Eyebrow>
        <div className="flex flex-wrap items-center gap-2">
          {!reporting && <Button size="sm" variant="ghost" disabled={!state.online || pending} onClick={() => { setConfirming(false); setReporting(true); setNotice(''); }}>Report</Button>}
          <Button size="sm" variant="ghost" disabled={!state.online || pending} aria-expanded={profile.blocked ? undefined : confirming} onClick={() => {
            if (profile.blocked) void run(() => api.community.block.mutate({ accountId, userId, blocked: false }), 'Unblocked.');
            else { setConfirming(true); setNotice(''); }
          }}>{profile.blocked ? 'Unblock' : 'Block'}</Button>
        </div>
        {confirming && !profile.blocked && <Callout tone="warning" icon="alert" role="alert" title={`Block ${name}?`} actions={<>
          <Button size="sm" variant="danger" busy={pending} disabled={!state.online} onClick={() => void run(async () => { await api.community.block.mutate({ accountId, userId, blocked: true }); setConfirming(false); }, 'Blocked.')}>Block {name}</Button>
          <Button size="sm" autoFocus disabled={pending} onClick={() => setConfirming(false)}>Cancel</Button>
        </>}>Your private chat closes. You won’t see each other in People or see their messages in Global chat.</Callout>}
        {reporting && <Panel className="grid gap-3 bg-card ring-2 ring-destructive/30">
          <strong className="text-sm font-bold">Report {name} to support</strong>
          <Field label="What happened?" htmlFor="report-reason" hint="Support reads every report. Reports are private."><Textarea id="report-reason" autoFocus minLength={10} maxLength={2000} rows={4} value={reason} onChange={event => setReason(event.target.value)} /></Field>
          {profile.hasChat && <div className="flex items-center gap-2"><Checkbox id="report-include-chat" checked={includeChat} disabled={pending} onCheckedChange={checked => setIncludeChat(checked === true)} /><Label htmlFor="report-include-chat" className="text-sm font-semibold">Include our last {CHAT.evidence} messages</Label></div>}
          <div className="flex gap-2"><Button size="sm" variant="danger" busy={pending} disabled={reason.trim().length < 10} onClick={() => void run(sendReport, 'Report sent to support.')}>Send report</Button><Button size="sm" variant="ghost" disabled={pending} onClick={cancelReport}>Cancel</Button></div>
        </Panel>}
        {result}
      </div>
    </>}
  </Modal>;
}

