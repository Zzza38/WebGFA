import { request as httpRequest, type OutgoingHttpHeaders } from 'node:http';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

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
const FORWARD = new Set(['authorization', 'content-type', 'content-length', 'accept', 'accept-encoding', 'range']);

export function registerSelfplay(app: FastifyInstance) {
  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    const path = req.url.split('?')[0];
    if (!PATHS.has(path)) return;

    const headers: OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined && FORWARD.has(name)) headers[name] = value;
    }
    // Rookery rate-limits new sessions per visitor IP and trusts X-Forwarded-For from loopback. Without it
    // every WebGFA visitor would look like 127.0.0.1 and share one limit. Cloudflare sets cf-connecting-ip.
    headers['x-forwarded-for'] = String(req.headers['cf-connecting-ip'] ?? req.ip);

    reply.hijack();
    const upstream = httpRequest(
      { host: ROOKERY_HOST, port: ROOKERY_PORT, method: req.method, path: req.url, headers, timeout: 30_000 },
      res => {
        reply.raw.writeHead(res.statusCode ?? 502, res.headers);
        res.on('error', () => reply.raw.destroy());
        res.pipe(reply.raw);
      },
    );
    upstream.on('timeout', () => upstream.destroy(new Error('rookery upstream timed out')));
    upstream.on('error', () => {
      if (!reply.raw.headersSent) reply.raw.writeHead(502, { 'content-type': 'text/plain' }).end('Self-play backend is not reachable.');
      else reply.raw.destroy();
    });
    reply.raw.on('close', () => upstream.destroy());
    req.raw.on('error', () => upstream.destroy());
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') upstream.end();
    else req.raw.pipe(upstream);
  });
}
