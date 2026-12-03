import { chatContext } from '@/server/webgfa-chat-context';
import { WebGfaChat } from '@/components/webgfa-chat';

export const dynamic = 'force-dynamic';

export default async function MessagesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const context = await chatContext();
  if (!context) return <main className="mx-auto grid min-h-dvh max-w-lg content-center gap-4 p-6">
    <h1>Messages</h1>
    <p className="text-muted-foreground">Sign in to WеbGFА to join Global chat and message your friends.</p>
    <div className="flex items-center gap-4">
      <a className="rounded-lg bg-primary px-4 py-2 font-semibold text-primary-foreground" href="/login/?next=%2Ftools%2Fmessages%2F">Sign in</a>
      <a className="text-muted-foreground hover:text-foreground" href="/">Home</a>
    </div>
  </main>;
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) {
    if (typeof value === 'string') query.set(key, value);
  }
  return <WebGfaChat initial={context} initialQuery={query.toString()} renderedAt={Date.now()} />;
}

