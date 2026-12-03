import { chatContext } from '@/server/webgfa-chat-context';

export const dynamic = 'force-dynamic';

export async function GET() {
  const context = await chatContext();
  return Response.json(context, {
    status: context ? 200 : 401,
    headers: { 'Cache-Control': 'private, no-store' },
  });
}
