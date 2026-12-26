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
    for (const status of [502, 503, 504, 520, 522, 524, 529, 530]) {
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
  for (const status of [401, 403, 404, 429, 500, 501, 505, 519, 531]) {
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
// Pass the stores and the cache of an earlier worker to start one that finds them on the device.
async function storingWorker(server, { launcher = false, device, wait = ms => ms } = {}) {
  const stores = device?.stores ?? Object.fromEntries(['byHash', 'entries', 'games', 'peers'].map(name => [name, new Map()]));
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
  // An open cache keeps working after it is deleted, but nothing can find its files by name.
  const openCache = (cached = new Map()) => ({
    cached, match: async url => cached.get(url)?.clone(), delete: async url => cached.delete(url), keys: async () => [...cached.keys()].map(url => ({ url })),
    put: async (url, response) => { cached.set(url, new Response(await response.arrayBuffer(), { headers: response.headers })); },
  });
  let current = device && openCache(device.cached);
  const caches = {
    open: async () => current ??= openCache(), match: async url => current?.match(url),
  };
  const hash = async body => Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(body))).toString('base64url');
  const downloads = [], lookups = [];
  let offset = 0;
  class Clock extends Date { static now() { return Date.now() + offset; } }
  const fetch = async request => {
    const url = new URL(request.url ?? request);
    if (url.pathname === '/api/content-hashes') {
      lookups.push(url.searchParams.getAll('u'));
      await server.hashed;
      const paths = url.searchParams.getAll('u').filter(path => server.hashes !== false && server[path] !== undefined);
      return Response.json(Object.fromEntries(await Promise.all(paths.map(async path =>
        [path, { sha256: await hash(server[path]), size: server.sizes?.[path] ?? server[path].length, type: 'text/javascript' }]))));
    }
    if (url.pathname === '/api/content-hashes/game') {
      await server.listed;
      const files = server.lists?.[url.searchParams.get('path')];
      if (!files) return new Response(null, { status: 404 });
      return Response.json({ files: await Promise.all(files.map(async path => ({ path, size: server[path].length,
        ...(server.listHashes ? { sha256: await hash(server[path]), type: 'text/javascript' } : {}) }))) });
    }
    if (url.pathname === '/offline-page.html') return new Response(null, { status: 404 });
    downloads.push([url.pathname + url.search, request.cache]);
    await server.sending?.(url.pathname, downloads.length);
    if (server.status) return new Response('gateway page', { status: server.status });
    if (server[url.pathname] === undefined) return new Response('missing', { status: 404 });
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
    indexedDB: { open: () => settle(db) }, caches, fetch, setTimeout: (run, ms, ...args) => setTimeout(run, wait(ms), ...args), clearTimeout, AbortSignal });
  if (launcher) {
    const proxy = self.webgfaOffline.launcher(origin, request => fetch(request));
    handlers.fetch = event => { if (proxy.eligible(event.request)) event.respondWith(proxy.respond(event)); };
  } else self.webgfaOffline.install();
  // Asks for a file from inside a game, and returns the answer and the background work.
  const ask = async (path, headers) => {
    let response, jobs;
    handlers.fetch({ request: new Request(origin + path, { headers }), clientId: 'game', respondWith(value) { response = value; }, waitUntil(value) { jobs = value; } });
    return { response: await response, jobs };
  };
  const load = async path => {
    const { response, jobs } = await ask(path);
    const text = await response.text();
    await jobs;
    return text;
  };
  // What every page does once it runs.
  const visit = path => {
    let jobs;
    handlers.message({ data: { type: 'webgfa-offline-visit' }, source: { id: 'page', url: origin + path }, ports: [], waitUntil(value) { jobs = value; } });
    return jobs;
  };
  // Opens a page and returns the background work, which can take longer than the page.
  const open = async path => {
    let response, jobs;
    handlers.fetch({ request: { url: origin + path, method: 'GET', headers: new Headers(), mode: 'navigate' }, clientId: '', resultingClientId: path,
      respondWith(value) { response = value; }, waitUntil(value) { jobs = value; } });
    await response;
    return { jobs };
  };
  return { ask, load, open, visit, downloads, lookups, stores, get cached() { return current?.cached ?? new Map(); },
    wipe() { current = undefined; }, recreate: caches.open, deliveries: () => self.webgfaDeliveries, wait(ms) { offset += ms; } };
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

test('a part of a stamped game file comes from the version the page asks for', async () => {
  const path = '/games/downloaded/1/game.js';
  const stamped = text => path + '?v=' + createHash('sha256').update(text).digest('hex').slice(0, 10);
  const server = { [path]: 'version 1' };
  const worker = await storingWorker(server);
  await worker.load(stamped('version 1'));
  const part = async text => {
    const { response } = await worker.ask(stamped(text), { range: 'bytes=8-8' });
    return [response.status, await response.text()];
  };
  assert.deepEqual(await part('version 1'), [206, '1']);
  assert.equal(worker.downloads.length, 1, 'the saved copy answers for its own version');
  server[path] = 'version 2';
  // This server ignores ranges and sends the whole file, which a browser accepts.
  assert.deepEqual(await part('version 2'), [200, 'version 2']);
  server.status = 502;
  assert.deepEqual(await part('version 2'), [206, '1'], 'the saved copy is better than an error');
  server.status = 416;
  assert.equal((await part('version 2'))[0], 416, 'the new version can be too short for that part');
  server.sending = () => { throw new TypeError('offline'); };
  assert.deepEqual(await part('version 2'), [206, '1']);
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

test('games are saved again after a page deletes every cache of the site', async () => {
  const game = '/games/downloaded/1/', other = '/games/downloaded/2/';
  const server = { [game]: 'page', [other]: 'page', [game + 'game.js']: 'game one', [game + 'art.png']: 'art', [other + 'game.js']: 'game two' };
  server.lists = { [game]: [game + 'game.js', game + 'art.png'], [other]: [other + 'game.js'] };
  // The home page opens the cache by name, which makes a new, empty one.
  for (const recreated of [false, true]) {
    const worker = await storingWorker(server);
    await worker.visit(game);
    await worker.visit(other);
    assert.equal(worker.cached.size, 3);
    worker.wipe();
    if (recreated) await worker.recreate();
    // A file the page asks for before the worker has looked goes into the deleted cache.
    await (await worker.open(game)).jobs;
    await worker.visit(game);
    const saved = [game + 'art.png', game + 'game.js'].map(path => origin + path);
    assert.deepEqual([...worker.cached.keys()].sort(), saved);
    assert.deepEqual([...worker.stores.entries.keys()].sort(), saved, 'the index lists only what is there');
    assert.deepEqual([...worker.stores.games.keys()], [game]);
    assert.ok([...worker.stores.byHash.values()].every(({ url }) => saved.includes(url)));
    server.status = 530;
    assert.equal(await worker.load(game + 'game.js'), 'game one');
    server.status = 0;
  }
});

test('an update to a new worker keeps saved games, and one that starts after a wipe forgets them', async () => {
  const game = '/games/downloaded/1/', file = game + 'game.js';
  const server = { [game]: 'page', [file]: 'game one', lists: { [game]: [file] } };
  const old = await storingWorker(server);
  await old.visit(game);
  const next = await storingWorker(server, { device: old });
  await next.visit(game);
  // Both workers can answer for a while.
  assert.equal(await old.load(file), 'game one');
  assert.equal(await next.load(file), 'game one');
  assert.deepEqual([...old.downloads, ...next.downloads].filter(([path]) => path === file).length, 1);
  assert.deepEqual([...next.stores.entries.keys()], [origin + file]);
  const wiped = await storingWorker(server, { device: { stores: old.stores, cached: new Map() } });
  server.status = 502;
  await wiped.visit('/');
  assert.equal(wiped.stores.entries.size, 0);
  assert.equal(wiped.stores.games.size, 0);
});

test('saved files answer when the gateway does, and a file that was never saved gets one request', async () => {
  const site = '/assets/js/site.js', games = '/games/99v-games/emu/cdn.json', missing = '/assets/js/other.js';
  for (const launcher of [false, true]) {
    for (const status of [502, 521, 530]) {
      const server = { [site]: 'site', [games]: '{"games":[]}' };
      const worker = await storingWorker(server, { launcher });
      await worker.load(site + '?v=aaaaaaaaaa');
      await worker.load(games);
      server.status = status;
      assert.equal(await worker.load(site + '?v=bbbbbbbbbb'), 'site');
      assert.equal(await worker.load(games), '{"games":[]}');
      const before = worker.downloads.length;
      const { response } = await worker.ask(missing);
      assert.equal(response.status, status);
      assert.equal(await response.text(), 'gateway page');
      assert.equal(worker.downloads.length, before + 1);
      assert.equal(worker.cached.has(origin + missing), false);
    }
  }
  const server = { [site]: 'site' };
  const worker = await storingWorker(server);
  await worker.load(site + '?v=aaaaaaaaaa');
  server.status = 500;
  assert.equal((await worker.ask(site + '?v=bbbbbbbbbb')).response.status, 500);
});

test('the saved game list follows the site', async () => {
  const list = '/assets/json/public-catalog.json';
  const server = { [list]: 'old games' };
  const worker = await storingWorker(server);
  const asked = () => worker.downloads.filter(([path]) => path === list).length;
  const saved = () => worker.cached.get(origin + list).clone().text();
  await worker.visit('/');
  server[list] = 'old games and a new one';
  await worker.visit('/');
  assert.equal(asked(), 1);
  worker.wait(24 * 3600_000);
  await worker.visit('/');
  assert.equal(asked(), 2);
  assert.equal(await saved(), 'old games and a new one');
  worker.wait(24 * 3600_000);
  server.status = 502;
  await worker.visit('/');
  assert.equal(asked(), 3);
  assert.equal(await saved(), 'old games and a new one', 'a failed refresh keeps the saved list');
});

test('a file with special characters in its name is downloaded once and works offline', async () => {
  const game = '/games/downloaded/1/';
  const names = ['lib@2.js', '$Chara.png', 'song [hq].mp3', 'a,b.png'];
  const listed = names.map(name => game + encodeURIComponent(name));
  const server = { [game]: 'page', lists: { [game]: listed } };
  // As a browser writes them, and as the list does.
  for (const path of [...names.map(name => new URL(origin + game + name).pathname), ...listed]) server[path] = 'bytes';
  const worker = await storingWorker(server);
  await worker.visit(game);
  assert.equal(worker.downloads.length - worker.downloads.filter(([path]) => path.startsWith('/assets/') || !path.startsWith('/games/')).length, 4);
  worker.downloads.length = 0;
  for (const offline of [false, true]) {
    server.status = offline ? 502 : 0;
    for (const name of names) {
      assert.equal(await worker.load(game + name), 'bytes', name);
      assert.equal(await worker.load(game + encodeURIComponent(name)), 'bytes', name);
    }
  }
  assert.deepEqual(worker.downloads, []);
  // Saved by the worker before this one, under the address as the game wrote it.
  const raw = origin + game + 'old@1.js';
  worker.cached.set(raw, new Response('old copy'));
  worker.stores.entries.set(raw, { size: 8, type: 'text/javascript', games: [game], stored: Date.now() });
  const next = await storingWorker(server, { device: worker });
  assert.equal(await next.load(game + 'old@1.js'), 'old copy');
  // Pages ask for their own scripts with a stamp. The old worker saved those without it. The site is still down.
  assert.equal(await next.load(game + 'old@1.js?v=0123456789'), 'old copy');
});

test('a file asked for with the time in its address is saved once and works offline', async () => {
  const art = '/games/babel-tower/art/art2.json', wrapper = '/games/99v-games/data.json';
  const server = { [art]: 'art', [wrapper]: 'game' };
  const worker = await storingWorker(server);
  for (const query of ['?1766500000000', '?1766500000001', '?_=1766500000002', '?t=0.8437', '']) assert.equal(await worker.load(art + query), 'art');
  assert.deepEqual([...worker.cached.keys()], [origin + art]);
  assert.deepEqual(worker.downloads.map(([path]) => path), [art + '?1766500000000']);
  // These choose what the file is about.
  for (const query of ['?id=1766500000000', '?id=1766500000001', '?level=2']) await worker.load(wrapper + query);
  assert.deepEqual([...worker.cached.keys()].slice(1), ['?id=1766500000000', '?id=1766500000001', '?level=2'].map(query => origin + wrapper + query));
  server.status = 502;
  assert.equal(await worker.load(art + '?1766599999999'), 'art');
});

test('a game does not download a file again that is already on its way', async () => {
  const game = '/games/downloaded/1/', file = game + 'game.js';
  const start = async (sending, wait) => {
    const started = Promise.withResolvers();
    const server = { [game]: 'page', [file]: 'bytes', lists: { [game]: [file] },
      async sending(path, count) { if (path === file) { started.resolve(); await sending(server, count); } } };
    const worker = await storingWorker(server, { wait });
    const jobs = worker.visit(game);
    await started.promise;
    worker.downloads.length = 0;
    return { worker, jobs, server };
  };
  let send;
  const sent = new Promise(done => { send = done; });
  let { worker, jobs } = await start(() => sent);
  const answer = worker.load(file);
  setTimeout(send, 30);
  assert.equal(await answer, 'bytes');
  await jobs;
  assert.deepEqual(worker.downloads, []);

  // The background download fails, so the game downloads the file itself.
  let broken = true;
  ({ worker, jobs } = await start(async server => {
    if (!broken) return void (server.status = 0);
    broken = false;
    server.status = 502;
    await new Promise(done => setTimeout(done, 30));
  }));
  assert.equal(await worker.load(file), 'bytes');
  assert.equal(worker.downloads.length, 1);
  await jobs;

  // It takes very long. The game gets its own copy after 20 seconds, 20 ms here.
  let first = true, finish;
  ({ worker, jobs } = await start(() => first && (first = false, new Promise(done => { finish = done; })), ms => ms / 1000));
  const { response } = await worker.ask(file);
  assert.equal(await response.text(), 'bytes');
  assert.equal(worker.downloads.length, 1);
  finish();
  await jobs;
});

test('checksums for many files are asked for at the same time', async () => {
  let answer;
  const server = { hashed: new Promise(done => { answer = done; }) };
  const paths = Array.from({ length: 60 }, (_, i) => `/games/downloaded/1/${i}.png`);
  for (const path of paths) server[path] = 'image ' + path;
  const worker = await storingWorker(server);
  const loads = paths.map(path => worker.load(path));
  await new Promise(done => setTimeout(done, 100));
  assert.deepEqual(worker.lookups.map(paths => paths.length), [24, 24, 12]);
  assert.equal(new Set(worker.lookups.flat()).size, 60);
  answer();
  await Promise.all(loads);
  const { entries } = worker.stores;
  for (const path of paths) assert.equal(entries.get(origin + path).sha256, createHash('sha256').update(server[path]).digest('base64url'));
});

test('saving a game takes the checksums from its file list', async () => {
  const game = '/games/downloaded/1/', files = Array.from({ length: 10 }, (_, i) => game + i + '.js');
  for (const listHashes of [true, false]) {
    const server = { [game]: 'page', lists: { [game]: files }, listHashes };
    for (const path of files) server[path] = 'script ' + path;
    const worker = await storingWorker(server);
    await worker.visit(game);
    assert.equal(worker.lookups.flat().filter(path => files.includes(path)).length, listHashes ? 0 : 10);
    for (const path of files) {
      const { sha256, type } = worker.stores.entries.get(origin + path);
      assert.deepEqual([sha256, type], [createHash('sha256').update(server[path]).digest('base64url'), 'text/javascript']);
    }
  }
});

test('a slow download never holds the worker past the time the browser allows', async () => {
  const game = '/games/downloaded/1/', file = game + 'big.data';
  const server = { [game]: 'page', [file]: 'bytes', lists: { [game]: [file] }, sending: path => path === file ? new Promise(() => {}) : undefined };
  const waits = [];
  // Four minutes are 24 ms here.
  const worker = await storingWorker(server, { wait: ms => { waits.push(ms); return ms / 10_000; } });
  await worker.visit(game);
  await (await worker.open(game)).jobs;
  assert.equal(waits.filter(ms => ms === 240_000).length, 2);
  assert.ok(Math.max(...waits) < 300_000);
  assert.equal(worker.stores.entries.has(origin + file), false);
});

test('a redirect the browser follows itself is not logged as failed', async () => {
  const log = (await storingWorker({})).deliveries();
  for (const type of ['opaqueredirect', 'opaque', 'error']) log.record(origin + '/' + type, 'network', { type, status: 0, url: '', headers: new Headers() });
  assert.deepEqual([...log.list()].map(({ source }) => source), ['server', 'server', 'failed']);
});
