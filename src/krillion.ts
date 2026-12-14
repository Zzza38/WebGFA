import { request as httpsRequest } from 'node:https';
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isTestPlayer, users } from './database.js';
import { LAUNCHER_ORIGIN } from './launcher.js';
import { playerKey } from './game-activity.js';
import { krillionRoute, observeKrillion } from './leaderboards/games/krillion.js';

// Krillion (https://krillion.io) refuses to be framed by other sites, so WebGFA serves it from its own
// origin under PREFIX. A scoped service worker sends the app's root-relative requests (/_next/..., /api/...)
// back under PREFIX, and a small script keeps in-app navigation inside it. Only krillion.io is ever contacted.
const UPSTREAM = 'krillion.io';
export const PREFIX = '/games/krillion/play';
const SW_PATH = `${PREFIX}/__webgfa-sw.js`;
// Krillion's cookies are renamed so they can't mix with WebGFA's (uid etc.) and are scoped to PREFIX.
const COOKIE_TAG = 'krl_';

const forwardHeaders = ['accept', 'accept-language', 'content-type', 'if-none-match', 'if-modified-since', 'range',
  'rsc', 'next-router-state-tree', 'next-router-prefetch', 'next-router-segment-prefetch', 'next-url', 'next-action',
  'next-hmr-refresh', 'x-nextjs-data'];
const dropResponseHeaders = new Set(['x-frame-options', 'content-security-policy', 'strict-transport-security',
  'content-length', 'content-encoding', 'transfer-encoding', 'connection', 'keep-alive', 'set-cookie', 'location', 'alt-svc',
  'report-to', 'nel']);

const serviceWorker = `// WebGFA: routes Krillion's root-relative requests through ${PREFIX}.
const P = ${JSON.stringify(PREFIX)};
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  let path;
  if (url.origin === location.origin) {
    if (url.pathname === P || url.pathname.startsWith(P + '/')) return;
    path = url.pathname;
  } else if (url.hostname === ${JSON.stringify(UPSTREAM)}) {
    path = url.pathname;
  } else {
    return;
  }
  const target = location.origin + P + path + url.search;
  const request = event.request;
  event.respondWith((async () => {
    const init = { method: request.method, headers: request.headers, credentials: 'same-origin', redirect: 'follow',
      cache: request.cache === 'only-if-cached' ? 'default' : request.cache, signal: request.signal };
    if (request.method !== 'GET' && request.method !== 'HEAD') init.body = await request.arrayBuffer();
    return fetch(target, init);
  })());
});
`;

// Puffer Party (multiplayer) can't work from WebGFA's origin: party.krillion.io only answers krillion.io, and
// joining needs a Cloudflare Turnstile check whose site key only runs on krillion.io. Its links are hidden
// and its pages answer with a short explanation instead of a lobby that never connects.
const partyPaths = ['/party', `${PREFIX}/party`];
const hidePartyCss = partyPaths.map(p => `a[href="${p}"],a[href^="${p}?"],a[href^="${p}/"]`).join(',') + '{display:none!important}';

const bootstrap = `<style>${hidePartyCss}</style><script>(() => {
  const P = ${JSON.stringify(PREFIX)};
  // The launcher routes Krillion itself. The site's general offline worker does not.
  const controller = navigator.serviceWorker?.controller;
  const worker = controller && new URL(controller.scriptURL);
  // A direct visit can register the bucket worker without the launcher's query string.
  // The main WebGFA origin also uses /sw.js, but that one only handles offline caching.
  const launcher = worker && worker.origin === ${JSON.stringify(LAUNCHER_ORIGIN)} &&
    worker.pathname === '/sw.js' && !worker.searchParams.has('scramjet');
  const routed = launcher || worker?.pathname === P + '/__webgfa-sw.js';
  if ('serviceWorker' in navigator && !routed) {
    // The app's own chunk loader uses root paths, so let the service worker take over before it starts.
    window.stop();
    navigator.serviceWorker.register(P + '/__webgfa-sw.js', { scope: P + '/' })
      // serviceWorker.ready can already be resolved for the root offline worker.
      .then(registration => new Promise((resolve, reject) => {
        const target = registration.active || registration.waiting || registration.installing;
        if (!target) return reject(new Error('No registered worker was found.'));
        const check = () => {
          if (target.state === 'activated') resolve();
          if (target.state === 'redundant') reject(new Error('The worker stopped before activation.'));
        };
        target.addEventListener('statechange', check);
        check();
      }))
      .then(() => location.reload(), error => {
        document.documentElement.innerHTML = '<body style="margin:0;display:grid;place-items:center;height:100vh;background:#04121f;color:#cfe8ff;font:16px system-ui;text-align:center;padding:16px;box-sizing:border-box"><main><p>Krillion could not start its service worker.</p><p id="worker-error"></p><button type="button">Try again</button></main></body>';
        document.getElementById('worker-error').textContent = String(error);
        document.querySelector('button').onclick = () => location.reload();
      });
    return;
  }
  const fix = value => {
    if (value == null) return value;
    const url = new URL(String(value), location.href);
    if (url.origin === location.origin && url.pathname !== P && !url.pathname.startsWith(P + '/')) url.pathname = P + url.pathname;
    return url.href;
  };
  for (const name of ['pushState', 'replaceState']) {
    const original = history[name];
    history[name] = function (state, title, url) { return original.call(this, state, title, fix(url)); };
  }
})();</script>`;

const partyNotice = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Puffer Party</title><style>html,body{margin:0;height:100%;background:#04121f;color:#cfe8ff;font:16px/1.5 system-ui,sans-serif}
main{min-height:100%;display:grid;place-content:center;text-align:center;padding:16px;box-sizing:border-box;max-width:520px;margin:auto}
h1{font-size:22px;margin:0 0 8px}a{color:#5fd4ff}</style></head><body><main>
<h1>Puffer Party isn't available here</h1>
<p>Krillion's multiplayer only works on krillion.io itself. The daily dive, Unlimited, Archive and Themed packs all work.</p>
<p><a href="${PREFIX}/" target="_self">Back to the daily dive</a></p>
</main></body></html>`;

function isPartyPath(path: string) {
  const bare = path.split('?')[0];
  return bare === '/party' || bare.startsWith('/party/');
}

function upstreamPath(url: string) {
  const rest = url.slice(PREFIX.length);
  return rest === '' || rest.startsWith('?') ? '/' + rest : rest;
}

function toPrefixed(location: string) {
  try {
    const url = new URL(location, `https://${UPSTREAM}`);
    if (url.hostname !== UPSTREAM) return location;
    return PREFIX + url.pathname + url.search + url.hash;
  } catch {
    return location;
  }
}

function krillionCookies(header: string | undefined) {
  return (header ?? '').split(';').map(part => part.trim())
    .filter(part => part.startsWith(COOKIE_TAG))
    .map(part => part.slice(COOKIE_TAG.length))
    .join('; ');
}

function rewriteSetCookie(cookie: string) {
  const [pair, ...attrs] = cookie.split(';');
  const kept = attrs.map(attr => attr.trim()).filter(attr => !/^(domain|path|samesite|secure)\b/i.test(attr));
  return [COOKIE_TAG + pair.trim(), `Path=${PREFIX}/`, 'SameSite=None', 'Secure', ...kept].join('; ');
}

function rewriteHtml(html: string) {
  // Scripts and styles keep their /_next/... URLs: the bundler identifies chunks by those paths, and the
  // service worker (in control after the first-load reload) routes them here. Only plain links need the prefix,
  // because full-page navigations to paths outside PREFIX would leave the service worker's scope.
  const prefixed = html.replace(/(<a\b[^>]*?\shref=["'])(?:https:\/\/krillion\.io)?\/(?!\/)/gi, `$1${PREFIX}/`);
  return /<head[^>]*>/i.test(prefixed) ? prefixed.replace(/<head[^>]*>/i, match => match + bootstrap) : bootstrap + prefixed;
}

// Leaderboards: the answers Krillion judges and the games it records pass through here, so the server notes
// them for the player who sent them (src/leaderboards/games/krillion.ts). It only listens: the request and
// response bytes flow through untouched and unbuffered, and only small JSON bodies on result routes are kept.
const WATCH_REQUEST_BYTES = 16 * 1024;
const WATCH_RESPONSE_BYTES = 64 * 1024;

function watchedPlayer(cookieHeader: string | undefined): string | null {
  const match = /(?:^|;\s*)uid=([^;]+)/.exec(cookieHeader ?? '');
  if (!match) return null;
  let session: string;
  try { session = decodeURIComponent(match[1]); } catch { return null; }
  if (session.startsWith('GUEST-ACCOUNT-')) return playerKey(undefined, session);
  const user = users.getBySessionId(session);
  if (!user) return null;
  const player = playerKey(user.username, session);
  // Test accounts are never recorded, same as analytics.
  return isTestPlayer(player) ? null : player;
}

function teeBody(stream: NodeJS.ReadableStream, limit: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  stream.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size <= limit) chunks.push(chunk);
  });
  return () => size <= limit ? Buffer.concat(chunks).toString('utf8') : null;
}

export function registerKrillion(app: FastifyInstance) {
  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.url !== PREFIX && !req.url.startsWith(PREFIX + '/') && !req.url.startsWith(PREFIX + '?')) return;
    if (req.url.split('?')[0] === SW_PATH) {
      return reply.header('Content-Type', 'text/javascript').header('Cache-Control', 'no-cache')
        .header('Service-Worker-Allowed', PREFIX + '/').send(serviceWorker);
    }
    const path = upstreamPath(req.url);
    if (!path.startsWith('/') || path.startsWith('//')) return reply.code(400).send('Bad path');
    if (isPartyPath(path)) {
      // An in-app (RSC) request gets HTML back, so Next falls back to a full page load of this notice.
      return reply.header('Content-Type', 'text/html; charset=utf-8').header('Cache-Control', 'no-cache').send(partyNotice);
    }

    const headers: OutgoingHttpHeaders = {
      host: UPSTREAM,
      'user-agent': req.headers['user-agent'] ?? 'Mozilla/5.0',
      'accept-encoding': 'identity',
    };
    for (const name of forwardHeaders) if (req.headers[name] !== undefined) headers[name] = req.headers[name];
    // The launcher omits Accept on navigation. Only reuse upstream validators for Next assets,
    // since a 304 for a page would keep an older copy of our injected startup code.
    if (!path.startsWith('/_next/') || req.headers.accept?.includes('text/html')) {
      delete headers['if-none-match'];
      delete headers['if-modified-since'];
    }
    const cookies = krillionCookies(req.headers.cookie);
    if (cookies) headers.cookie = cookies;
    if (req.headers.origin) headers.origin = `https://${UPSTREAM}`;
    if (req.headers.referer) headers.referer = `https://${UPSTREAM}/`;

    let watch: { player: string; body: () => string | null } | null = null;
    if (req.method === 'POST' && krillionRoute(path)) {
      try {
        const player = watchedPlayer(req.headers.cookie);
        if (player) watch = { player, body: () => null };
      } catch { /* never let leaderboard bookkeeping get in Krillion's way */ }
    }

    reply.hijack();
    const upstream = httpsRequest({ hostname: UPSTREAM, port: 443, method: req.method, path, headers, timeout: 20_000 }, res => {
      const out: Record<string, string | string[]> = {};
      for (const [name, value] of Object.entries(res.headers as IncomingHttpHeaders)) {
        if (value !== undefined && !dropResponseHeaders.has(name)) out[name] = value;
      }
      if (res.headers.location) out.location = toPrefixed(res.headers.location);
      const setCookie = res.headers['set-cookie'];
      if (setCookie?.length) out['set-cookie'] = setCookie.map(rewriteSetCookie);
      const isHtml = String(res.headers['content-type'] ?? '').includes('text/html');
      if (!isHtml) {
        reply.raw.writeHead(res.statusCode ?? 502, out);
        res.pipe(reply.raw);
        res.on('error', () => reply.raw.destroy());
        if (watch && res.statusCode === 200 && String(res.headers['content-type'] ?? '').includes('json')) {
          const seen = watch;
          const response = teeBody(res, WATCH_RESPONSE_BYTES);
          res.on('end', () => setImmediate(() => {
            const { player } = seen;
            const sent = seen.body();
            const received = response();
            if (sent !== null && received !== null) observeKrillion(player, path, sent, 200, received);
          }));
        }
        return;
      }
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', () => reply.raw.destroy());
      res.on('end', () => {
        const body = Buffer.from(rewriteHtml(Buffer.concat(chunks).toString('utf8')));
        delete out.etag;
        delete out['last-modified'];
        out['content-length'] = String(body.length);
        out['cache-control'] = 'no-cache';
        reply.raw.writeHead(res.statusCode ?? 502, out);
        reply.raw.end(body);
      });
    });
    upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
    upstream.on('error', () => {
      if (!reply.raw.headersSent) reply.raw.writeHead(502, { 'content-type': 'text/plain' }).end('Krillion is not reachable right now.');
      else reply.raw.destroy();
    });
    reply.raw.on('close', () => upstream.destroy());
    if (req.method === 'GET' || req.method === 'HEAD') upstream.end();
    else {
      req.raw.pipe(upstream);
      if (watch) watch.body = teeBody(req.raw, WATCH_REQUEST_BYTES);
    }
    return reply;
  });
}
