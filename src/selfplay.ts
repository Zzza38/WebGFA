import { selfplayDisabled, selfplayOptedOutSession } from './selfplay-optout.js';
import { request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders } from 'node:http';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isTestAccount, users } from './database.js';
import { compressed, frameBody } from './proxy-request.js';
import { recordBatch, runnerId } from './selfplay-stats.js';

// Background chess self-play (static/selfplay/bg.js) runs the Rookery SDK, which talks to the Rookery
// self-play server living next to WebGFA on 127.0.0.1:3015. The SDK always uses root paths on its server,
// and bg.js points it at this origin (the S3 launcher can't reach anything else), so these exact paths
// are proxied through unchanged. None of them is used by WebGFA itself.
const ROOKERY_PORT = Number(process.env.WEBGFA_ROOKERY_PORT) || 3015;
const ROOKERY_HOST = process.env.WEBGFA_ROOKERY_HOST || '127.0.0.1';

const PATHS = new Set([
  '/sdk/rookery.mjs',
  '/engine/selfplay-worker.js',
  '/engine/engine.mjs',
  '/engine/engine.wasm',
  '/api/session',
  '/api/model',
  '/api/upload',
]);

// Only these request headers are forwarded upstream; nothing identifying WebGFA or its cookies goes along.
const FORWARD = new Set(['authorization', 'content-type', 'accept', 'accept-encoding', 'range', 'if-none-match', 'if-modified-since']);

// This site's own session cookie. One that can't be decoded counts as no session.
function sessionCookie(req: FastifyRequest): string | undefined {
  const uid = /(?:^|;\s*)uid=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
  try { return uid && decodeURIComponent(uid); } catch { return undefined; }
}

// Reads the small JSON result of an accepted upload as it streams past, for the admin panel's stats.
// The WebGFA account comes from this site's own session cookie, which is never sent upstream.
function tapUpload(req: FastifyRequest, res: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  res.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size <= 65_536) chunks.push(chunk);
  });
  res.on('end', () => {
    if (size > 65_536 || /gzip|br|deflate/i.test(String(res.headers['content-encoding'] ?? ''))) return;
    try {
      const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const uid = sessionCookie(req);
      const user = uid && !uid.startsWith('GUEST-ACCOUNT-') ? users.getBySessionId(uid) : undefined;
      if (isTestAccount(user)) return;
      const account = user?.username;
      recordBatch(runnerId(req.headers.authorization), account ?? 'guest', result);
    } catch (error) {
      req.log.warn({ err: error }, 'Could not record a self-play upload');
    }
  });
}

export function registerSelfplay(app: FastifyInstance) {
  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    const path = req.url.split('?')[0];
    if (!PATHS.has(path)) return;
    // An admin took this account out of self-play (src/selfplay-optout.ts). Block uploads even before the next status check.
    const uid = sessionCookie(req);
    if (selfplayDisabled() || (uid && selfplayOptedOutSession(uid))) return reply.code(403).header('cache-control', 'no-store').send('Self-play is off for this account.');

    const headers: OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined && FORWARD.has(name)) headers[name] = value;
    }
    // Upload results are a few bytes of JSON; asking for them uncompressed lets tapUpload read them.
    if (path === '/api/upload') delete headers['accept-encoding'];
    // Rookery rate-limits new sessions per visitor IP and trusts X-Forwarded-For from loopback. Without it
    // every WebGFA visitor would look like 127.0.0.1 and share one limit. Cloudflare sets cf-connecting-ip.
    headers['x-forwarded-for'] = String(req.headers['cf-connecting-ip'] ?? req.ip);

    const sendBody = frameBody(req.raw, headers);

    reply.hijack();
    const upstream = httpRequest(
      { host: ROOKERY_HOST, port: ROOKERY_PORT, method: req.method, path: req.url, headers, timeout: 30_000 },
      res => {
        for (const [name, value] of Object.entries(res.headers)) if (value !== undefined) reply.raw.setHeader(name, value);
        // Rookery sends the engine uncompressed, and every visitor with self-play on downloads it.
        const out = path.startsWith('/api/') ? reply.raw : compressed(req.raw, res, reply.raw);
        reply.raw.writeHead(res.statusCode ?? 502);
        res.on('error', () => reply.raw.destroy());
        if (path === '/api/upload' && req.method === 'POST' && res.statusCode === 200) tapUpload(req, res);
        res.pipe(out);
      },
    );
    upstream.on('timeout', () => upstream.destroy(new Error('rookery upstream timed out')));
    upstream.on('error', () => {
      if (!reply.raw.headersSent) reply.raw.writeHead(502, { 'content-type': 'text/plain' }).end('Self-play backend is not reachable.');
      else reply.raw.destroy();
    });
    reply.raw.on('close', () => upstream.destroy());
    req.raw.on('error', () => upstream.destroy());
    sendBody(upstream);
  });
}
