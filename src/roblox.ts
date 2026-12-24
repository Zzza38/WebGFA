import { appendFileSync } from 'node:fs';
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect as tlsConnect } from 'node:tls';
import type { Duplex } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { users } from './database.js';
import { frameBody, recheckAccess } from './proxy-request.js';

export const ROBLOX_PREFIX = '/games/roblox/play';
const DEFAULT_HOST = 'www.roblox.com';
const SERVICE_WORKER_PATH = `${ROBLOX_PREFIX}/__webgfa-sw.js`;
const BOOTSTRAP_PATH = `${ROBLOX_PREFIX}/__webgfa-bootstrap.js`;
const READY_PARAM = '__webgfa_roblox_ready';
const COOKIE_PREFIX = 'rblx1_';
const ALLOWED_SUFFIXES = [
  'roblox.com', 'rbxcdn.com', 'robloxlabs.com', 'rblx.org', 'rblx.co', 'rbx.com', 'roblox.cn',
  'roblox.net', 'rbxinfra.com', 'robloxapp.vnggames.com', 'roblox-poc.global.ssl.fastly.net',
  'arkoselabs.com', 'funcaptcha.com', 'kaptcha.com', 'px-cloud.net', 'px-cdn.net', 'px-client.net',
  'perimeterx.net',
] as const;
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'host', 'cookie', 'content-length',
]);
const DROPPED_RESPONSE_HEADERS = new Set([
  'x-frame-options', 'content-length', 'content-encoding', 'transfer-encoding', 'connection',
  'keep-alive', 'set-cookie', 'location', 'alt-svc', 'report-to', 'nel',
]);
const DROPPED_REQUEST_HEADERS = new Set([
  ...HOP_BY_HOP, 'accept-encoding', 'host', 'cookie', 'content-length', 'forwarded',
  'true-client-ip', 'x-client-ip', 'x-cluster-client-ip', 'x-forwarded-for', 'x-forwarded-host',
  'x-forwarded-proto', 'x-real-ip', 'x-webgfa-roblox-host', 'uid',
  'cf-connecting-ip', 'cf-pseudo-ipv4',
]);

interface UpstreamRoute {
  host: string;
  path: string;
}

/** Everything the proxy answers: the prefix itself and any path below it. */
export function isRobloxProxyUrl(url: string): boolean {
  return url === ROBLOX_PREFIX || url.startsWith(`${ROBLOX_PREFIX}/`);
}

function isAllowedHost(host: string): boolean {
  const lower = host.toLowerCase().replace(/\.$/, '');
  return ALLOWED_SUFFIXES.some(suffix => lower === suffix || lower.endsWith(`.${suffix}`)) &&
    /^[a-z0-9.-]+$/.test(lower) && !lower.includes('..');
}

function stripReadyParam(url: string): string {
  // Everything else in the address stays exactly as the page wrote it, because a signed URL covers the raw query.
  if (!url.includes(READY_PARAM)) return url;
  const at = url.indexOf('?');
  if (at === -1) return url;
  const query = url.slice(at + 1).split('&').filter(part => part.split('=')[0] !== READY_PARAM).join('&');
  return url.slice(0, at) + (query ? '?' + query : '');
}

function routeFromUrl(url: string): UpstreamRoute | null {
  if (url === ROBLOX_PREFIX || url === `${ROBLOX_PREFIX}/`) return null;
  if (!url.startsWith(`${ROBLOX_PREFIX}/`)) return null;
  const raw = url.slice(ROBLOX_PREFIX.length + 1);
  const queryAt = raw.indexOf('?');
  const pathAt = raw.indexOf('/');
  const hostEnd = pathAt === -1 || (queryAt !== -1 && queryAt < pathAt) ? (queryAt === -1 ? raw.length : queryAt) : pathAt;
  let host: string;
  try {
    host = decodeURIComponent(raw.slice(0, hostEnd)).toLowerCase();
  } catch {
    return null;
  }
  if (!isAllowedHost(host)) return null;
  if (pathAt === -1) return { host, path: '/' + (queryAt === -1 ? '' : raw.slice(queryAt)) };
  return { host, path: raw.slice(pathAt) };
}

function isAdminSession(session: string | undefined): boolean {
  if (!session || session.startsWith('GUEST-ACCOUNT-')) return false;
  return Boolean(users.getBySessionId(session)?.permissions?.split(',').some(role => role.trim().toLowerCase() === 'admin'));
}

function cookieSession(header: string | undefined): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const [name, ...value] = part.trim().split('=');
    if (name === 'uid') {
      const raw = value.join('=');
      try { return decodeURIComponent(raw); } catch { return raw; }
    }
  }
  return undefined;
}

function deny(reply: FastifyReply) {
  return reply.code(403).header('Cache-Control', 'private, no-store').type('text/html')
    .send('<!doctype html><title>Admins only</title><p>Roblox Web Play through WebGFA is only available to admins. <a href="/login/">Log in</a></p>');
}

function cookiePath(path: string): string {
  if (!path.startsWith('/')) return '/';
  const end = path.lastIndexOf('/');
  if (end <= 0) return '/';
  return path.slice(0, end) || '/';
}

function cookieDomainMatches(domain: string, host: string): boolean {
  const clean = domain.replace(/^\./, '').toLowerCase();
  return host === clean || host.endsWith(`.${clean}`);
}

function cookiePathMatches(cookie: string, requestPath: string): boolean {
  if (cookie === '/') return true;
  if (!requestPath.startsWith(cookie)) return false;
  return cookie.endsWith('/') || requestPath[cookie.length] === '/';
}

interface TaggedCookie {
  domain: string;
  name: string;
  path: string;
}

function encodeCookieKey(cookie: TaggedCookie): string {
  return COOKIE_PREFIX + Buffer.from(JSON.stringify([cookie.domain, cookie.name, cookie.path])).toString('base64url');
}

function decodeCookieKey(name: string): TaggedCookie | null {
  if (!name.startsWith(COOKIE_PREFIX)) return null;
  try {
    const value = JSON.parse(Buffer.from(name.slice(COOKIE_PREFIX.length), 'base64url').toString('utf8'));
    if (!Array.isArray(value) || value.length !== 3 || value.some(item => typeof item !== 'string')) return null;
    const [domain, cookieName, path] = value as string[];
    return isAllowedHost(domain) && cookieName && path.startsWith('/') ? { domain, name: cookieName, path } : null;
  } catch {
    return null;
  }
}

function upstreamCookies(header: string | undefined, route: UpstreamRoute): string | undefined {
  const kept: string[] = [];
  for (const part of (header ?? '').split(';')) {
    const trimmed = part.trim();
    const equals = trimmed.indexOf('=');
    if (equals < 1) continue;
    const key = decodeCookieKey(trimmed.slice(0, equals));
    if (!key || !cookieDomainMatches(key.domain, route.host) || !cookiePathMatches(key.path, route.path.split('?')[0])) continue;
    kept.push(`${key.name}=${trimmed.slice(equals + 1)}`);
  }
  return kept.length ? kept.join('; ') : undefined;
}

function rewriteSetCookie(value: string, route: UpstreamRoute): string | undefined {
  const [pair, ...rawAttributes] = value.split(';');
  const equals = pair.indexOf('=');
  if (equals < 1) return undefined;
  const name = pair.slice(0, equals).trim();
  const valuePart = pair.slice(equals + 1).trim();
  let domain = route.host;
  let path = cookiePath(route.path.split('?')[0]);
  const attributes: string[] = [];
  for (const raw of rawAttributes) {
    const attribute = raw.trim();
    if (!attribute) continue;
    const split = attribute.indexOf('=');
    const key = (split === -1 ? attribute : attribute.slice(0, split)).trim().toLowerCase();
    const attributeValue = split === -1 ? '' : attribute.slice(split + 1).trim();
    if (key === 'domain') {
      domain = attributeValue.replace(/^\./, '').toLowerCase();
      if (!isAllowedHost(domain)) return undefined;
    } else if (key === 'path') {
      path = attributeValue.startsWith('/') ? attributeValue : '/';
    } else if (key !== 'samesite' && key !== 'secure') {
      attributes.push(attribute);
    }
  }
  const taggedName = encodeCookieKey({ domain, name, path });
  return [taggedName + '=' + valuePart, `Path=${ROBLOX_PREFIX}/`, 'SameSite=None', 'Secure', ...attributes].join('; ');
}

function upstreamReferer(value: string | undefined, route: UpstreamRoute): string | undefined {
  if (!value) return undefined;
  try {
    const parsed = new URL(value);
    const mapped = routeFromUrl(parsed.pathname + parsed.search);
    if (parsed.origin === 'null') return undefined;
    if (mapped) return `https://${mapped.host}${mapped.path}`;
  } catch {
    // Fall through to an origin-only referer.
  }
  return `https://${route.host}/`;
}

function proxyUrl(host: string, path: string): string {
  return `${ROBLOX_PREFIX}/${host}${path.startsWith('/') ? path : '/' + path}`;
}

function siteSuffix(host: string): string | undefined {
  const lower = host.toLowerCase().replace(/\.$/, '');
  return ALLOWED_SUFFIXES.find(suffix => lower === suffix || lower.endsWith(`.${suffix}`));
}

function secFetchSite(referer: string | undefined, route: UpstreamRoute): string | undefined {
  if (!referer) return undefined;
  try {
    const sourceHost = new URL(referer).hostname.toLowerCase();
    if (sourceHost === route.host) return 'same-origin';
    const sourceSite = siteSuffix(sourceHost);
    return sourceSite && sourceSite === siteSuffix(route.host) ? 'same-site' : 'cross-site';
  } catch {
    return undefined;
  }
}

function upstreamOrigin(origin: string | undefined, referer: string | undefined, route: UpstreamRoute): string | undefined {
  if (!origin) return undefined;
  if (origin === 'null') return origin;
  try {
    return referer ? new URL(referer).origin : `https://${route.host}`;
  } catch {
    return `https://${route.host}`;
  }
}

function rewriteLocation(value: string, route: UpstreamRoute): string {
  try {
    if (value.startsWith('//')) {
      const target = new URL(`https:${value}`);
      return isAllowedHost(target.hostname) ? proxyUrl(target.hostname.toLowerCase(), target.pathname + target.search + target.hash) : value;
    }
    if (value.startsWith('/') && !value.startsWith('//')) return proxyUrl(route.host, value);
    const target = new URL(value, `https://${route.host}`);
    return isAllowedHost(target.hostname) ? proxyUrl(target.hostname.toLowerCase(), target.pathname + target.search + target.hash) : value;
  } catch {
    return value;
  }
}

function rewriteCsp(value: string, origin: string): string {
  return value.split(';').map(segment => {
    let directive = segment.trim();
    if (!directive) return '';
    const lower = directive.toLowerCase();
    if (lower === 'frame-ancestors' || lower.startsWith('frame-ancestors ') ||
        lower === 'upgrade-insecure-requests' || lower === 'block-all-mixed-content') return '';
    if (/^(default-src|script-src|script-src-elem|connect-src|worker-src|child-src|frame-src|img-src|media-src|font-src|style-src)\b/i.test(directive) &&
        !directive.includes("'self'") && !directive.includes(origin)) {
      directive += ` ${origin}`;
    }
    if (lower.startsWith('report-uri ')) {
      directive = directive.replace(/https:\/\/([^/;\s"' )]+)([^;\s"' )]*)/g, (whole: string, host: string, suffix: string) =>
        isAllowedHost(host.toLowerCase()) ? proxyUrl(host.toLowerCase(), suffix || '/') : whole);
    }
    return directive;
  }).filter(Boolean).join('; ');
}

function traceHeaderNames(headers: OutgoingHttpHeaders): void {
  const tracePath = process.env.WEBGFA_ROBLOX_HEADER_TRACE;
  if (!tracePath) return;
  const headerNames = Object.keys(headers).sort();
  const cookieHeader = headers.cookie;
  const cookieNames = String(Array.isArray(cookieHeader) ? cookieHeader.join('; ') : cookieHeader ?? '')
    .split(';')
    .map(part => part.trim().split('=', 1)[0])
    .filter(Boolean)
    .sort();
  appendFileSync(tracePath, JSON.stringify({ headerNames, cookieNames }) + '\n', 'utf8');
}

function isDocumentNavigation(req: FastifyRequest): boolean {
  return req.method === 'GET' && req.headers['sec-fetch-dest'] === 'document';
}

function loaderPage(target: string): string {
  const readyUrl = new URL(target, 'http://webgfa.local');
  readyUrl.searchParams.set(READY_PARAM, '1');
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Loading Roblox through WebGFA</title>
<style>html{color-scheme:dark}body{margin:0;background:#08090c;color:#eef1f7;font:16px/1.5 system-ui,sans-serif;display:grid;min-height:100vh;place-items:center}p{max-width:38rem;padding:24px;text-align:center}</style>
</head><body><p id="status">Connecting the admin-only Roblox proxy...</p>
<script>(() => {
  const ready = ${JSON.stringify(readyUrl.pathname + readyUrl.search)};
  const status = document.getElementById('status');
  const proceed = () => location.replace(ready);
  const afterControl = () => {
    if (navigator.serviceWorker.controller) { proceed(); return; }
    navigator.serviceWorker.addEventListener('controllerchange', proceed, { once: true });
    setTimeout(() => { if (!navigator.serviceWorker.controller) status.textContent = 'The Roblox proxy service worker could not take control of this page.'; }, 5000);
  };
  if (!('serviceWorker' in navigator)) { status.textContent = 'This browser does not support the Roblox proxy service worker.'; return; }
  if (navigator.serviceWorker.controller) { proceed(); return; }
  navigator.serviceWorker.register(${JSON.stringify(SERVICE_WORKER_PATH)}, { scope: ${JSON.stringify(`${ROBLOX_PREFIX}/`)} })
    .then(() => navigator.serviceWorker.ready)
    .then(afterControl)
    .catch(() => { status.textContent = 'The admin-only Roblox proxy service worker failed to start.'; });
})();</script></body></html>`;
}

function requestHeaders(req: FastifyRequest, route: UpstreamRoute): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(req.headers)) {
    const lower = name.toLowerCase();
    if (value !== undefined && !DROPPED_REQUEST_HEADERS.has(lower)) headers[lower] = value;
  }
  headers.host = route.host;
  headers['accept-encoding'] = 'identity';
  headers['user-agent'] ??= 'Mozilla/5.0';
  const cookie = upstreamCookies(req.headers.cookie, route);
  if (cookie) headers.cookie = cookie;
  const referer = upstreamReferer(req.headers.referer, route);
  if (referer) headers.referer = referer;
  const origin = upstreamOrigin(req.headers.origin, referer, route);
  if (origin) headers.origin = origin;
  const fetchSite = secFetchSite(referer, route);
  if (fetchSite) headers['sec-fetch-site'] = fetchSite;
  traceHeaderNames(headers);
  return headers;
}

const serviceWorker = String.raw`// WebGFA routes Roblox Web Play requests through one admin-only origin.
const P = ${JSON.stringify(ROBLOX_PREFIX)};
const SUFFIXES = ${JSON.stringify(ALLOWED_SUFFIXES)};
function allowed(host) {
  const value = String(host || '').toLowerCase().replace(/\.$/, '');
  return SUFFIXES.some(suffix => value === suffix || value.endsWith('.' + suffix));
}
function hostFromClient(url) {
  try {
    const parts = new URL(url).pathname.split('/').filter(Boolean);
    return parts[0] === 'games' && parts[1] === 'roblox' && parts[2] === 'play' && allowed(parts[3]) ? parts[3] : '';
  } catch { return ''; }
}
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method === 'OPTIONS') return;
  if (url.origin === self.location.origin && (url.pathname === P || url.pathname.startsWith(P + '/'))) return;
  event.respondWith((async () => {
    const client = event.clientId ? await self.clients.get(event.clientId) : null;
    const currentHost = hostFromClient(client && client.url);
    const requestedHost = allowed(url.hostname) ? url.hostname : url.origin === self.location.origin ? currentHost : '';
    if (!requestedHost) return fetch(request);
    const target = new URL(P + '/' + requestedHost + url.pathname + url.search, self.location.origin);
    if (request.mode === 'navigate' || request.destination === 'document') target.searchParams.set(${JSON.stringify(READY_PARAM)}, '1');
    if (request.mode === 'navigate' || request.destination === 'document') return Response.redirect(target.href, 302);
    const headers = new Headers(request.headers);
    headers.set('X-WebGFA-Roblox-Host', requestedHost);
    const init = { method: request.method, headers, credentials: 'same-origin', redirect: 'follow',
      cache: request.cache === 'only-if-cached' ? 'default' : request.cache, signal: request.signal };
    if (request.method !== 'GET' && request.method !== 'HEAD') init.body = await request.arrayBuffer();
    return fetch(target, init);
  })());
});`;

function browserRuntime(): string {
  return `<script>(() => {
  const P = ${JSON.stringify(ROBLOX_PREFIX)};
  const SUFFIXES = ${JSON.stringify(ALLOWED_SUFFIXES)};
  const allowed = host => {
    const value = String(host || '').toLowerCase().replace(/\\.$/, '');
    return SUFFIXES.some(suffix => value === suffix || value.endsWith('.' + suffix));
  };
  const upstreamPathname = value => {
    if (typeof value !== 'string' || !value.startsWith(P + '/')) return value;
    const [host, ...path] = value.slice(P.length + 1).split('/');
    return allowed(host) ? '/' + path.join('/') : value;
  };
  if (!Object.prototype.hasOwnProperty.call(window, '__webgfaRobloxPathname')) {
    Object.defineProperty(window, '__webgfaRobloxPathname', { value: upstreamPathname, configurable: false, enumerable: false });
  }
  const current = () => {
    const parts = location.pathname.split('/').filter(Boolean);
    return parts[0] === 'games' && parts[1] === 'roblox' && parts[2] === 'play' && allowed(parts[3]) ? parts[3] : '${DEFAULT_HOST}';
  };
  const HOST = current();
  const route = value => {
    if (value == null) return value;
    if (value instanceof Request) {
      const routed = route(value.url);
      return new Request(routed, value);
    }
    const text = String(value);
    if (/^(?:data|blob|javascript):/i.test(text)) return value;
    let url;
    try { url = new URL(text, location.href); } catch { return value; }
    if (url.origin === location.origin && (url.pathname === P || url.pathname.startsWith(P + '/'))) return url.href;
    if (allowed(url.hostname)) return location.origin + P + '/' + url.hostname + url.pathname + url.search + url.hash;
    if (url.origin === location.origin) return location.origin + P + '/' + HOST + url.pathname + url.search + url.hash;
    return value;
  };
  const encodeCookieTag = (name, domain, path) => 'rblx1_' + btoa(JSON.stringify([domain, name, path])).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  const decodeCookieTag = name => {
    if (!name.startsWith('rblx1_')) return null;
    try {
      const encoded = name.slice(6).replace(/-/g, '+').replace(/_/g, '/');
      const value = JSON.parse(atob(encoded + '==='.slice((encoded.length + 3) % 4)));
      return Array.isArray(value) && value.length === 3 && value.every(item => typeof item === 'string')
        ? { domain: value[0], name: value[1], path: value[2] } : null;
    } catch { return null; }
  };
  const cookieDomainMatches = (domain, host) => host === domain || host.endsWith('.' + domain);
  const cookiePathMatches = (cookiePath, requestPath) => cookiePath === '/' ||
    (requestPath.startsWith(cookiePath) && (cookiePath.endsWith('/') || requestPath[cookiePath.length] === '/'));
  const nativeCookie = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
  if (nativeCookie && nativeCookie.get && nativeCookie.set && nativeCookie.configurable) {
    Object.defineProperty(Document.prototype, 'cookie', {
      configurable: true,
      enumerable: nativeCookie.enumerable,
      get() {
        return String(nativeCookie.get.call(this) || '').split(';').map(part => part.trim()).filter(Boolean).flatMap(part => {
          const equals = part.indexOf('=');
          if (equals < 1) return [];
          const tagged = decodeCookieTag(part.slice(0, equals));
          if (!tagged || !cookieDomainMatches(tagged.domain, HOST) || !cookiePathMatches(tagged.path, upstreamPathname(location.pathname))) return [];
          return [tagged.name + '=' + part.slice(equals + 1)];
        }).join('; ');
      },
      set(value) {
        const parts = String(value).split(';');
        const pair = parts.shift() || '';
        const equals = pair.indexOf('=');
        if (equals < 1) return nativeCookie.set.call(this, value);
        const name = pair.slice(0, equals).trim();
        const cookieValue = pair.slice(equals + 1).trim();
        let path = '/';
        let domain = HOST;
        const attributes = [];
        for (const raw of parts) {
          const attribute = raw.trim();
          if (!attribute) continue;
          const split = attribute.indexOf('=');
          const key = (split === -1 ? attribute : attribute.slice(0, split)).trim().toLowerCase();
          const attributeValue = split === -1 ? '' : attribute.slice(split + 1).trim();
          if (key === 'path') path = attributeValue.startsWith('/') ? attributeValue : '/';
          else if (key === 'domain') {
            // The same tag the server gives a cookie for this domain, so one replaces the other.
            const shared = attributeValue.replace(/^\\./, '').toLowerCase();
            if (shared && allowed(shared) && cookieDomainMatches(shared, HOST)) domain = shared;
          } else if (key === 'expires' || key === 'max-age') attributes.push(attribute);
        }
        const scope = location.protocol === 'https:' ? ['SameSite=None', 'Secure'] : ['SameSite=Lax'];
        const store = (host, text, extra) => nativeCookie.set.call(this, [encodeCookieTag(name, host, path) + '=' + text, 'Path=' + P + '/', ...scope, ...extra].join('; '));
        // Older versions kept shared cookies under the page's own host, where they would hide this one.
        if (domain !== HOST) store(HOST, '', ['Max-Age=0']);
        store(domain, cookieValue, attributes);
      }
    });
  }
  const toUpstream = value => {
    if (!value) return value;
    try {
      const url = new URL(value, location.href);
      if (url.origin !== location.origin || !url.pathname.startsWith(P + '/')) return value;
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts.length < 4 || !allowed(parts[3])) return value;
      return 'https://' + parts[3] + '/' + parts.slice(4).join('/') + url.search + url.hash;
    } catch { return value; }
  };
  if (window.navigation && typeof navigation.addEventListener === 'function') {
    navigation.addEventListener('navigate', event => {
      const target = event.destination && event.destination.url;
      if (!target) return;
      const routed = route(target);
      if (routed === target) return;
      event.preventDefault();
      location.assign(routed);
    });
  }
  if (window.navigation && typeof navigation.navigate === 'function') {
    const nativeNavigate = navigation.navigate.bind(navigation);
    navigation.navigate = function(url, options) { return nativeNavigate(route(url), options); };
  }
  const patchProperty = (kind, property) => {
    if (!kind) return;
    const descriptor = Object.getOwnPropertyDescriptor(kind.prototype, property);
    if (!descriptor || !descriptor.get || !descriptor.set || !descriptor.configurable) return;
    Object.defineProperty(kind.prototype, property, {
      configurable: true,
      enumerable: descriptor.enumerable,
      get() { return toUpstream(descriptor.get.call(this)); },
      set(value) { descriptor.set.call(this, route(value)); }
    });
  };
  for (const [kind, property] of [
    [window.HTMLScriptElement, 'src'], [window.HTMLLinkElement, 'href'], [window.HTMLImageElement, 'src'],
    [window.HTMLIFrameElement, 'src'], [window.HTMLMediaElement, 'src'], [window.HTMLSourceElement, 'src'],
    [window.HTMLAnchorElement, 'href']
  ]) patchProperty(kind, property);
  // AngularJS puts a route on a spare link and reads its pathname back.
  const anchorPath = Object.getOwnPropertyDescriptor(HTMLAnchorElement.prototype, 'pathname');
  if (anchorPath && anchorPath.get && anchorPath.configurable) {
    Object.defineProperty(HTMLAnchorElement.prototype, 'pathname', { ...anchorPath, get() { return upstreamPathname(anchorPath.get.call(this)); } });
  }
  const nativeSetAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function(name, value) {
    const lower = String(name).toLowerCase();
    if (['src', 'href', 'action', 'poster', 'srcset'].includes(lower)) return nativeSetAttribute.call(this, name, route(value));
    return nativeSetAttribute.call(this, name, value);
  };
  const socketRoute = value => {
    const text = String(value);
    if (!/^(?:wss?|https?):/i.test(text)) return text;
    const url = new URL(text, location.href);
    if (!allowed(url.hostname) && url.origin !== location.origin) return text;
    const host = allowed(url.hostname) ? url.hostname : HOST;
    return (location.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + location.host + P + '/' + host + url.pathname + url.search;
  };
  const nativeFetch = window.fetch;
  window.fetch = function(input, init) { return nativeFetch.call(this, route(input), init); };
  const xhrOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url, ...rest) { return xhrOpen.call(this, method, route(url), ...rest); };
  const wrap = (Native, transform) => {
    function Routed(...args) {
      args[0] = transform(args[0]);
      return new Native(...args);
    }
    Routed.prototype = Native.prototype;
    Object.setPrototypeOf(Routed, Native);
    return Routed;
  };
  window.WebSocket = wrap(window.WebSocket, socketRoute);
  window.EventSource = wrap(window.EventSource, route);
  window.Worker = wrap(window.Worker, route);
  if (window.SharedWorker) window.SharedWorker = wrap(window.SharedWorker, route);
  if (window.WebTransport) window.WebTransport = wrap(window.WebTransport, route);
  const nativeOpen = window.open;
  window.open = function(url, ...args) { return nativeOpen.call(this, route(url), ...args); };
  for (const method of ['pushState', 'replaceState']) {
    const original = history[method];
    history[method] = function(state, title, url) {
      return url == null ? original.call(this, state, title) : original.call(this, state, title, route(url));
    };
  }
  document.addEventListener('click', event => {
    const anchor = event.target && event.target.closest ? event.target.closest('a[href]') : null;
    if (!anchor) return;
    const href = anchor.getAttribute('href');
    if (href == null) return;
    anchor.setAttribute('href', route(href));
  }, true);
  try {
    if ('serviceWorker' in navigator && !navigator.serviceWorker.controller) {
      const ready = new URL(location.href);
      ready.searchParams.set(${JSON.stringify(READY_PARAM)}, '1');
      navigator.serviceWorker.register(P + '/__webgfa-sw.js', { scope: P + '/' })
        .then(() => navigator.serviceWorker.ready)
        .then(() => navigator.serviceWorker.addEventListener('controllerchange', () => location.replace(ready.href), { once: true }));
    }
  } catch {}
})();</script>`;
}

function resourceUrl(value: string, route: UpstreamRoute): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('#') || /^(?:data|blob|javascript|mailto|tel):/i.test(trimmed)) return value;
  if (trimmed === ROBLOX_PREFIX || trimmed.startsWith(`${ROBLOX_PREFIX}/`)) return value;
  try {
    if (trimmed.startsWith('//')) {
      const target = new URL(`https:${trimmed}`);
      return isAllowedHost(target.hostname) ? proxyUrl(target.hostname.toLowerCase(), target.pathname + target.search + target.hash) : value;
    }
    if (trimmed.startsWith('/')) return proxyUrl(route.host, trimmed);
    if (/^https?:\/\//i.test(trimmed)) {
      const target = new URL(trimmed);
      return isAllowedHost(target.hostname) ? proxyUrl(target.hostname.toLowerCase(), target.pathname + target.search + target.hash) : value;
    }
  } catch {
    return value;
  }
  return value;
}

function rewriteRobloxJavaScript(source: string, route: UpstreamRoute): string {
  if (!/-SduiLandingPage\.js(?:$|\?)/.test(route.path)) return source;
  return source
    .replace(/window\.location\.pathname/g, 'window.__webgfaRobloxPathname(window.location.pathname)')
    // The bundle's own short name for window, which changes with every Roblox build.
    .replace(/(?<![\w$.])(?!window\.)[\w$]+\.location\.pathname(?!\s*=(?!=))/g, read => `window.__webgfaRobloxPathname(${read})`);
}

function rewriteCssUrls(css: string, route: UpstreamRoute): string {
  // Lowercase only: this also runs over whole pages, where URL( is a script's.
  return css.replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/g, (whole, quote: string, target: string) =>
    `url(${quote}${resourceUrl(target, route)}${quote})`);
}

function rewriteHtml(html: string, route: UpstreamRoute): string {
  const script = '<script src="' + BOOTSTRAP_PATH + '"></script>';
  let rewritten = html.replace(/(<a\b[^>]*?\shref=["'])(?:https:\/\/([^/"']+))?((?:\/(?!\/))[^"']*["'])/gi,
    (whole, start: string, absoluteHost: string | undefined, pathWithQuote: string) => {
      const host = (absoluteHost || route.host).toLowerCase();
      return isAllowedHost(host) ? `${start}${proxyUrl(host, pathWithQuote.slice(0, -1))}${pathWithQuote.slice(-1)}` : whole;
    });
  rewritten = rewritten.replace(/(<base\b[^>]*?\shref=["'])(?:https:\/\/([^/"']+))?((?:\/(?!\/))[^"']*["'])/gi,
    (whole, start: string, absoluteHost: string | undefined, pathWithQuote: string) => {
      const host = (absoluteHost || route.host).toLowerCase();
      return isAllowedHost(host) ? `${start}${proxyUrl(host, pathWithQuote.slice(0, -1))}${pathWithQuote.slice(-1)}` : whole;
    });
  rewritten = rewritten.replace(/(<form\b[^>]*?\saction=["'])(?:https:\/\/([^/"']+))?((?:\/(?!\/))[^"']*["'])/gi,
    (whole, start: string, absoluteHost: string | undefined, pathWithQuote: string) => {
      const host = (absoluteHost || route.host).toLowerCase();
      return isAllowedHost(host) ? `${start}${proxyUrl(host, pathWithQuote.slice(0, -1))}${pathWithQuote.slice(-1)}` : whole;
    });
  rewritten = rewritten.replace(/(\s(?:src|href|action|poster)\s*=\s*(["']))([^"']*)(["'])/gi,
    (whole, start: string, quote: string, value: string, endQuote: string) => {
      if (endQuote !== quote) return whole;
      return `${start}${resourceUrl(value, route)}${endQuote}`;
    });
  rewritten = rewritten.replace(/(\ssrcset\s*=\s*(["']))([^"']*)(["'])/gi,
    (whole, start: string, quote: string, value: string, endQuote: string) => {
      if (endQuote !== quote) return whole;
      const candidates = value.split(',').map(candidate => {
        const match = candidate.trim().match(/^(\S+)(.*)$/);
        return match ? `${resourceUrl(match[1], route)}${match[2]}` : candidate.trim();
      });
      return `${start}${candidates.join(', ')}${endQuote}`;
    });
  rewritten = rewriteCssUrls(rewritten, route);
  return /<head[^>]*>/i.test(rewritten) ? rewritten.replace(/<head[^>]*>/i, match => match + script) : script + rewritten;
}

export function registerRobloxWebPlay(app: FastifyInstance, recheckMs = 60_000) {
  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    if (!isRobloxProxyUrl(req.url)) return;
    if (!isAdminSession(req.cookies.uid)) return deny(reply);

    if (req.url.split('?')[0] === SERVICE_WORKER_PATH) {
      return reply.header('Content-Type', 'text/javascript').header('Cache-Control', 'no-cache')
        .header('Service-Worker-Allowed', `${ROBLOX_PREFIX}/`).send(serviceWorker);
    }
    if (req.url.split('?')[0] === BOOTSTRAP_PATH) {
      const source = browserRuntime().replace(/^<script>/i, '').replace(/<\/script>$/i, '');
      return reply.header('Content-Type', 'text/javascript').header('Cache-Control', 'no-cache').send(source);
    }
    if (req.url === ROBLOX_PREFIX || req.url === `${ROBLOX_PREFIX}/`) {
      return reply.redirect(`${ROBLOX_PREFIX}/${DEFAULT_HOST}/`);
    }
    if (isDocumentNavigation(req) && !new URL(req.url, 'http://webgfa.local').searchParams.has(READY_PARAM)) {
      return reply.header('Cache-Control', 'private, no-store').type('text/html').send(loaderPage(req.url));
    }
    const requestUrl = stripReadyParam(req.url);
    const route = routeFromUrl(requestUrl);
    if (!route) return reply.code(400).type('text/plain').send('Blocked Roblox proxy host.');

    const headers = requestHeaders(req, route);
    const sendBody = frameBody(req.raw, headers);

    reply.hijack();
    const upstream = httpsRequest({
      hostname: route.host, port: 443, method: req.method, path: route.path, headers, timeout: 30_000,
    }, res => {
      const out: Record<string, string | string[]> = {};
      for (const [name, value] of Object.entries(res.headers as IncomingHttpHeaders)) {
        if (value === undefined || DROPPED_RESPONSE_HEADERS.has(name)) continue;
        if (name === 'content-security-policy' || name === 'content-security-policy-report-only') {
          out[name] = (Array.isArray(value) ? value : [value]).map(policy => rewriteCsp(String(policy), `${req.protocol}://${req.headers.host}`));
          continue;
        }
        out[name] = value;
      }
      if (res.headers.location) out.location = rewriteLocation(res.headers.location, route);
      const cookies = res.headers['set-cookie'];
      if (cookies?.length) {
        const rewritten = cookies.map(cookie => rewriteSetCookie(cookie, route)).filter((cookie): cookie is string => Boolean(cookie));
        if (rewritten.length) out['set-cookie'] = rewritten;
      }
      const contentType = String(res.headers['content-type'] ?? '').toLowerCase();
      const isHtml = contentType.includes('text/html');
      const isCss = contentType.includes('text/css');
      const isJavaScript = /(?:javascript|ecmascript)/i.test(contentType);
      const rewriteDocumentBundle = isJavaScript && /-SduiLandingPage\.js(?:$|\?)/.test(route.path);
      if ((!isHtml && !isCss && !rewriteDocumentBundle) || req.method === 'HEAD') {
        reply.raw.writeHead(res.statusCode ?? 502, out);
        res.pipe(reply.raw);
        res.on('error', () => reply.raw.destroy());
        return;
      }
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on('error', () => reply.raw.destroy());
      res.on('end', () => {
        const source = Buffer.concat(chunks).toString('utf8');
        let rewritten = source;
        if (isHtml) rewritten = rewriteHtml(source, route);
        else if (isCss) rewritten = rewriteCssUrls(source, route);
        else rewritten = rewriteRobloxJavaScript(source, route);
        const body = Buffer.from(rewritten);
        out['content-length'] = String(body.length);
        out['cache-control'] = 'private, no-store';
        reply.raw.writeHead(res.statusCode ?? 502, out);
        reply.raw.end(body);
      });
    });
    upstream.on('timeout', () => upstream.destroy(new Error('Roblox upstream timed out')));
    upstream.on('error', () => {
      if (!reply.raw.headersSent) reply.raw.writeHead(502, { 'content-type': 'text/plain', 'cache-control': 'private, no-store' })
        .end('Roblox is not reachable through WebGFA right now.');
      else reply.raw.destroy();
    });
    reply.raw.on('close', () => upstream.destroy());
    req.raw.on('error', () => upstream.destroy());
    sendBody(upstream);
    return reply;
  });

  app.server.on('upgrade', (req, socket: Duplex, head: Buffer) => {
    const url = req.url ?? '';
    if (!isRobloxProxyUrl(url)) return;
    const session = cookieSession(req.headers.cookie);
    if (!isAdminSession(session)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const route = routeFromUrl(url);
    if (!route) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    const target = tlsConnect({ host: route.host, port: 443, servername: route.host, ALPNProtocols: ['http/1.1'] }, () => {
      const lines = [`${req.method} ${route.path} HTTP/${req.httpVersion}`];
      for (let index = 0; index < req.rawHeaders.length; index += 2) {
        const name = req.rawHeaders[index];
        const lower = name.toLowerCase();
        const value = req.rawHeaders[index + 1];
        if (DROPPED_REQUEST_HEADERS.has(lower)) continue;
        if (lower === 'origin') {
          const referer = upstreamReferer(req.headers.referer, route);
          const origin = upstreamOrigin(value, referer, route);
          if (origin) lines.push(`Origin: ${origin}`);
          continue;
        }
        if (lower === 'referer') {
          const referer = upstreamReferer(value, route);
          if (referer) lines.push(`Referer: ${referer}`);
          continue;
        }
        if (lower === 'sec-fetch-site') {
          const referer = upstreamReferer(req.headers.referer, route);
          const fetchSite = secFetchSite(referer, route);
          if (fetchSite) lines.push(`Sec-Fetch-Site: ${fetchSite}`);
          continue;
        }
        lines.push(`${name}: ${value}`);
      }
      const cookie = upstreamCookies(req.headers.cookie, route);
      lines.push(`Host: ${route.host}`);
      if (cookie) lines.push(`Cookie: ${cookie}`);
      lines.push('Connection: Upgrade', 'Upgrade: websocket');
      traceHeaderNames(Object.fromEntries(lines.map(line => {
        const at = line.indexOf(':');
        return at > 0 ? [line.slice(0, at).toLowerCase(), line.slice(at + 1).trim()] : ['', ''];
      }).filter(([name]) => name)));
      target.write(lines.join('\r\n') + '\r\n\r\n');
      if (head.length) target.write(head);
      target.pipe(socket);
      socket.pipe(target);
    });
    const close = () => { target.destroy(); socket.destroy(); };
    target.on('error', close);
    socket.on('error', close);
    socket.on('close', close);
    recheckAccess(socket, () => isAdminSession(session), close, recheckMs);
  });
}
