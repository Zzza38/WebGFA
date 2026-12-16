// Run with node --test scripts/offline.test.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../static/assets/sw/offline.js', import.meta.url), 'utf8');
const origin = 'https://example.test';

// Exercise both worker entry points with a single public page and an empty offline index.
function worker(network, launcher = false, signals = AbortSignal, saved = '/') {
  const handlers = {};
  const self = { location: { origin }, addEventListener(type, callback) { handlers[type] = callback; } };
  function request(result) {
    const req = { result };
    queueMicrotask(() => req.onsuccess());
    return req;
  }
  const store = { getAllKeys: () => request([]), getAll: () => request([]) };
  const indexedDB = { open: () => request({ transaction: () => ({ objectStore: () => store }) }) };
  const caches = { open: async () => ({
    async match(url) { if (url === origin + saved) return new Response('saved library'); },
  }) };
  runInNewContext(source, { self, URL, Headers, Response, indexedDB, caches, fetch: network, setTimeout, clearTimeout, AbortSignal: signals });
  const proxy = launcher && self.webgfaOffline.launcher('https://upstream.test', network);
  if (!proxy) self.webgfaOffline.install();
  return async (path, mode = 'navigate') => {
    let response, jobs;
    const event = {
      request: { url: origin + path, method: 'GET', headers: new Headers(), mode, signal: new AbortController().signal },
      respondWith(value) { response = value; },
      waitUntil(value) { jobs = value; },
    };
    if (proxy) {
      if (proxy.eligible(event.request)) response = proxy.respond(event);
    } else handlers.fetch(event);
    await jobs;
    return response;
  };
}

test('gateway and Cloudflare failures use the saved library on both entry paths', async () => {
  for (const launcher of [false, true]) {
    for (const status of [502, 503, 504, 520, 522, 524, 529]) {
      const load = worker(() => new Response('gateway page', { status }), launcher);
      assert.equal(await (await load('/index.html')).text(), 'saved library');
      const page = await load('/games/not-saved/');
      assert.equal(page.status, status);
      assert.equal(page.headers.get('cache-control'), 'no-store');
      const body = await page.text();
      assert.match(body, new RegExp('HTTP ' + status));
      assert.match(body, /Try again/);
    }
  }
});

test('an uncached gateway failure retries once per navigation and on reconnection', async () => {
  const load = worker(() => new Response(null, { status: 503 }));
  const html = await (await load('/toolbar.html')).text();
  const script = html.match(/<script>([^]*?)<\/script>/)[1];
  let reloads = 0, online;
  const history = { state: null, replaceState(state) { this.state = state; } };
  const globals = {
    location: { reload() { reloads++; } }, history,
    setTimeout(callback) { callback(); },
    window: { addEventListener(name, callback) { if (name === 'online') online = callback; } },
  };
  runInNewContext(script, globals);
  assert.equal(reloads, 1);
  runInNewContext(script, globals);
  assert.equal(reloads, 1);
  online();
  assert.equal(reloads, 2);
});

test('an uncached launcher failure keeps its detailed error and retry action', async () => {
  const load = worker(() => new Response('Detailed fetch error. Try again', {
    status: 502, headers: { 'x-webgfa-upstream-unreachable': '1' },
  }), true);
  assert.equal(await (await load('/')).text(), 'saved library');
  assert.equal(await (await load('/toolbar.html')).text(), 'Detailed fetch error. Try again');
});

test('network errors use a saved page or offer a manual retry', async () => {
  for (const network of [() => { throw new TypeError('offline'); }, () => Response.error()]) {
    const load = worker(network);
    assert.equal(await (await load('/')).text(), 'saved library');
    const html = await (await load('/toolbar.html')).text();
    assert.match(html, /network request failed/);
    assert.match(html, /Try again/);
  }
});

test('other HTTP errors, APIs and private routes never substitute a cached library', async () => {
  for (const status of [401, 403, 404, 429, 500, 501, 505, 530]) {
    const load = worker(() => new Response('original', { status }));
    assert.equal(await (await load('/')).text(), 'original');
    assert.equal(await load('/api/getTools'), undefined);
    assert.equal(await load('/admin/'), undefined);
    assert.equal(await load('/', 'cors'), undefined);
  }
});

test('stalled startup navigations time out into the cached library or a specific retry message', async () => {
  const signals = {
    any: AbortSignal.any.bind(AbortSignal),
    timeout(ms) {
      assert.equal(ms, 10000);
      return AbortSignal.abort(new DOMException('Timed out', 'TimeoutError'));
    },
  };
  for (const launcher of [false, true]) {
    const load = worker((request, opts, deadline) => {
      const signal = launcher ? deadline : opts.signal;
      signal.throwIfAborted();
      throw Error('missing navigation deadline');
    }, launcher, signals);
    assert.equal(await (await load('/')).text(), 'saved library');
    const message = await (await load('/toolbar.html')).text();
    assert.match(message, /toolbar did not finish loading within 10 seconds/);
    assert.match(message, /Toolbar fetch: TimeoutError before HTTP response/);
    assert.match(message, /Try again/);
  }
});

test('a cached toolbar replaces a failed gateway without exposing response bodies or arbitrary request headers', async () => {
  const load = worker(() => new Response('private gateway page', {
    status: 502, headers: { 'CF-Ray': 'unexpected-sensitive-header' },
  }), true, AbortSignal, '/toolbar.html');
  const response = await load('/toolbar.html');
  assert.match(response.headers.get('server-timing'), /Toolbar fetch: upstream HTTP 502, .*saved copy/);
  assert.doesNotMatch(response.headers.get('server-timing'), /unexpected-sensitive-header|private gateway page/);
  assert.equal(await response.text(), 'saved library');
});
