import { createHash } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isTestPlayer, users } from './database.js';
import { LAUNCHER_ORIGIN } from './launcher.js';
import { playerKey } from './game-activity.js';
import { frameBody } from './proxy-request.js';

// Some web games (Krillion, Unkrillion) refuse to be framed by other sites, so WebGFA serves each one from its
// own origin under a prefix such as /games/krillion/play. A scoped service worker sends the app's root-relative
// requests (/_next/..., /assets/..., /api/...) back under the prefix, and a small script keeps in-app navigation
// and links inside it. Only the game's own host is ever contacted. src/krillion.ts and src/unkrillion.ts hold
// the per-game settings. The S3 launcher's worker (static/assets/sw/launcher.js) does the service worker's job
// there, and keeps its own list of these prefixes.

export interface ProxiedGameOptions {
  /** Shown in error pages, e.g. "Krillion". */
  name: string;
  /** The only host ever contacted, e.g. "krillion.io". */
  upstream: string;
  prefix: string;
  /** The game's cookies are renamed with this tag so they can't mix with WebGFA's (uid etc.) and are scoped to the prefix. */
  cookieTag: string;
  /** Page background while the worker starts or fails. */
  background: string;
  /** Request headers passed on besides the basic ones (e.g. Next.js router headers). */
  forwardHeaders?: string[];
  /** Upstream paths whose cache validators are passed on: hashed build files that never change. */
  assetPrefix: string;
  /**
   * Upstream paths that can't work from WebGFA's origin. Their links are hidden and the pages answer with
   * `notice` (the inside of the page's <main>) instead.
   */
  hidden?: { paths: string[]; notice: string };
  /** Links to sibling games WebGFA also serves ("unkrillion.io" -> "/games/unkrillion/") open WebGFA's page instead. */
  siblings?: Record<string, string>;
  /** Rewrites a JavaScript file's text, for apps that read location.pathname directly. */
  rewriteScript?: (path: string, text: string) => string;
  /** Hosts whose scripts never load, such as an ad network. The game sees a failed download, as under an ad blocker. */
  blockedHosts?: string[];
  /** How long a call under /api/ may go without an answer, when the game itself waits longer than IDLE_MS. */
  apiTimeout?: number;
  /** Results the server can see: which calls to watch and what to do with the JSON request (empty for GET) and response. */
  watch?: {
    route: (path: string, method: string) => unknown;
    observe: (player: string, path: string, sent: string, status: number, received: string) => void;
  };
}

const baseForwardHeaders = ['accept', 'accept-language', 'content-type', 'if-none-match', 'if-modified-since', 'range'];
const dropResponseHeaders = new Set(['x-frame-options', 'content-security-policy', 'strict-transport-security',
  'content-length', 'content-encoding', 'transfer-encoding', 'connection', 'keep-alive', 'set-cookie', 'location', 'alt-svc',
  'report-to', 'nel']);

// The results a watched route sends and gets back are small JSON bodies. Bigger ones are ignored.
const WATCH_REQUEST_BYTES = 16 * 1024;
const WATCH_RESPONSE_BYTES = 64 * 1024;
// Rewritten scripts are buffered. Anything larger passes through unchanged.
const REWRITE_BYTES = 8 * 1024 * 1024;

const IDLE_MS = 20_000;

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function serviceWorker(prefix: string, upstream: string, name: string) {
  return `// WebGFA: routes ${name}'s root-relative requests through ${prefix}.
const P = ${JSON.stringify(prefix)};
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  let path;
  if (url.origin === location.origin) {
    if (url.pathname === P || url.pathname.startsWith(P + '/')) return;
    path = url.pathname;
  } else if (url.hostname === ${JSON.stringify(upstream)}) {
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
}

function bootstrap(options: ProxiedGameOptions, swPath: string) {
  const { prefix: P, upstream, name, background } = options;
  const hidden = options.hidden?.paths ?? [];
  const hideCss = hidden.length
    ? `<style>${hidden.flatMap(path => [path, P + path]).map(p => `a[href="${p}"],a[href^="${p}?"],a[href^="${p}/"]`).join(',')}{display:none!important}</style>`
    : '';
  return `${hideCss}<script>(() => {
  const P = ${JSON.stringify(P)};
  // The launcher routes the game itself. The site's general offline worker does not.
  const controller = navigator.serviceWorker?.controller;
  const worker = controller && new URL(controller.scriptURL);
  // A direct visit can register the bucket worker without the launcher's query string.
  // The main WebGFA origin also uses /sw.js, but that one only handles offline caching.
  const launcher = worker && worker.origin === ${JSON.stringify(LAUNCHER_ORIGIN)} &&
    worker.pathname === '/sw.js' && !worker.searchParams.has('scramjet');
  const routed = launcher || worker?.pathname === ${JSON.stringify(swPath)};
  if ('serviceWorker' in navigator && !routed) {
    // The app's own module and chunk loading uses root paths, so let the service worker take over before it starts.
    window.stop();
    navigator.serviceWorker.register(${JSON.stringify(swPath)}, { scope: P + '/' })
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
        document.documentElement.innerHTML = '<body style="margin:0;display:grid;place-items:center;height:100vh;background:${background};color:#cfe8ff;font:16px system-ui;text-align:center;padding:16px;box-sizing:border-box"><main><p>${name} could not start its service worker.</p><p id="worker-error"></p><button type="button">Try again</button></main></body>';
        document.getElementById('worker-error').textContent = String(error);
        document.querySelector('button').onclick = () => location.reload();
      });
    return;
  }
  const blockedHosts = ${JSON.stringify(options.blockedHosts ?? [])};
  if (blockedHosts.length) {
    // This data: address can't be decoded, so it fires "error" without a request.
    const allowed = value => {
      try { return blockedHosts.includes(new URL(value, location.href).hostname) ? 'data:text/javascript;base64,%25' : value; }
      catch { return value; }
    };
    const src = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, 'src');
    Object.defineProperty(HTMLScriptElement.prototype, 'src', { ...src, set(value) { src.set.call(this, allowed(value)); } });
    const setAttribute = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (name, value) {
      // Links too: the app preloads a script before it adds it.
      const loads = (this instanceof HTMLScriptElement || this instanceof HTMLLinkElement) && /^(?:src|href)$/i.test(name);
      return setAttribute.call(this, name, loads ? allowed(value) : value);
    };
  }
  const inside = path => path === P || path.startsWith(P + '/');
  const fix = value => {
    if (value == null) return value;
    const url = new URL(String(value), location.href);
    if (url.origin === location.origin && !inside(url.pathname)) url.pathname = P + url.pathname;
    return url.href;
  };
  for (const name of ['pushState', 'replaceState']) {
    const original = history[name];
    history[name] = function (state, title, url) { return original.call(this, state, title, fix(url)); };
  }
  // Plain links the app renders (not just the ones in the first HTML) stay inside the prefix, and links to
  // the game's own site or a sibling game WebGFA also serves open WebGFA's copy.
  const siblings = ${JSON.stringify(options.siblings ?? {})};
  const followLink = event => {
    const link = event.target instanceof Element && event.target.closest('a[href]');
    if (!link) return;
    let url;
    try { url = new URL(link.href, location.href); } catch { return; }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return;
    if (url.origin === location.origin) {
      if (!inside(url.pathname)) link.href = fix(url.href);
    } else if (url.hostname === ${JSON.stringify(upstream)} || url.hostname === 'www.' + ${JSON.stringify(upstream)}) {
      link.href = location.origin + P + url.pathname + url.search + url.hash;
      link.target = '_self';
    } else if (Object.hasOwn(siblings, url.hostname.replace(/^www\\./, ''))) {
      // The sibling's WebGFA page replaces this game's page, so the toolbar and play time follow it.
      link.href = location.origin + siblings[url.hostname.replace(/^www\\./, '')];
      link.target = '_parent';
      link.removeAttribute('rel');
    }
  };
  addEventListener('click', followLink, true);
  addEventListener('auxclick', followLink, true);
})();</script>`;
}

function noticePage(options: ProxiedGameOptions, notice: string) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${options.name}</title><style>html,body{margin:0;height:100%;background:${options.background};color:#cfe8ff;font:16px/1.5 system-ui,sans-serif}
main{min-height:100%;display:grid;place-content:center;text-align:center;padding:16px;box-sizing:border-box;max-width:520px;margin:auto}
h1{font-size:22px;margin:0 0 8px}a{color:#5fd4ff}</style></head><body><main>
${notice}
</main></body></html>`;
}

/** Which WebGFA player sent a request: the account behind the uid cookie, or the guest. Test accounts are never recorded. */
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

export function registerProxiedGame(app: FastifyInstance, options: ProxiedGameOptions) {
  const { upstream: UPSTREAM, prefix: PREFIX, cookieTag: COOKIE_TAG } = options;
  const SW_PATH = `${PREFIX}/__webgfa-sw.js`;
  const forwardHeaders = [...baseForwardHeaders, ...(options.forwardHeaders ?? [])];
  const workerScript = serviceWorker(PREFIX, UPSTREAM, options.name);
  const startup = bootstrap(options, SW_PATH);
  const hiddenNotice = options.hidden ? noticePage(options, options.hidden.notice) : '';
  const hostPattern = escapeRegExp(UPSTREAM);
  const linkPattern = new RegExp(`(<a\\b[^>]*?\\shref=["'])(?:https://(?:www\\.)?${hostPattern})?/(?!/)`, 'gi');

  const isHidden = (path: string) => {
    const bare = path.split('?')[0];
    return (options.hidden?.paths ?? []).some(hidden => bare === hidden || bare.startsWith(hidden + '/'));
  };

  const upstreamPath = (url: string) => {
    const rest = url.slice(PREFIX.length);
    return rest === '' || rest.startsWith('?') ? '/' + rest : rest;
  };

  const toPrefixed = (location: string) => {
    try {
      const url = new URL(location, `https://${UPSTREAM}`);
      if (url.hostname !== UPSTREAM) return location;
      return PREFIX + url.pathname + url.search + url.hash;
    } catch {
      return location;
    }
  };

  const gameCookies = (header: string | undefined) => (header ?? '').split(';').map(part => part.trim())
    .filter(part => part.startsWith(COOKIE_TAG))
    .map(part => part.slice(COOKIE_TAG.length))
    .join('; ');

  const rewriteSetCookie = (cookie: string) => {
    const [pair, ...attrs] = cookie.split(';');
    const kept = attrs.map(attr => attr.trim()).filter(attr => !/^(domain|path|samesite|secure)\b/i.test(attr));
    return [COOKIE_TAG + pair.trim(), `Path=${PREFIX}/`, 'SameSite=None', 'Secure', ...kept].join('; ');
  };

  const rewriteHtml = (html: string) => {
    // Scripts and styles keep their root URLs (/_next/..., /assets/...): bundlers identify chunks by those paths,
    // and the service worker (in control after the first-load reload) routes them here. Only plain links need the
    // prefix, because full-page navigations to paths outside PREFIX would leave the service worker's scope.
    const prefixed = html.replace(linkPattern, `$1${PREFIX}/`);
    return /<head[^>]*>/i.test(prefixed) ? prefixed.replace(/<head[^>]*>/i, match => match + startup) : startup + prefixed;
  };

  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.url !== PREFIX && !req.url.startsWith(PREFIX + '/') && !req.url.startsWith(PREFIX + '?')) return;
    // The service worker's scope is the prefix with a slash. Without it the page would register the worker and reload forever.
    if ((req.method === 'GET' || req.method === 'HEAD') && !req.url.startsWith(PREFIX + '/')) {
      return reply.redirect(PREFIX + '/' + req.url.slice(PREFIX.length));
    }
    if (req.url.split('?')[0] === SW_PATH) {
      return reply.header('Content-Type', 'text/javascript').header('Cache-Control', 'no-cache')
        .header('Service-Worker-Allowed', PREFIX + '/').send(workerScript);
    }
    const path = upstreamPath(req.url);
    if (!path.startsWith('/') || path.startsWith('//')) return reply.code(400).send('Bad path');
    if (isHidden(path)) {
      // An in-app (RSC) request gets HTML back, so Next falls back to a full page load of this notice.
      return reply.header('Content-Type', 'text/html; charset=utf-8').header('Cache-Control', 'no-cache').send(hiddenNotice);
    }

    const headers: OutgoingHttpHeaders = {
      host: UPSTREAM,
      'user-agent': req.headers['user-agent'] ?? 'Mozilla/5.0',
      'accept-encoding': 'identity',
    };
    for (const name of forwardHeaders) if (req.headers[name] !== undefined) headers[name] = req.headers[name];
    // The launcher omits Accept on navigation. Only reuse upstream validators for build assets that are passed
    // through unchanged, since a 304 for a page would keep an older copy of the injected startup code.
    const rewritable = Boolean(options.rewriteScript) && /\.m?js$/i.test(path.split('?')[0]);
    if (!path.startsWith(options.assetPrefix) || rewritable || req.headers.accept?.includes('text/html')) {
      delete headers['if-none-match'];
      delete headers['if-modified-since'];
    }
    const cookies = gameCookies(req.headers.cookie);
    if (cookies) headers.cookie = cookies;
    if (req.headers.origin) headers.origin = `https://${UPSTREAM}`;
    if (req.headers.referer) headers.referer = `https://${UPSTREAM}/`;

    let watch: { player: string; body: () => string | null } | null = null;
    if ((req.method === 'POST' || req.method === 'GET') && options.watch?.route(path, req.method)) {
      try {
        const player = watchedPlayer(req.headers.cookie);
        if (player) watch = { player, body: req.method === 'GET' ? () => '' : () => null };
      } catch { /* never let leaderboard bookkeeping get in the game's way */ }
    }

    const sendBody = frameBody(req.raw, headers);
    const timeout = path.startsWith('/api/') ? options.apiTimeout ?? IDLE_MS : IDLE_MS;

    reply.hijack();
    const upstreamRequest = httpsRequest({ hostname: UPSTREAM, port: 443, method: req.method, path, headers, timeout }, res => {
      const out: Record<string, string | string[]> = {};
      for (const [name, value] of Object.entries(res.headers as IncomingHttpHeaders)) {
        if (value !== undefined && !dropResponseHeaders.has(name)) out[name] = value;
      }
      if (res.headers.location) out.location = toPrefixed(res.headers.location);
      const setCookie = res.headers['set-cookie'];
      if (setCookie?.length) out['set-cookie'] = setCookie.map(rewriteSetCookie);
      const type = String(res.headers['content-type'] ?? '');
      const isHtml = type.includes('text/html');
      const isScript = rewritable && res.statusCode === 200 && /javascript|ecmascript/i.test(type)
        && Number(res.headers['content-length'] ?? 0) <= REWRITE_BYTES;
      if (!isHtml && !isScript) {
        reply.raw.writeHead(res.statusCode ?? 502, out);
        res.pipe(reply.raw);
        res.on('error', () => reply.raw.destroy());
        if (watch && res.statusCode === 200 && type.includes('json')) {
          const seen = watch;
          const response = teeBody(res, WATCH_RESPONSE_BYTES);
          res.on('end', () => setImmediate(() => {
            const sent = seen.body();
            const received = response();
            if (sent !== null && received !== null) options.watch!.observe(seen.player, path, sent, 200, received);
          }));
        }
        return;
      }
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', () => reply.raw.destroy());
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const body = Buffer.from(isHtml ? rewriteHtml(text) : options.rewriteScript!(path, text));
        delete out.etag;
        delete out['last-modified'];
        out['content-length'] = String(body.length);
        // Pages always carry the current startup code. Rewritten build files keep hashed names upstream, so
        // they can be cached, but not for long, in case the rewrite itself changes.
        out['cache-control'] = isHtml ? 'no-cache' : 'public, max-age=3600';
        // The tag is for the rewritten text, so a changed rewrite still reaches players within the hour.
        if (isScript && req.method === 'GET') {
          const tag = `"${createHash('sha1').update(body).digest('base64url')}"`;
          out.etag = 'W/' + tag;
          const known = String(req.headers['if-none-match'] ?? '').split(',').map(value => value.trim().replace(/^W\//, ''));
          if (known.includes(tag) || known.includes('*')) {
            delete out['content-length'];
            reply.raw.writeHead(304, out).end();
            return;
          }
        }
        reply.raw.writeHead(res.statusCode ?? 502, out);
        reply.raw.end(body);
      });
    });
    upstreamRequest.on('timeout', () => upstreamRequest.destroy(new Error('timeout')));
    upstreamRequest.on('error', () => {
      if (!reply.raw.headersSent) reply.raw.writeHead(502, { 'content-type': 'text/plain' }).end(`${options.name} is not reachable right now.`);
      else reply.raw.destroy();
    });
    reply.raw.on('close', () => upstreamRequest.destroy());
    sendBody(upstreamRequest);
    if (watch && req.method === 'POST') watch.body = teeBody(req.raw, WATCH_REQUEST_BYTES);
    return reply;
  });
}
