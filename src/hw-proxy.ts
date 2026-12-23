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

  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: request.method,
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: '*/*',
        'user-agent': 'Mozilla/5.0 (compatible; HappyWheelsHTML5)',
      },
      body,
      redirect: 'error',
      signal,
    });
  } catch {
    return reply.code(502).send('totaljerkface.com is not reachable right now');
  }

  const declared = Number(upstream.headers.get('content-length') ?? 0);
  if (declared > MAX_RESPONSE_BYTES) {
    await upstream.body?.cancel();
    return reply.code(502).send('Response too large');
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of upstream.body ?? []) {
      size += chunk.length;
      if (size > MAX_RESPONSE_BYTES) {
        await upstream.body?.cancel();
        return reply.code(502).send('Response too large');
      }
      chunks.push(chunk);
    }
  } catch {
    return reply.code(502).send('totaljerkface.com stopped answering');
  }

  const answer = Buffer.concat(chunks);
  const type = upstream.headers.get('content-type') ?? 'text/plain';
  if (key && upstream.status === 200 && answer.length > 0) {
    const action = new URLSearchParams(key.split('?')[1]).get('action')!;
    remember(key, { body: answer, type, expires: Date.now() + CACHE_TTL_MS[action] });
  } else if (key && hit && upstream.status === 200 && answer.length === 0) {
    // Throttled: an expired copy beats an error.
    return reply.header('Content-Type', hit.type).send(hit.body);
  }
  return reply.code(upstream.status).header('Content-Type', type).send(answer);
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
