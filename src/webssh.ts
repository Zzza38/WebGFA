import { request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders } from 'node:http';
import { connect } from 'node:net';
import type { Duplex } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { users } from './database.js';

// WebSSH2 runs as its own service bound to 127.0.0.1 (see ~/webssh2 and webgfa-webssh.service on the server).
// Everything under /ssh, including its Socket.IO websocket, goes through here, and only admin sessions get through.
const prefix = /^\/ssh(?:\/|$|\?)/;

// The 403 and 502 pages use the site's own panel and buttons, like every other WebGFA page.
function noticePage(title: string, text: string, actions: string) {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    `<title>${title} · WebGFA</title><link rel="icon" href="/favicon.ico">` +
    '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,400..800&family=Martian+Mono:wght@400;500;600&display=swap">' +
    '<link rel="stylesheet" href="/assets/css/webgfa.css"></head><body>' +
    `<main class="wg-shell wg-page wg-page--form"><section class="wg-panel"><h2>${title}</h2><p>${text}</p><div class="wg-actions">${actions}</div></section></main>` +
    '</body></html>';
}

function sessionFromCookie(header: string | undefined) {
  for (const part of (header ?? '').split(';')) {
    const [name, ...value] = part.trim().split('=');
    if (name === 'uid') return decodeURIComponent(value.join('='));
  }
  return undefined;
}

function isAdmin(session: string | undefined) {
  if (!session || session.startsWith('GUEST-ACCOUNT-')) return false;
  return Boolean(users.getBySessionId(session)?.permissions?.split(',').some(role => role.trim() === 'admin'));
}

export function registerWebSsh(app: FastifyInstance, port: number, onOpen: (req: FastifyRequest) => void) {
  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    if (!prefix.test(req.url)) return;
    if (!isAdmin(req.cookies.uid)) {
      return reply.code(403).header('Cache-Control', 'private, no-store').type('text/html')
        .send(noticePage('Admins only', 'Web SSH is only available to WebGFA admins.',
          '<a class="wg-btn" href="/login/">Log in</a><a class="wg-btn wg-btn--ghost" href="/">Back to the catalog</a>'));
    }
    const headers: OutgoingHttpHeaders = { ...req.headers };
    // The admin's WebGFA session stays here; WebSSH2 never sees it.
    delete headers.cookie;
    if (req.headers.cookie) {
      const kept = req.headers.cookie.split(';').map(part => part.trim()).filter(part => part && !part.startsWith('uid='));
      if (kept.length) headers.cookie = kept.join('; ');
    }
    headers['x-forwarded-for'] = req.ip;
    headers['x-forwarded-proto'] = String(req.headers['x-forwarded-proto'] ?? req.protocol);
    headers['x-forwarded-host'] = String(req.headers.host ?? '');

    reply.hijack();
    const upstream = httpRequest({ hostname: '127.0.0.1', port, method: req.method, path: req.url, headers }, res => {
      if (req.method === 'GET' && /^\/ssh\/?$/.test(req.url.split('?')[0]) && res.statusCode === 200) {
        try { onOpen(req); } catch { req.log.warn('Unable to record tool activity'); }
      }
      reply.raw.writeHead(res.statusCode ?? 502, res.headers);
      res.on('error', () => reply.raw.destroy());
      res.pipe(reply.raw);
    });
    upstream.on('error', () => {
      if (!reply.raw.headersSent) reply.raw.writeHead(502, { 'content-type': 'text/html; charset=utf-8' }).end(noticePage('Web SSH is not running',
        'The terminal service on the server is stopped. Start it, then reload this page.', '<a class="wg-btn wg-btn--ghost" href="/">Back to the catalog</a>'));
      else reply.raw.destroy();
    });
    reply.raw.on('close', () => upstream.destroy());
    req.raw.on('error', () => upstream.destroy());
    req.raw.pipe(upstream);
    return reply;
  });

  // Websocket upgrades skip Fastify's hooks, so check the admin session again here.
  app.server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (!prefix.test(req.url ?? '')) return;
    if (!isAdmin(sessionFromCookie(req.headers.cookie))) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const target = connect(port, '127.0.0.1', () => {
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        if (name.toLowerCase() === 'cookie') {
          const kept = req.rawHeaders[i + 1].split(';').map(part => part.trim()).filter(part => part && !part.startsWith('uid='));
          if (kept.length) lines.push(`Cookie: ${kept.join('; ')}`);
          continue;
        }
        lines.push(`${name}: ${req.rawHeaders[i + 1]}`);
      }
      lines.push(`X-Forwarded-For: ${req.socket.remoteAddress ?? ''}`);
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
