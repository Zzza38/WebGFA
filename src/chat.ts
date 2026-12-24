import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { request as httpRequest, type OutgoingHttpHeaders } from 'node:http';
import path from 'node:path';
import { Transform } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { LAUNCHER_ORIGIN } from './launcher.js';
import { compressed, frameBody } from './proxy-request.js';

export function injectHead(markup: string) {
  let pending = '';
  let looking = true;
  return new Transform({
    decodeStrings: false,
    transform(chunk: string, _encoding, callback) {
      if (!looking) return callback(null, chunk);
      pending += chunk;
      const head = /<head\b[^>]*>/i.exec(pending);
      if (!head && pending.length < 8192) return callback();
      looking = false;
      const end = head ? head.index + head[0].length : 0;
      const output = pending.slice(0, end) + markup + pending.slice(end);
      pending = '';
      callback(null, output);
    },
    flush(callback) { callback(null, pending); },
  });
}

function trpcProcedures(path: string) {
  try { return decodeURIComponent(path).split(','); } catch { return ['profile.save']; }
}

export function registerChat(app: FastifyInstance, root: string, pageTags: (request: FastifyRequest) => string) {
  const dir = path.join(root, '.webgfa-chat');
  const secret = randomBytes(32).toString('hex');
  let child: ChildProcess | undefined;
  let starting: Promise<number> | undefined;

  function start(): Promise<number> {
    if (starting) return starting;
    if (!existsSync(path.join(dir, '.next/BUILD_ID'))) {
      throw new Error('Run pnpm build:chat to build Messages.');
    }
    const worker = fork(path.join(root, 'chat/serve.cjs'), [], {
      cwd: dir, execArgv: [], env: {
        ...process.env, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1',
        WEBGFA_CHAT_SECRET: secret, WEBGFA_DB_PATH: process.env.WEBGFA_DB ? path.resolve(process.env.WEBGFA_DB) : path.join(root, 'data/webgfa.db'),
        DATABASE_PATH: path.join(root, 'data/chat/messages.sqlite'),
      },
    });
    child = worker;
    starting = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { worker.kill(); reject(new Error('Messages startup timed out')); }, 30_000);
      worker.once('message', port => {
        clearTimeout(timeout);
        if (typeof port === 'number') resolve(port);
        else reject(new Error('Invalid Messages listener'));
      });
      const stopped = () => {
        clearTimeout(timeout);
        starting = undefined;
        child = undefined;
        reject(new Error('Messages stopped before startup'));
      };
      worker.once('error', stopped);
      worker.once('exit', stopped);
    });
    return starting;
  }

  // Before the server waits for open requests: /api/chat/events stays open for as long as Messages runs.
  app.addHook('preClose', async () => { child?.kill(); });
  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    const pathname = req.url.split('?')[0];
    if (pathname === '/tools/messages' || pathname === '/tools/messages/index.html') {
      return reply.redirect('/tools/messages/' + req.url.slice(pathname.length));
    }
    if (!/^\/(?:tools\/messages(?:\/(?:context\/?|sw\.js)?)?|_next\/static\/[\w./%-]+|api\/(?:trpc\/[\w.,%-]+|avatars\/[\w-]+|chat\/(?:events|images\/[\w-]+\/[\w-]+)))$/.test(pathname)) return;
    if (pathname.includes('..') || /%2[ef]|%5c/i.test(pathname)) return reply.code(400).send();
    // Names in Messages are WebGFA usernames, which pass the username filter. The chat app can also save a
    // display name of its own, which WebGFA's Messages never offers, so that call is refused here.
    if (pathname.startsWith('/api/trpc/') && trpcProcedures(pathname.slice(10)).includes('profile.save')) {
      return reply.code(403).send({ error: { message: 'Display names come from your WebGFA username.' } });
    }
    let port: number;
    try { port = await start(); }
    catch (error) {
      req.log.error(error);
      return reply.code(503).send('Messages could not start. Check the WebGFA server log.');
    }
    const headers: OutgoingHttpHeaders = {};
    for (const name of ['host', 'accept', 'accept-encoding', 'accept-language', 'content-type',
      'origin', 'sec-fetch-site', 'user-agent', 'if-none-match', 'if-modified-since']) {
      if (req.headers[name] !== undefined) headers[name] = req.headers[name];
    }
    const page = pathname === '/tools/messages/' && req.method === 'GET';
    if (page) {
      // Messages has its own HTML server. Ask for an uncompressed page so we can add the stamped hotkey script.
      headers['accept-encoding'] = 'identity';
      delete headers['if-none-match'];
      delete headers['if-modified-since'];
    }
    const https = req.protocol === 'https' || req.headers['x-forwarded-proto'] === 'https';
    headers['x-webgfa-origin'] = (https ? 'https://' : 'http://') + req.headers.host;
    // The S3 launcher's service worker fetches every request cross-origin (src/launcher.ts), so the browser
    // marks them Sec-Fetch-Site: cross-site with the launcher's Origin. Messages refuses both to stop CSRF.
    // WebGFA already trusts that origin with credentialed CORS on every API, so present its requests to
    // Messages as same-origin ones. Only a page on the launcher origin can send that Origin header.
    if (req.headers.origin === LAUNCHER_ORIGIN) {
      headers.origin = headers['x-webgfa-origin'];
      headers['sec-fetch-site'] = 'same-origin';
    }
    headers['x-webgfa-bridge'] = secret;
    // A made-up cookie can hold characters no header may carry. Real sessions are UUIDs.
    const session = req.cookies.uid;
    if (session && /^[\w-]+$/.test(session) && !session.startsWith('GUEST-ACCOUNT-')) headers['x-webgfa-session'] = session;
    const sendBody = frameBody(req.raw, headers);

    const upstream = httpRequest({ hostname: '127.0.0.1', port, method: req.method, path: req.url, headers }, res => {
      const inject = page && res.statusCode === 200 && res.headers['content-type']?.startsWith('text/html')
        && !res.headers['content-encoding'];
      for (const [name, value] of Object.entries(res.headers)) {
        if (inject && ['content-length', 'etag'].includes(name)) continue;
        if (value !== undefined && !['connection', 'keep-alive', 'transfer-encoding', 'set-cookie'].includes(name)) reply.raw.setHeader(name, value);
      }
      if (inject) reply.raw.setHeader("cache-control", "private, no-store");
      const out = /^(?:text\/html|application\/json)\b/i.test(res.headers['content-type'] ?? '')
        ? compressed(req.raw, res, reply.raw) : reply.raw;
      reply.raw.writeHead(res.statusCode ?? 502);
      res.on('error', () => reply.raw.destroy());
      if (inject) res.setEncoding('utf8').pipe(injectHead(pageTags(req))).pipe(out);
      else res.pipe(out);
    });
    // Only now, so a request Node refuses to build still gets Fastify's error reply.
    reply.hijack();
    upstream.on('error', () => {
      if (!reply.raw.headersSent) reply.raw.writeHead(502).end('Messages disconnected.');
      else reply.raw.destroy();
    });
    reply.raw.on('close', () => upstream.destroy());
    req.raw.on('error', () => upstream.destroy());
    sendBody(upstream);
    return reply;
  });
}
