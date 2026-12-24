import { request as httpRequest, type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createHmac, randomUUID } from 'node:crypto';
import { Transform } from 'node:stream';
import { db, users, emailVerified } from './database.js';
import { noticePage } from './notice-page.js';
import { injectHead } from './chat.js';
import { LAUNCHER_ORIGIN } from './launcher.js';
import { frameBody } from './proxy-request.js';

// Quasar (the owner's school schedule app) runs as a WebGFA tool. A separate Quasar process, built with the base
// path /tools/quasar, serves every page and API under that path; only the main document gets a WebGFA activity script. Quasar trusts
// the x-webgfa-* headers below only when x-webgfa-bridge matches its WEBGFA_BRIDGE_SECRET, so the two secrets must
// match. Quasar's side of the contract is docs/WEBGFA.md in the Quasar repo.
const PREFIX = '/tools/quasar';
export const QUASAR_TOOLBAR = PREFIX + '/api/toolbar';

// Headers that never reach Quasar: WebGFA's cookies (the session), anything a browser could use to pose as the
// bridge, hop-by-hop headers, and proxy headers this file sets itself.
const DROPPED = new Set(['cookie', 'authorization', 'connection', 'keep-alive', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'forwarded', 'x-real-ip', 'cdn-loop',
  'origin', 'sec-fetch-site']);
const droppedPrefix = /^(x-webgfa-|x-forwarded-|cf-)/i;
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'set-cookie']);

interface QuasarIdentity { id: string; username: string; email: string; emailVerified: boolean }

// Keep the identifier independent of editable contact information. Deleting a user retires its identifier.
function accountId(username: string, create: boolean): string | undefined {
  const row = db.prepare('SELECT id FROM quasar_identities WHERE username=?').get(username) as { id: string } | undefined;
  if (row) return row.id;
  if (!create) return;
  return (db.prepare(`INSERT INTO quasar_identities(username,id) VALUES (?,?)
    ON CONFLICT(username) DO UPDATE SET username=excluded.username RETURNING id`).get(username, randomUUID()) as { id: string }).id;
}

function identity(session: string | undefined, create: boolean): QuasarIdentity | { username: string; id: null } | undefined {
  if (!session || session.startsWith('GUEST-ACCOUNT-')) return undefined;
  const account = users.getBySessionId(session);
  // An account still waiting on its email code has a creation_id and isn't a member yet.
  if (!account || account.username === 'guest' || account.creation_id || !account.email) return undefined;
  const id = accountId(account.username, create);
  if (!id) return { username: account.username, id: null };
  return { id, username: account.username, email: account.email.trim().toLowerCase(), emailVerified: emailVerified(account.username, account.email) };
}

function forwardedHeaders(req: FastifyRequest, secret: string, user: QuasarIdentity | undefined): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(req.headers as IncomingHttpHeaders)) {
    if (value === undefined || DROPPED.has(name) || droppedPrefix.test(name)) continue;
    headers[name] = value;
  }
  const https = req.protocol === 'https' || req.headers['x-forwarded-proto'] === 'https';
  const publicOrigin = (https ? 'https://' : 'http://') + req.headers.host;
  // The launcher's worker calls this server from the S3 origin, and src/launcher.ts already decided that origin may.
  // Quasar checks a mutation's Origin against x-webgfa-origin, so both of ours become the public origin. Any other
  // origin is passed on as it came, and Quasar refuses it.
  // The browser's cross-site marking is kept for everything else, so Quasar still refuses requests other sites start.
  const origin = req.headers.origin;
  const ours = origin === publicOrigin || origin === LAUNCHER_ORIGIN;
  if (origin) headers.origin = ours ? publicOrigin : origin;
  const site = req.headers['sec-fetch-site'];
  if (site && !ours) headers['sec-fetch-site'] = site;
  headers['x-webgfa-bridge'] = secret;
  headers['x-webgfa-origin'] = publicOrigin;
  // Cloudflare's address for the visitor when the request came through the tunnel, else the socket's.
  const ip = req.headers['cf-connecting-ip'];
  headers['cf-connecting-ip'] = (Array.isArray(ip) ? ip[0] : ip) || req.ip;
  if (user) {
    const session = createHmac('sha256', secret).update(req.cookies.uid!).digest('hex');
    const signedAt = db.prepare('SELECT created_at FROM user_sessions WHERE session_id=?').pluck().get(req.cookies.uid);
    headers['x-webgfa-user'] = Buffer.from(JSON.stringify({ ...user, session, signedAt })).toString('base64url');
  }
  return headers;
}

export function registerQuasar(app: FastifyInstance, pageTags?: (request: FastifyRequest) => string) {
  const secret = process.env.QUASAR_BRIDGE_SECRET;
  if (!secret || secret.length < 32) return;
  db.exec(`CREATE TABLE IF NOT EXISTS quasar_identities (
    username TEXT PRIMARY KEY REFERENCES users(username) ON DELETE CASCADE ON UPDATE CASCADE,
    id TEXT NOT NULL UNIQUE
  )`);
  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    const pathname = req.url.split('?')[0];
    if (pathname !== PREFIX && !pathname.startsWith(PREFIX + '/')) return;
    if (pathname.includes('..') || /%2e|%2f|%5c/i.test(pathname)) return reply.code(400).send();
    let target: URL;
    try { target = new URL(process.env.QUASAR_TOOL_URL || 'http://127.0.0.1:3013'); }
    catch { return reply.code(503).type('text/plain').send('Quasar is not set up on this server.'); }

    if (target.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(target.hostname)) {
      return reply.code(503).send('Quasar must run on loopback.');
    }
    const session = req.cookies.uid;
    // Loading a WebGFA toolbar must not enroll a member in Quasar, even on a write request.
    const toolbar = pathname === QUASAR_TOOLBAR;
    const asset = pathname.startsWith(PREFIX + '/_next/') || pathname === PREFIX + '/toolbar-block';
    const root = pathname === PREFIX || pathname === PREFIX + '/';
    const document = root && req.method === 'GET' && !req.headers.rsc;
    const start = req.method === 'POST' && req.url === PREFIX + '?start=1';
    const notice = (title: string, text: string, actions: string, code = 200) =>
      reply.code(code).header('Cache-Control', 'private, no-store').type('text/html').send(noticePage(title, text, actions));
    const denied = () => notice('Quasar access denied', 'Quasar refused this request.', '<a class="wg-btn" href="/">Back to catalog</a>', 403);
    const guest = () => notice('Get started with Quasar', 'Create a WebGFA account or sign in, then return here to set up Quasar with your email.',
      '<a class="wg-btn" href="/account/#create">Create account</a><a class="wg-btn wg-btn--ghost" href="/login/">Sign in</a>');
    if (start) {
      const origin = forwardedHeaders(req, secret, undefined);
      if (!origin.origin || origin.origin !== origin['x-webgfa-origin']) return denied();
    }
    const user = asset ? undefined : identity(session, !toolbar && !document);
    if (toolbar && !user?.id) {
      reply.header('Cache-Control', 'private, no-store');
      if (req.method !== 'GET') return reply.code(user ? 409 : 401).send({ error: 'Open Quasar to sign in first.' });
      return reply.send(user ? { status: 'setup', webgfaUsername: user.username } : { status: 'guest' });
    }
    if ((document || start) && !user) {
      const account = session && users.getBySessionId(session);
      if (account && account.username !== 'guest' && !account.creation_id && !account.email) {
        return reply.header('Cache-Control', 'no-store').redirect('/account/#changeEmail');
      }
      return guest();
    }

    const headers = forwardedHeaders(req, secret, user?.id ? user : undefined);
    // A local identifier can outlive an unfinished signup. Ask Quasar before loading its
    // document, which starts enrollment automatically when it becomes visible.
    if (document && user) {
      let state = 'new';
      if (user.id) {
        try {
          const check = await fetch(new URL(PREFIX + '/api/webgfa', target), {
            redirect: 'error', signal: AbortSignal.timeout(5000),
            headers: { 'x-webgfa-bridge': secret, 'x-webgfa-user': String(headers['x-webgfa-user']),
              'x-webgfa-origin': String(headers['x-webgfa-origin']) },
          });
          if (check.status === 401) return guest();
          if (check.status === 403) return denied();
          if (!check.ok) throw new Error('Quasar unavailable');
          state = (await check.json()).status;
          if (state === 'guest') return guest();
          if (!['linked', 'suspended', 'new'].includes(state)) throw new Error('Unknown Quasar account state');
        } catch {
          return notice('Couldn’t reach Quasar', 'We couldn’t check your account. Try again in a moment.',
            '<a class="wg-btn" href="/tools/quasar">Try again</a>', 502);
        }
      }
      if (state === 'new') return notice('Set up Quasar', 'Quasar will use your WebGFA email. If you already use Quasar, you may need to verify that address to connect your account.',
        '<form method="post" action="/tools/quasar?start=1"><button class="wg-btn" type="submit">Create or connect Quasar account</button></form>');
    }
    // The local form only opens the official Quasar page. Quasar handles verification and creation.
    const method = start ? 'GET' : req.method;
    if (start) delete headers['content-type'];
    const sendBody = frameBody(req.raw, headers, method);
    const page = pageTags && (document || start);
    if (page) {
      headers['accept-encoding'] = 'identity';
      delete headers['if-none-match'];
      delete headers['if-modified-since'];
    }
    reply.hijack();
    const upstream = httpRequest({
      hostname: target.hostname, port: target.port || 80, method, path: start ? PREFIX : req.url, headers,
    }, res => {
      const inject = page && res.statusCode === 200 && res.headers['content-type']?.startsWith('text/html') && !res.headers['content-encoding'];
      for (const [name, value] of Object.entries(res.headers)) {
        if (inject && ['content-length', 'etag'].includes(name)) continue;
        if (value !== undefined && !HOP_BY_HOP.has(name)) reply.raw.setHeader(name, value);
      }
      if (!pathname.startsWith(PREFIX + '/_next/static/')) reply.raw.setHeader('cache-control', 'private, no-store');
      reply.raw.writeHead(res.statusCode ?? 502);
      // Server-sent events (Quasar's chat stream) have to arrive as they are written.
      reply.raw.flushHeaders();
      res.on('error', () => reply.raw.destroy());
      if (inject) {
        res.setEncoding('utf8').pipe(injectHead(pageTags(req))).pipe(reply.raw);
        return;
      }
      // Chat streams can outlive a WebGFA logout. Recheck the session before each event or heartbeat.
      if (user && session && res.headers['content-type']?.startsWith('text/event-stream')) {
        const guard = new Transform({
          transform(chunk, _encoding, done) {
            if (users.getBySessionId(session)?.username === user.username) return done(null, chunk);
            done();
            reply.raw.end();
            res.destroy();
          },
        });
        res.pipe(guard).pipe(reply.raw);
        return;
      }
      res.pipe(reply.raw);
    });
    upstream.on('error', error => {
      req.log.warn({ err: error }, 'Quasar request failed');
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        reply.raw.end('Quasar isn\'t responding right now. Try again in a minute.');
      } else reply.raw.destroy();
    });
    reply.raw.on('close', () => upstream.destroy());
    req.raw.on('error', () => upstream.destroy());
    sendBody(upstream);
    return reply;
  });
}
