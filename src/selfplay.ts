import { request as httpRequest, type OutgoingHttpHeaders } from 'node:http';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

// Background chess self-play (static/selfplay/bg.js) runs the Rookery engine in a worker and talks to the
// Rookery self-play server, which lives next to WebGFA on 127.0.0.1:3015. This proxies the few paths it
// needs so the browser only ever talks to WebGFA's own origin (which the S3 launcher can reach):
//   /selfplay/{selfplay-worker.js,engine.mjs,engine.wasm}  ->  Rookery /engine/*
//   /api/selfplay/{session,model,upload}                   ->  Rookery /api/*
// pool.js and bg.js next to those paths are ordinary static files.
const ROOKERY_PORT = Number(process.env.WEBGFA_ROOKERY_PORT) || 3015;
const ROOKERY_HOST = process.env.WEBGFA_ROOKERY_HOST || '127.0.0.1';

const ENGINE_FILES = new Set(['selfplay-worker.js', 'engine.mjs', 'engine.wasm']);
const API_PATHS = new Set(['session', 'model', 'upload']);

// Only these request headers are forwarded upstream; nothing identifying WebGFA or its cookies goes along.
const FORWARD = new Set(['authorization', 'content-type', 'content-length', 'accept', 'accept-encoding', 'range']);

function upstreamPath(path: string): string | null {
  const engine = /^\/selfplay\/([^/?#]+)$/.exec(path);
  if (engine && ENGINE_FILES.has(engine[1])) return `/engine/${engine[1]}`;
  const api = /^\/api\/selfplay\/([^/?#]+)$/.exec(path);
  if (api && API_PATHS.has(api[1])) return `/api/${api[1]}`;
  return null;
}

export function registerSelfplay(app: FastifyInstance) {
  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    const path = req.url.split('?')[0];
    const target = upstreamPath(path);
    if (!target) return;

    const headers: OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined && FORWARD.has(name)) headers[name] = value;
    }

    reply.hijack();
    const upstream = httpRequest(
      { host: ROOKERY_HOST, port: ROOKERY_PORT, method: req.method, path: target + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''), headers, timeout: 30_000 },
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
    if (req.method === 'GET' || req.method === 'HEAD') upstream.end();
    else req.raw.pipe(upstream);
  });
}
