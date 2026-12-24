import type { ClientRequest, IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import type { Duplex, Writable } from 'node:stream';
import { constants, createGzip } from 'node:zlib';

// Shared by the reverse proxies in this folder (quasar, chat, proxied-game, selfplay, roblox, webssh).

/**
 * Sets the headers that say where a proxied request's body ends, and returns the function that sends it.
 *
 * Connections to a backend are reused for the next visitor. Node adds no length of its own to a GET, DELETE or OPTIONS
 * body, so one piped without these headers is read as the start of another request, and the next visitor's request
 * completes it. Every request piped to a backend must go through here.
 */
export function frameBody(req: IncomingMessage, headers: OutgoingHttpHeaders, method = req.method) {
  for (const name of ['content-length', 'transfer-encoding', 'trailer']) delete headers[name];
  const length = req.headers['content-length'];
  const chunked = req.headers['transfer-encoding'] !== undefined;
  const hasBody = method !== 'GET' && method !== 'HEAD' && (chunked || length !== undefined);
  if (hasBody && chunked) headers['transfer-encoding'] = 'chunked';
  else if (hasBody) headers['content-length'] = length;
  return (upstream: ClientRequest) => {
    if (hasBody) req.pipe(upstream);
    else {
      req.resume();
      upstream.end();
    }
  };
}

function acceptsGzip(req: IncomingMessage) {
  const match = /(?:^|,)\s*gzip\s*(?:;\s*q=([\d.]+)\s*)?(?:,|$)/i.exec(String(req.headers['accept-encoding'] ?? ''));
  return match !== null && Number(match[1] ?? 1) > 0;
}

/**
 * Where to pipe a backend's reply so it goes out compressed. A hijacked reply skips the site's own compression.
 * Call it once the reply's headers are set and before they are written. Never use it for event streams.
 */
export function compressed(req: IncomingMessage, res: IncomingMessage, reply: ServerResponse): Writable {
  if (req.method === 'HEAD' || [204, 206, 304].includes(res.statusCode ?? 0) || res.headers['content-encoding']
    || Number(res.headers['content-length'] ?? Infinity) < 1024) return reply;
  const vary = [reply.getHeader('vary') ?? []].flat().join(', ');
  if (!/accept-encoding|\*/i.test(vary)) reply.setHeader('vary', vary ? vary + ', Accept-Encoding' : 'Accept-Encoding');
  if (!acceptsGzip(req)) return reply;
  reply.removeHeader('content-length');
  reply.removeHeader('accept-ranges');
  reply.setHeader('content-encoding', 'gzip');
  const etag = reply.getHeader('etag');
  if (etag && !String(etag).startsWith('W/')) reply.setHeader('etag', 'W/' + etag);
  // Flushed on every write, so a page that streams still arrives in parts.
  const gzip = createGzip({ flush: constants.Z_SYNC_FLUSH });
  gzip.on('error', () => reply.destroy());
  reply.on('close', () => gzip.destroy());
  gzip.pipe(reply);
  return gzip;
}

/** Closes a relayed socket once `allowed` says no, so signing out ends open sockets and not only new ones. */
export function recheckAccess(socket: Duplex, allowed: () => boolean, close: () => void, everyMs: number) {
  const timer = setInterval(() => {
    try { if (allowed()) return; } catch { /* a failed check counts as no access */ }
    close();
  }, everyMs).unref();
  socket.once('close', () => clearInterval(timer));
}
