// Run with node --test scripts/offline.test.mjs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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

// A worker with a working offline index: `cached` and `entries` are what it has stored, `server` the current files.
async function storingWorker(server) {
  const stores = Object.fromEntries(['byHash', 'entries', 'games', 'peers'].map(name => [name, new Map()]));
  const settle = result => {
    const request = { result };
    queueMicrotask(() => request.onsuccess?.());
    return request;
  };
  const objectStore = name => ({
    getAllKeys: () => settle([...stores[name].keys()]), getAll: () => settle([...stores[name].values()]),
    put: (value, key) => stores[name].set(key, value), delete: key => stores[name].delete(key),
  });
  const db = { transaction() {
    const transaction = { objectStore };
    setTimeout(() => transaction.oncomplete?.());
    return transaction;
  } };
  const cached = new Map();
  const cache = {
    match: async url => cached.get(url)?.clone(), delete: async url => cached.delete(url),
    put: async (url, response) => { cached.set(url, new Response(await response.arrayBuffer(), { headers: response.headers })); },
  };
  const hash = async body => Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(body))).toString('base64url');
  const downloads = [];
  let offset = 0;
  class Clock extends Date { static now() { return Date.now() + offset; } }
  const fetch = async request => {
    const url = new URL(request.url ?? request);
    if (url.pathname === '/api/content-hashes') {
      const paths = url.searchParams.getAll('u').filter(path => server.hashes !== false && server[path] !== undefined);
      return Response.json(Object.fromEntries(await Promise.all(paths.map(async path =>
        [path, { sha256: await hash(server[path]), size: server.sizes?.[path] ?? server[path].length, type: 'text/javascript' }]))));
    }
    if (url.pathname === '/api/content-hashes/game') {
      await server.listed;
      return Response.json({ files: server.lists[url.searchParams.get('path')].map(path => ({ path, size: server[path].length })) });
    }
    downloads.push([url.pathname + url.search, request.cache]);
    if (server.status) return new Response('gateway page', { status: server.status });
    // The server marks a site file it sends under another release's stamp like this.
    if (server.stamp && url.searchParams.get('v') !== server.stamp) {
      return new Response(server[url.pathname], { headers: { 'content-type': 'text/javascript', 'cache-control': 'no-store' } });
    }
    return new Response(server[url.pathname], { headers: {
      'content-type': 'text/javascript', 'content-length': server[url.pathname].length, 'cache-control': 'public, max-age=300', 'x-webgfa-offline': 'asset',
    } });
  };
  const handlers = {};
  const client = { id: 'game', type: 'window', url: origin + '/games/downloaded/1/' };
  const self = {
    location: { origin }, navigator: {}, addEventListener(type, callback) { handlers[type] = callback; },
    clients: { matchAll: async () => [], get: async () => client },
  };
  runInNewContext(source, { self, URL, URLSearchParams, Headers, Request, Response, Blob, Date: Clock, TransformStream, crypto, btoa, atob,
    indexedDB: { open: () => settle(db) }, caches: { open: async () => cache }, fetch, setTimeout, clearTimeout, AbortSignal });
  self.webgfaOffline.install();
  const load = async path => {
    let response, jobs;
    handlers.fetch({ request: new Request(origin + path), clientId: 'game', respondWith(value) { response = value; }, waitUntil(value) { jobs = value; } });
    const text = await (await response).text();
    await jobs;
    return text;
  };
  // Opens a page and returns the background work, which can take longer than the page.
  const open = async path => {
    let response, jobs;
    handlers.fetch({ request: { url: origin + path, method: 'GET', headers: new Headers(), mode: 'navigate' }, clientId: '', resultingClientId: path,
      respondWith(value) { response = value; }, waitUntil(value) { jobs = value; } });
    await response;
    return { jobs };
  };
  return { load, open, downloads, stores, cached, wait(ms) { offset += ms; } };
}

test('a changed game file reaches players who have it saved, and unchanged files are not downloaded again', async () => {
  const path = '/games/downloaded/1/game.js';
  const server = { [path]: 'version 1' };
  const worker = await storingWorker(server);
  assert.equal(await worker.load(path), 'version 1');
  worker.wait(600_000);
  assert.equal(await worker.load(path), 'version 1');
  assert.equal(worker.downloads.length, 1, 'an unchanged file costs no download');
  server[path] = 'version 2';
  worker.wait(600_000);
  assert.equal(await worker.load(path), 'version 1', 'the saved copy answers first');
  assert.equal(await worker.load(path), 'version 2');
  // The HTTP cache may still hold the old bytes, so the refresh must check with the server.
  assert.deepEqual(worker.downloads.slice(1), [[path, 'no-cache']]);
});

test('a saved file without a checksum is compared by size', async () => {
  const path = '/games/downloaded/1/big.data';
  // Too big for a checksum as far as the worker knows.
  const size = 200 * 1024 * 1024;
  const server = { [path]: 'old bytes', sizes: { [path]: size } };
  const worker = await storingWorker(server);
  await worker.load(path);
  const entry = worker.stores.entries.get(origin + path);
  assert.equal(entry.sha256, undefined);
  entry.size = size;
  worker.wait(600_000);
  await worker.load(path);
  assert.equal(worker.downloads.length, 1);
  server.sizes[path] = size + 1;
  worker.wait(600_000);
  await worker.load(path);
  assert.equal(worker.downloads.length, 2);
});

test('a file the server has no checksum for keeps its saved copy', async () => {
  const path = '/games/downloaded/1/game.js';
  const worker = await storingWorker({ [path]: 'version 1', hashes: false });
  await worker.load(path);
  worker.wait(600_000);
  assert.equal(await worker.load(path), 'version 1');
  assert.equal(worker.downloads.length, 1);
});

test('a stamped game file is saved once, and a new stamp loads the new file at once', async () => {
  const path = '/games/downloaded/1/game.js';
  const stamped = async () => path + '?v=' + createHash('sha256').update(server[path]).digest('hex').slice(0, 10);
  const server = { [path]: 'version 1' };
  const worker = await storingWorker(server);
  // Saved before pages had stamps, or by the download of the whole game.
  await worker.load(path);
  const first = await stamped();
  assert.equal(await worker.load(first), 'version 1');
  assert.equal(worker.downloads.length, 1, 'the same bytes are not downloaded again');
  server[path] = 'version 2';
  const second = await stamped();
  server.status = 502;
  assert.equal(await worker.load(second), 'version 1', 'the saved copy is better than an error');
  server.status = 0;
  assert.equal(await worker.load(second), 'version 2');
  assert.equal(await worker.load(second), 'version 2');
  assert.deepEqual(worker.downloads.map(([url]) => url), [path, second, second]);
  assert.deepEqual([...worker.stores.entries.keys()], [origin + path]);
  assert.deepEqual([...worker.cached.keys()], [origin + path]);
});

test('a stamped game file saved without a checksum is not downloaded on every visit', async () => {
  const path = '/games/downloaded/1/game.js';
  const worker = await storingWorker({ [path]: 'version 1', hashes: false });
  for (let i = 0; i < 3; i++) assert.equal(await worker.load(path + '?v=0123456789'), 'version 1');
  assert.equal(worker.downloads.length, 1);
});

test('a new stamp loads the new file even when the saved one has no checksum', async () => {
  const path = '/games/downloaded/1/game.js';
  const server = { [path]: 'version 1', hashes: false };
  const worker = await storingWorker(server);
  await worker.load(path + '?v=0123456789');
  // The checksum lookup only failed that once. The new file has the same size.
  Object.assign(server, { [path]: 'version 2', hashes: true });
  const stamped = path + '?v=' + createHash('sha256').update('version 2').digest('hex').slice(0, 10);
  assert.equal(await worker.load(stamped), 'version 2');
  assert.equal(await worker.load(stamped), 'version 2');
  assert.equal(worker.downloads.length, 2);
});

test('a new version of a site file replaces the saved old one', async () => {
  const site = '/assets/js/site.js', other = '/assets/js/site.js.map';
  const server = { [site]: 'first release', [other]: 'map' };
  const worker = await storingWorker(server);
  await worker.load(site + '?v=aaaaaaaa');
  await worker.load(site + '?v=aaaaaaaa&debug=1');
  await worker.load(other + '?v=aaaaaaaa');
  server[site] = 'the second release';
  assert.equal(await worker.load(site + '?v=bbbbbbbb'), 'the second release');
  const kept = [site + '?v=aaaaaaaa&debug=1', other + '?v=aaaaaaaa', site + '?v=bbbbbbbb'].map(path => origin + path);
  assert.deepEqual([...worker.stores.entries.keys()], kept);
  assert.deepEqual([...worker.cached.keys()], kept);
  // Hashes point only at files that are still saved.
  for (const { url } of worker.stores.byHash.values()) assert.ok(kept.includes(url), url);
});

test('undoing a release brings the old site file back, also after a late request during that release', async () => {
  const site = '/assets/js/site.js';
  const good = site + '?v=aaaaaaaaaa', broken = site + '?v=bbbbbbbbbb';
  const server = { [site]: 'release A', stamp: 'aaaaaaaaaa' };
  const worker = await storingWorker(server);
  assert.equal(await worker.load(good), 'release A');
  Object.assign(server, { [site]: 'release B is broken', stamp: 'bbbbbbbbbb' });
  assert.equal(await worker.load(broken), 'release B is broken');
  // A tab that is still open from release A.
  assert.equal(await worker.load(good), 'release B is broken');
  assert.deepEqual([...worker.stores.entries.keys()], [origin + broken]);
  Object.assign(server, { [site]: 'release A', stamp: 'aaaaaaaaaa' });
  assert.equal(await worker.load(good), 'release A');
  assert.equal(await worker.load(good), 'release A');
  assert.equal(worker.downloads.length, 4, 'the right file is saved again');
  assert.deepEqual([...worker.stores.entries.keys()], [origin + good]);
});

test('two games of one bundle opened in a row are both saved', async () => {
  const bundle = '/games/bundle-files/7477dd7d84c88fb783f9/';
  const pages = ['tube-jumpers', 'tunnel-rush'].map(game => bundle + game + '/index.html');
  const files = pages.map(page => page.replace('index.html', 'game.js'));
  let list;
  const server = { listed: new Promise(done => { list = done; }), lists: { [pages[0]]: [files[0]], [pages[1]]: [files[1]] } };
  for (const path of [...pages, ...files]) server[path] = path;
  const worker = await storingWorker(server);
  const first = await worker.open(pages[0]);
  const second = await worker.open(pages[1]);
  // Both games are open while the first list is still on its way.
  setTimeout(list, 50);
  await Promise.all([first.jobs, second.jobs]);
  for (const path of files) assert.ok(worker.stores.entries.has(origin + path), path);
});
