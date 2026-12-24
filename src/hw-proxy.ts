import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

// Happy Wheels (games/bundle-files/d4f1396cc3ea88ff98f6) loads and saves levels and replays through
// totaljerkface.com's level API, which only allows CORS from its own site. The game builds each call as
// `corsProxy + encodeURIComponent("https://totaljerkface.com/get_level.hw")`, so its corsProxy points here.
// This is not a general proxy: the target must be one of the API files below on https://totaljerkface.com,
// with no query string, and only the form body is forwarded (never the visitor's cookies or headers).
export const ROUTE = '/api/hw-proxy';
const UPSTREAM = 'https://totaljerkface.com';
const ALLOWED_PATHS = new Set(['/get_level.hw', '/set_level.hw', '/replay.hw', '/user.hw']);
const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const TIMEOUT_MS = 15_000;

// totaljerkface.com throttles level and replay data per IP (an empty 200 body, about one answer a minute
// at worst), and every player shares this server's IP. Read-only answers are kept in memory so a level
// someone already opened loads again without asking. Empty answers are never kept.
const CACHE_TTL_MS: Record<string, number> = {
  get_record: 24 * 3600_000, get_level: 3600_000, get_combined: 24 * 3600_000,
  get_featured: 600_000, get_all: 300_000, search_by_name: 300_000, search_by_user: 300_000,
  get_pub_by_user: 300_000, get_all_by_level: 300_000, get_cmb_records: 300_000, get_cmb_by_user: 300_000,
};
const MAX_CACHE_BYTES = 64 * 1024 * 1024;
interface Cached { body: Buffer; type: string; expires: number }
const cache = new Map<string, Cached>();
let cacheBytes = 0;

function cacheKey(path: string, body: Uint8Array | undefined): string | null {
  const params = new URLSearchParams(Buffer.from(body ?? []).toString('utf8'));
  const action = params.get('action');
  if (!action || !Object.hasOwn(CACHE_TTL_MS, action)) return null;
  params.delete('ip_tracking'); // random per request
  params.sort();
  return `${path}?${params}`;
}

function remember(key: string, entry: Cached) {
  const old = cache.get(key);
  if (old) { cacheBytes -= key.length + old.body.length; cache.delete(key); }
  cache.set(key, entry);
  // The key holds the whole form body, so it can be far bigger than the answer.
  cacheBytes += key.length + entry.body.length;
  for (const [oldest, value] of cache) {
    if (cacheBytes <= MAX_CACHE_BYTES) break;
    cache.delete(oldest);
    cacheBytes -= oldest.length + value.body.length;
  }
}

function targetUrl(raw: string | undefined): URL | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.origin !== UPSTREAM || url.username || url.password || url.search || url.hash) return null;
  return ALLOWED_PATHS.has(url.pathname) ? url : null;
}

async function readBody(request: FastifyRequest): Promise<Buffer | null> {
  const declared = Number(request.headers['content-length'] ?? 0);
  if (declared > MAX_REQUEST_BYTES) return null;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.raw) {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

interface Answer { status: number; type: string; body: Buffer }
const pending = new Map<string, Promise<Answer>>();

/** Asks totaljerkface.com and keeps a good answer. Never rejects: a failure is an answer with an error status. */
async function ask(target: URL, method: string, body: Uint8Array<ArrayBuffer> | undefined, key: string | null): Promise<Answer> {
  const failed = (text: string): Answer => ({ status: 502, type: 'text/plain; charset=utf-8', body: Buffer.from(text) });
  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method,
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: '*/*',
        'user-agent': 'Mozilla/5.0 (compatible; HappyWheelsHTML5)',
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return failed('totaljerkface.com is not reachable right now');
  }

  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (Number(upstream.headers.get('content-length') ?? 0) > MAX_RESPONSE_BYTES) {
      await upstream.body?.cancel();
      return failed('Response too large');
    }
    for await (const chunk of upstream.body ?? []) {
      size += chunk.length;
      // Leaving the loop cancels the rest.
      if (size > MAX_RESPONSE_BYTES) return failed('Response too large');
      chunks.push(chunk);
    }
  } catch {
    return failed('totaljerkface.com stopped answering');
  }

  const answer = { status: upstream.status, type: upstream.headers.get('content-type') ?? 'text/plain', body: Buffer.concat(chunks) };
  if (key && answer.status === 200 && answer.body.length > 0) {
    const action = new URLSearchParams(key.split('?')[1]).get('action')!;
    remember(key, { body: answer.body, type: answer.type, expires: Date.now() + CACHE_TTL_MS[action] });
  }
  return answer;
}

async function handle(request: FastifyRequest, reply: FastifyReply) {
  reply.header('Cache-Control', 'no-store');
  if (request.method !== 'GET' && request.method !== 'POST') {
    return reply.code(405).header('Allow', 'GET, POST').send('Method not allowed');
  }
  const query = new URL(request.url, 'http://localhost').searchParams;
  const target = targetUrl(query.get('url') ?? undefined);
  if (!target) return reply.code(400).send('Only Happy Wheels level API calls are allowed');

  let body: Uint8Array<ArrayBuffer> | undefined;
  if (request.method === 'POST') {
    const read = await readBody(request);
    if (!read) return reply.code(413).send('Request too large');
    body = new Uint8Array(read);
  }

  const key = cacheKey(target.pathname, body);
  const hit = key ? cache.get(key) : undefined;
  if (hit && hit.expires > Date.now()) return reply.header('Content-Type', hit.type).send(hit.body);

  // Players asking for the same thing at once share one upstream request. Calls without a key (saving a level) never do.
  let asking = key ? pending.get(key) : undefined;
  if (!asking) {
    asking = ask(target, request.method, body, key);
    if (key) {
      pending.set(key, asking);
      void asking.finally(() => pending.delete(key));
    }
  }
  let answer = await asking;
  // Throttled or down: an expired copy beats an error. It stays expired, so the next request asks again.
  if (hit && (answer.status !== 200 || answer.body.length === 0)) answer = { status: 200, type: hit.type, body: hit.body };
  return reply.code(answer.status).header('Content-Type', answer.type).send(answer.body);
}

export function registerHappyWheelsProxy(app: FastifyInstance) {
  // An onRequest hook (like src/krillion.ts) so the raw form body reaches totaljerkface.com untouched,
  // before @fastify/formbody would parse it into an object.
  app.addHook('onRequest', async (request, reply) => {
    const path = request.url.split('?')[0];
    if (path !== ROUTE) return;
    return handle(request, reply);
  });
}
