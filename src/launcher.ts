import type { ServerResponse, OutgoingHttpHeaders, OutgoingHttpHeader } from 'node:http';
import type { FastifyInstance } from 'fastify';

// The S3 launcher (s3/index.html) installs a service worker (s3/sw.js) on the bucket's origin. Every page,
// game and API call the launcher shows is a fetch() from that worker to this server, so the browser never
// loads a webgfa.ziona.dev page in a tab or frame. This file makes those fetches work:
//  - CORS with credentials for the launcher origin, on every response (Cloudflare can cache a response
//    from a normal visit and hand it to the worker, so the header can't depend on the request).
//  - Redirects become 200s carrying X-WebGFA-Location, because fetch() can't see where a redirect goes,
//    and the worker needs that to keep the frame on the S3 origin.
//  - Cookies set for the launcher are SameSite=None and Partitioned, so they work as third-party cookies
//    (even where those are blocked) but only under the launcher's top-level site.
export const LAUNCHER_ORIGIN = process.env.WEBGFA_LAUNCHER_ORIGIN || 'https://education-6f3b91.s3.us-east-2.amazonaws.com';

const EXPOSED_HEADERS = [
  // The login page compares this with the signed-in account. The typed name can be an old one (src/account-rename.ts).
  'X-WebGFA-Username',
  'X-WebGFA-Location', 'X-WebGFA-Status', 'Accept-Ranges', 'Content-Range', 'Content-Encoding', 'Content-Disposition',
  'ETag', 'CF-Ray', 'X-WebGFA-Offline', 'Cross-Origin-Embedder-Policy', 'Cross-Origin-Opener-Policy', 'Cross-Origin-Resource-Policy',
  // The launcher's worker copies this onto the pages it serves; without it the debug menu's CPU profiler
  // (JS Self-Profiling) is refused in every launcher frame.
  'Document-Policy',
  // Krillion's Next.js router (src/krillion.ts) reads these on in-app navigations. Without
  // X-NextJS-Deployment-ID it assumes a new deployment and does a full page load of the unprefixed path,
  // which 404s (clicking Unlimited landed on /unlimited/classic/).
  'Vary', 'X-NextJS-Deployment-ID', 'X-NextJS-Postponed', 'X-NextJS-Stale-Time', 'X-NextJS-Prerender',
  'X-NextJS-Rewritten-Path', 'X-NextJS-Rewritten-Query', 'X-NextJS-Action-Not-Found', 'X-Action-Revalidated',
].join(', ');

function launcherCookie(cookie: string) {
  const kept = cookie.split(';').map(part => part.trim()).filter(part => part && !/^(samesite|secure|partitioned)\b/i.test(part));
  return [...kept, 'Secure', 'SameSite=None', 'Partitioned'].join('; ');
}

function rewriteForLauncher(res: ServerResponse, status: number) {
  const cookies = res.getHeader('set-cookie');
  if (cookies !== undefined) {
    res.setHeader('set-cookie', (Array.isArray(cookies) ? cookies : [String(cookies)]).map(launcherCookie));
  }
  const location = res.getHeader('location');
  if (status < 300 || status >= 400 || location === undefined) return status;
  res.removeHeader('location');
  res.setHeader('X-WebGFA-Location', String(location));
  res.setHeader('X-WebGFA-Status', String(status));
  // Never let a shared cache hand this to a normal visitor, who needs the real redirect.
  res.setHeader('Cache-Control', 'private, no-store');
  return 200;
}

function setCors(res: ServerResponse) {
  res.setHeader('Access-Control-Allow-Origin', LAUNCHER_ORIGIN);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Expose-Headers', EXPOSED_HEADERS);
}

export function registerLauncher(fastify: FastifyInstance) {
  fastify.addHook('onRequest', async (request, reply) => {
    const res = reply.raw;
    setCors(res);
    // Someone left before the response was finished. Fastify would take that as unanswered and run the next handler,
    // which then fails on the headers already sent and ends the process.
    res.once('close', () => { if (!res.writableEnded) reply.hijack(); });
    if (request.headers.origin !== LAUNCHER_ORIGIN) return;

    if (request.method === 'OPTIONS' && request.headers['access-control-request-method']) {
      const requested = request.headers['access-control-request-headers'];
      if (requested) res.setHeader('Access-Control-Allow-Headers', requested);
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, PATCH, DELETE');
      res.setHeader('Access-Control-Max-Age', '7200');
      return reply.code(204).send();
    }

    // Patch writeHead itself, so the rewrite also covers static files and proxied responses that skip
    // Fastify's hooks. Node calls this for implicit headers too.
    const writeHead = res.writeHead;
    res.writeHead = function (this: ServerResponse, statusCode: number, ...rest: unknown[]) {
      let statusMessage: string | undefined;
      let headers: OutgoingHttpHeaders | OutgoingHttpHeader[] | undefined;
      if (typeof rest[0] === 'string') [statusMessage, headers] = rest as [string, typeof headers];
      else [headers] = rest as [typeof headers];
      if (headers && !Array.isArray(headers)) {
        for (const [key, value] of Object.entries(headers)) if (value !== undefined) this.setHeader(key, value);
        headers = undefined;
      }
      // Proxied upstreams (Roblox, for one) send their own CORS headers, which would lock the worker out.
      setCors(this);
      const status = headers ? statusCode : rewriteForLauncher(this, statusCode);
      if (status !== statusCode) statusMessage = undefined;
      res.writeHead = writeHead;
      const original = writeHead as (this: ServerResponse, ...args: unknown[]) => ServerResponse;
      return statusMessage === undefined
        ? original.call(this, status, headers)
        : original.call(this, status, statusMessage, headers);
    } as ServerResponse['writeHead'];
  });
}
