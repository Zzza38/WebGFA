import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders } from 'node:http';
import { connect } from 'node:net';
import type { Duplex } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { metadata, users } from './database.js';

// T3 Code (127.0.0.1:3002 on the server) builds every URL from its own origin and routes on the real path,
// so it gets its own hostname instead of a sub-path. The Cloudflare tunnel sends T3_HOST to this server,
// which only proxies for WebGFA admins. T3 Code's own management key still applies on top of this.
export const T3_HOST = process.env.WEBGFA_T3_HOST || 'webgfa-t3.ziona.dev';
const MAIN_HOST = process.env.WEBGFA_MAIN_HOST || 'webgfa.ziona.dev';
const T3_PORT = Number(process.env.WEBGFA_T3_PORT) || 3002;
const GATE_COOKIE = 'webgfa_t3_gate';
const SESSION_MS = 12 * 60 * 60 * 1000;
const TOKEN_MS = 60 * 1000;
// Pages allowed to frame T3 Code: the site, the Lambda link and the S3 launcher (and the cloak, which is the site).
const FRAME_ANCESTORS = "https://webgfa.ziona.dev https://kdeaoni3quzqh4oqgqdfh3hsk40ksktv.lambda-url.us-east-2.on.aws https://education-6f3b91.s3.us-east-2.amazonaws.com";

function secret() {
  let value = metadata.get('t3_gate_secret');
  if (!value) {
    value = randomBytes(32).toString('hex');
    metadata.set('t3_gate_secret', value);
  }
  return value;
}

function sign(kind: string, username: string, expires: number) {
  const body = `${kind}.${Buffer.from(username).toString('base64url')}.${expires}`;
  return `${body}.${createHmac('sha256', secret()).update(body).digest('base64url')}`;
}

function verify(kind: string, value: string | undefined) {
  const parts = (value ?? '').split('.');
  if (parts.length !== 4 || parts[0] !== kind) return null;
  const body = parts.slice(0, 3).join('.');
  const expected = Buffer.from(createHmac('sha256', secret()).update(body).digest('base64url'));
  const given = Buffer.from(parts[3]);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  if (!(Number(parts[2]) > Date.now())) return null;
  const username = Buffer.from(parts[1], 'base64url').toString();
  return isAdminUser(username) ? username : null;
}

function isAdminUser(username: string | undefined) {
  if (!username) return false;
  return Boolean(users.get(username)?.permissions?.split(',').some(role => role.trim() === 'admin'));
}

function adminFromSession(session: string | undefined) {
  if (!session || session.startsWith('GUEST-ACCOUNT-')) return null;
  const user = users.getBySessionId(session);
  return user && isAdminUser(user.username) ? user.username : null;
}

function cookieValue(header: string | undefined, name: string) {
  for (const part of (header ?? '').split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return decodeURIComponent(value.join('='));
  }
  return undefined;
}

// T3 Code gets its own cookies back, never the gate cookie or a WebGFA session.
function stripGate(header: string | undefined) {
  const kept = (header ?? '').split(';').map(part => part.trim())
    .filter(part => part && !part.startsWith(GATE_COOKIE + '=') && !part.startsWith('uid='));
  return kept.length ? kept.join('; ') : undefined;
}

function hostOf(value: string | string[] | undefined) {
  return String(Array.isArray(value) ? value[0] : value ?? '').split(':')[0].toLowerCase();
}

function denyPage(reply: FastifyReply) {
  return reply.code(403).header('Cache-Control', 'private, no-store').type('text/html')
    .send(`<!doctype html><title>Admins only</title><p>T3 Code is only available to WebGFA admins. <a href="https://${MAIN_HOST}/login/">Log in</a></p>`);
}

export function registerT3Proxy(app: FastifyInstance) {
  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    const host = hostOf(req.headers.host);
    const path = req.url.split('?')[0];

    // On the main site, /t3 hands an admin a one-minute token for the T3 hostname.
    if (host !== T3_HOST) {
      if (path !== '/t3' && path !== '/t3/') return;
      const username = adminFromSession(req.cookies.uid);
      if (!username) return denyPage(reply);
      const token = sign('token', username, Date.now() + TOKEN_MS);
      return reply.header('Cache-Control', 'private, no-store').redirect(`https://${T3_HOST}/__webgfa-gate?token=${encodeURIComponent(token)}`);
    }

    if (path === '/__webgfa-gate') {
      const token = new URL(req.url, `https://${T3_HOST}`).searchParams.get('token') ?? undefined;
      const username = verify('token', token);
      if (!username) return reply.header('Cache-Control', 'private, no-store').redirect(`https://${MAIN_HOST}/t3/`);
      const session = sign('gate', username, Date.now() + SESSION_MS);
      // SameSite=None so it still works when the S3 launcher frames T3 Code from another site.
      return reply.header('Cache-Control', 'private, no-store')
        .header('Set-Cookie', `${GATE_COOKIE}=${encodeURIComponent(session)}; Path=/; Max-Age=${SESSION_MS / 1000}; HttpOnly; Secure; SameSite=None`)
        .redirect('/');
    }

    if (!verify('gate', req.cookies[GATE_COOKIE])) {
      return reply.header('Cache-Control', 'private, no-store').redirect(`https://${MAIN_HOST}/t3/`);
    }

    const headers: OutgoingHttpHeaders = { ...req.headers };
    const cookie = stripGate(req.headers.cookie);
    if (cookie) headers.cookie = cookie; else delete headers.cookie;
    headers['x-forwarded-proto'] = 'https';
    headers['x-forwarded-host'] = T3_HOST;

    reply.hijack();
    const upstream = httpRequest({ hostname: '127.0.0.1', port: T3_PORT, method: req.method, path: req.url, headers }, res => {
      const out: Record<string, string | string[]> = {};
      for (const [name, value] of Object.entries(res.headers)) {
        if (value === undefined || name === 'x-frame-options') continue;
        if (name === 'content-security-policy') {
          const policy = String(value).split(';').map(part => part.trim()).filter(part => part && !part.startsWith('frame-ancestors'));
          policy.push(`frame-ancestors 'self' ${FRAME_ANCESTORS}`);
          out[name] = policy.join('; ');
          continue;
        }
        out[name] = value;
      }
      if (!out['content-security-policy']) out['content-security-policy'] = `frame-ancestors 'self' ${FRAME_ANCESTORS}`;
      reply.raw.writeHead(res.statusCode ?? 502, out);
      res.on('error', () => reply.raw.destroy());
      res.pipe(reply.raw);
    });
    upstream.on('error', () => {
      if (!reply.raw.headersSent) reply.raw.writeHead(502, { 'content-type': 'text/plain' }).end('T3 Code is not running.');
      else reply.raw.destroy();
    });
    reply.raw.on('close', () => upstream.destroy());
    req.raw.on('error', () => upstream.destroy());
    req.raw.pipe(upstream);
    return reply;
  });

  // Websocket upgrades skip Fastify's hooks, so the gate is checked again here.
  app.server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (hostOf(req.headers.host) !== T3_HOST) return;
    if (!verify('gate', cookieValue(req.headers.cookie, GATE_COOKIE))) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const target = connect(T3_PORT, '127.0.0.1', () => {
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        if (name.toLowerCase() === 'cookie') {
          const kept = stripGate(req.rawHeaders[i + 1]);
          if (kept) lines.push(`Cookie: ${kept}`);
          continue;
        }
        lines.push(`${name}: ${req.rawHeaders[i + 1]}`);
      }
      target.write(lines.join('\r\n') + '\r\n\r\n');
      if (head.length) target.write(head);
      target.pipe(socket);
      socket.pipe(target);
    });
    const close = () => { target.destroy(); socket.destroy(); };
    target.on('error', close);
    socket.on('error', close);
  });
}
