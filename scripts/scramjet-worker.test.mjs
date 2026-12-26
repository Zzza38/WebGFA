// Run with node --test scripts/scramjet-worker.test.mjs.
// Runs static/scramjet/sw.js with the real Scramjet, with made-up windows and a made-up bare-mux SharedWorker.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test, { after } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createContext, runInContext } from 'node:vm';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const scramjetSource = read('node_modules/@mercuryworkshop/scramjet/dist/scramjet.all.js');
const source = read('static/scramjet/sw.js');
const origin = 'https://site.test';

// An open port keeps this process running.
const channels = [];
after(() => { for (const { port1, port2 } of channels) { port1.close(); port2.close(); } });
function Channel() {
  const channel = new MessageChannel();
  channels.push(channel);
  return channel;
}

function worker() {
  const jars = new Map(), listeners = [];
  let windows = [], cut, ready = false, full = false, failing;
  const request = result => {
    const req = { result };
    queueMicrotask(() => req.onsuccess?.());
    return req;
  };
  // Scramjet's own database never opens. The worker keeps its cookies in another one.
  const closed = { addEventListener() {}, then: () => new Promise(() => {}) };
  const indexedDB = { open: name => name === '$scramjet' ? closed : request({ close() {}, transaction() {
    const tx = { objectStore: () => ({ get: key => request(jars.get(key)), put(value, key) {
      const once = failing;
      failing = undefined;
      once?.();
      if (full || once) throw new DOMException('Full', 'QuotaExceededError');
      return request(jars.set(key, value) && key);
    } }) };
    setTimeout(() => tx.oncomplete?.());
    return tx;
  } }) };
  const nothing = class { addEventListener() {} postMessage() {} };
  const scope = {
    URL, Headers, Request, Response, TextEncoder, TextDecoder, WebAssembly, crypto, atob, btoa, performance, clearTimeout,
    // Scramjet's own bare-mux client starts asking every page for a port. The tests answer its requests themselves.
    setTimeout: (...args) => ready ? setTimeout(...args) : undefined,
    MessageChannel: Channel, MessagePort, EventTarget, Event, MessageEvent, WebSocket, indexedDB, fetch() {}, console: { log() {}, warn() {}, error() {}, debug() {} },
    IDBRequest: nothing, IDBDatabase: nothing, IDBTransaction: nothing, IDBObjectStore: nothing, IDBIndex: nothing, IDBCursor: nothing,
    CloseEvent: nothing, Worker: nothing, SharedWorker: nothing, BroadcastChannel: nothing, navigator: { serviceWorker: new nothing() },
    localStorage: { 'bare-mux-path': '/x' }, location: new URL(origin + '/scramjet/sw.js'),
    addEventListener(type, run) { if (type === 'message') listeners.push(run); },
    clients: { matchAll: () => ready ? Promise.resolve(windows) : new Promise(() => {}) },
  };
  scope.self = scope;
  createContext(scope);
  scope.importScripts = () => {
    runInContext(scramjetSource, scope);
    // Scramjet's network client. Tests answer for the website.
    const { ScramjetServiceWorker } = scope.$scramjetLoadWorker();
    scope.$scramjetLoadWorker = () => ({ ScramjetServiceWorker: class extends ScramjetServiceWorker {
      constructor() {
        super();
        this.client = { fetch: async (...args) => cut(...args) };
      }
    } });
  };
  const api = runInContext(source + '\n;({ scramjet, ensureTransport, datedCookie, PAGE_PATCH, toolPage, TRANSPORT_HOST, forget() { checkedAt = 0; }, state: () => transportState })', scope);
  ready = true;
  const store = api.scramjet.cookieStore;
  const send = (url, fromJs = false) => store.getCookies(new URL(url), fromJs);
  return { ...api, store, send, set: (url, ...cookies) => store.setCookies(cookies, new URL(url)), jars,
    fill(value) { full = value; }, failOnce(run) { failing = run; }, website(answer) { cut = answer; }, open(...list) { windows = list; },
    // A message from a tool page, as app sign-in sync sends them.
    postMessage(data, ports) {
      const event = { data: structuredClone(data), ports, source: { url: origin + '/tools/instagram/' }, waitUntil() {} };
      for (const run of listeners) run(event);
    } };
}

test('Max-Age deletes a cookie and ends it on time', async () => {
  const { set, send, store, jars } = worker();
  const site = 'https://www.example.com/';
  set(site, 'gone=1; Path=/', 'short=1; Max-Age=1', 'long=1; max-age=99999999999999', 'both=1; Expires=Fri, 01 Jan 2100 00:00:00 GMT; Max-Age=0; Path=/',
    'kept=1; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=3600', 'odd=1; Max-Age=soon', 'text=max-age=0', 'session=1');
  assert.equal(send(site), 'gone=1; short=1; long=1; kept=1; odd=1; text=max-age=0; session=1');
  set(site, 'gone=; Max-Age=0; Path=/');
  await sleep(2100);
  assert.equal(send(site), 'long=1; kept=1; odd=1; text=max-age=0; session=1');
  const after = Object.values(store.cookies).find(cookie => cookie.name === 'long').expires;
  assert.ok(new Date(after) > Date.now() + 300 * 86400_000);
  // The saved jar has the dates too.
  await sleep(50);
  assert.ok(Object.values(JSON.parse(jars.get('cookies'))).some(cookie => cookie.name === 'kept' && cookie.expires));
});

test('a proxied page dates the cookies its scripts set', () => {
  const { PAGE_PATCH } = worker();
  const written = [];
  class Document { get cookie() { return 'read'; } set cookie(value) { written.push(value); } }
  const document = new Document();
  const scope = createContext({ Document, document, Location: class {}, Date, URL, XMLHttpRequest: class { open() {} } });
  scope.self = scope;
  runInContext(PAGE_PATCH.replace(/^<script>|<\/script>$/g, ''), scope);
  document.cookie = 'sess=; Max-Age=0';
  document.cookie = 'plain=1; Path=/';
  assert.deepEqual(written, ['sess=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT', 'plain=1; Path=/']);
  assert.equal(document.cookie, 'read');
});

// A browser with the real app sign-in sync (static/assets/js/app-logins.js). The server keeps one copy, as
// src/app-logins.ts does.
function syncServer() {
  const server = { copy: null, uploads: 0 };
  server.fetch = async (path, { method = 'GET', body } = {}) => {
    const url = new URL(path, origin);
    if (url.pathname === '/api/app-logins') return Response.json({ apps: {}, owner: 'player-id' });
    if (method === 'GET') return server.copy ? Response.json(server.copy) : new Response('{}', { status: 404 });
    if ((server.copy?.updatedAt ?? 0) > Number(url.searchParams.get('base'))) return Response.json({}, { status: 409 });
    server.uploads++;
    server.copy = { blob: JSON.parse(body), updatedAt: Math.max(Date.now(), (server.copy?.updatedAt ?? 0) + 1) };
    return Response.json({ updatedAt: server.copy.updatedAt });
  };
  return server;
}
async function syncedDevice(server, key) {
  const proxy = worker(), saved = new Map();
  const request = result => {
    const req = { result };
    queueMicrotask(() => req.onsuccess?.());
    return req;
  };
  const scope = createContext({
    fetch: server.fetch, crypto, CryptoKey, TextEncoder, TextDecoder, AbortSignal, MessageChannel: Channel, setTimeout, clearTimeout, btoa, atob, console,
    indexedDB: { open: () => request({ close() {}, transaction() {
      const tx = { objectStore: () => ({ get: () => request({ key }), openKeyCursor: () => request(null) }) };
      setTimeout(() => tx.oncomplete());
      return tx;
    } }) },
    localStorage: { get length() { return saved.size; }, key: i => [...saved.keys()][i], getItem: name => saved.get(name) ?? null,
      setItem(name, value) { saved.set(name, String(value)); }, removeItem(name) { saved.delete(name); } },
  });
  scope.self = scope;
  runInContext(read('static/assets/js/app-logins.js'), scope);
  const sync = scope.WebGFAAppLogins.appSync({ app: 'instagram', name: 'Instagram', domains: ['instagram.com'], ui: { username: 'player', setStatus() {} } });
  await sync.prepare();
  await sync.restore({ active: proxy });
  return { ...proxy, push: () => sync.push() };
}

test('a site that sends a cookie again does not undo a newer sign-in or sign-out from another device', async () => {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const site = 'https://www.instagram.com/';
  const nextDate = () => sleep(1100); // Dates have whole seconds.
  // All of them end before a failure is reported: open ports keep this process running.
  const results = await Promise.allSettled(['', '; Secure; HttpOnly', '; Expires=Fri, 01 Jan 2100 00:00:00 GMT'].map(async flags => {
    const cookie = value => `sid=${value}; Path=/; Max-Age=3600${flags}`;
    const held = device => device.send(site).split('; ').sort().join('; ');
    const server = syncServer();
    const first = await syncedDevice(server, key);
    first.set(site, cookie('old'));
    await first.push();
    const second = await syncedDevice(server, key);
    assert.equal(held(second), 'sid=old');
    const { expires } = Object.values(second.store.cookies)[0];
    assert.ok(Math.abs(new Date(expires) - Date.now() - 3600_000) < 5000, 'it ends on the other device too');

    second.set(site, cookie('new'));
    await second.push();
    await nextDate();
    first.set(site, cookie('old'), 'other=1; Path=/');
    await first.push();
    assert.equal(held(first), 'other=1; sid=new', 'only what changed on this device is put back');
    const { uploads } = server;
    await nextDate();
    first.set(site, cookie('new'));
    await first.push();
    assert.equal(server.uploads, uploads, 'the same cookie with a later date is not uploaded again');

    // A device that only has its cookies from the copy did not change them either.
    const third = await syncedDevice(server, key);
    first.set(site, cookie('newest'));
    await first.push();
    third.set(site, 'more=1; Path=/');
    await third.push();
    assert.equal(held(third), 'more=1; other=1; sid=newest');

    await first.push();
    third.set(site, 'sid=; Path=/; Max-Age=0');
    await third.push();
    await nextDate();
    first.set(site, cookie('newest'), 'last=1; Path=/');
    await first.push();
    assert.equal(held(await syncedDevice(server, key)), 'last=1; more=1; other=1', 'signed out everywhere');
  }));
  for (const { reason } of results) if (reason) throw reason;
});

test('a clear that could not be saved puts the old cookies back, and a newer sign-in stays for the visit', async () => {
  const device = worker();
  const ask = message => new Promise(done => {
    const { port1, port2 } = Channel();
    port1.onmessage = event => done(event.data);
    device.postMessage({ type: 'webgfa-app-cookies', domains: ['instagram.com'], ...message }, [port2]);
  });
  const site = 'https://www.instagram.com/', held = () => device.send(site).split('; ').sort().join('; ');
  const cookies = { x: { name: 'sid', value: 'copy', domain: '.instagram.com', path: '/' } };
  device.set(site, 'sid=first; Domain=.instagram.com; Path=/', 'theme=dark; Path=/');
  device.set('https://www.example.com/', 'other=1; Path=/');
  await sleep(20);
  device.fill(true);
  // Two tabs of the next account at once, and a request between them.
  const answers = [ask({ op: 'replace', cookies: {} }), ask({ op: 'get' }), ask({ op: 'replace', cookies: {} })];
  const [first, between, second] = await Promise.all(answers);
  assert.deepEqual([first.ok, second.ok], [false, false]);
  assert.ok(Object.values(between.cookies).some(cookie => cookie.value === 'first'));
  assert.equal(held(), 'sid=first; theme=dark');
  assert.equal(device.send('https://www.example.com/'), 'other=1');
  device.fill(false);
  // Storage has room again just after the failed save, while a site's cookie has another save waiting.
  const refused = ask({ op: 'replace', cookies: {} });
  device.failOnce(() => device.set(site, 'theme=blue; Path=/'));
  assert.equal((await refused).ok, false);
  await sleep(50);
  assert.equal(held(), 'sid=first; theme=blue');
  assert.deepEqual(Object.values(JSON.parse(device.jars.get('cookies'))).map(cookie => cookie.value).sort(), ['1', 'blue', 'first']);
  // The account's own newer sign-in from another device.
  device.fill(true);
  assert.equal((await ask({ op: 'replace', cookies })).ok, false);
  assert.equal(held(), 'sid=copy');
  device.fill(false);
  assert.equal((await ask({ op: 'replace', cookies })).ok, true);
  assert.equal(held(), 'sid=copy');
  assert.deepEqual(Object.values(JSON.parse(device.jars.get('cookies'))).map(cookie => cookie.value).sort(), ['1', 'copy']);
});

test('a cookie goes to its own domain and the hosts under it, not to names that end the same way', () => {
  const { set, send, store } = worker();
  set('https://www.instagram.com/', 'sessionid=IG; Domain=.instagram.com; Path=/; Secure; HttpOnly');
  set('https://www.amazon.com/', 'at-main=AMZ; Domain=amazon.com; Path=/', 'host=only; Path=/');
  set('https://www.instagram.com/', 'old=1; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/');
  for (const host of ['scontent-lga3-1.cdninstagram.com', 'static.cdninstagram.com', 'm.media-amazon.com', 'static.siege-amazon.com']) {
    assert.equal(send(`https://${host}/x`), '', host);
  }
  assert.equal(Object.keys(store.cookies).length, 4);
  assert.equal(send('https://i.instagram.com/api'), 'sessionid=IG');
  assert.equal(send('https://instagram.com/'), 'sessionid=IG');
  assert.equal(send('https://www.instagram.com/', true), '', 'scripts never see an HttpOnly cookie');
  assert.equal(send('https://www.amazon.com/'), 'at-main=AMZ; host=only');
  assert.deepEqual(Object.values(store.cookies).map(cookie => cookie.name), ['sessionid', 'at-main', 'host'], 'only the expired cookie left the jar');
});

test('all cookies of a response reach the page together, in order, and share one wait', async () => {
  const { scramjet, website } = worker();
  const url = 'https://www.example.com/a.js';
  const list = ['a=1', 'b=2; Max-Age=0', 'a=3'];
  // What Scramjet does with the Set-Cookie header of a script.
  const pass = async (header, client) => {
    website(() => ({ rawHeaders: { 'Set-Cookie': header } }));
    await scramjet.client.fetch(url);
    const started = Date.now();
    for (const cookie in header) await scramjet.dispatch(client, { scramjet$type: 'cookie', cookie, url });
    return Date.now() - started;
  };
  const got = [];
  const silent = { postMessage: data => got.push(data) };
  const took = await pass(list, silent);
  assert.ok(took >= 290 && took < 550, took + ' ms');
  assert.deepEqual(got.map(data => data.cookie), ['a=1', 'b=2; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT', 'a=3']);
  assert.equal(new Set(got.map(data => data.scramjet$token)).size, 3);
  got.length = 0;
  await pass('single=1; Path=/', silent);
  assert.deepEqual(got.map(data => data.cookie), ['single=1; Path=/']);
  // No list remembered: nothing to send, and nothing to wait for.
  const started = Date.now();
  await scramjet.dispatch(silent, { scramjet$type: 'cookie', cookie: '0', url: url + '?other' });
  assert.ok(Date.now() - started < 100);
  assert.equal(got.length, 1);
});

test('only the useful part of the public suffix list is kept, for every host the relay allows', async () => {
  const { scramjet, website } = worker();
  const list = 'https://publicsuffix.org/list/public_suffix_list.dat';
  const useful = ['github.com', '*.compute.amazonaws.com', 'akamaized.net', 'k12.ca.us', 'uk.org', 'com.co', '!www.example.us', 'cloud.microsoft'];
  website(() => new Response(['// a comment about foo.com', '', 'com', 'co.uk', 'blogspot.de', ...useful].join('\n')));
  assert.equal(await (await scramjet.client.fetch(list)).text(), useful.join('\n'));
  // A list in a format nobody expected is passed on as it is.
  const other = worker();
  other.website(() => new Response('{"rules":[]}'));
  assert.equal(await (await other.scramjet.client.fetch(list)).text(), '{"rules":[]}');

  const hosts = read('src/spotify-web.ts').replace(/^\s*\/\/.*$/gm, '');
  const lists = hosts.slice(hosts.indexOf('const GFN_DOMAINS'), hosts.indexOf('const HOST_SET'));
  const names = [...lists.matchAll(/"([a-z0-9.-]+\.[a-z]+)"/g)].map(match => match[1]);
  const patterns = [...lists.match(/HOST_PATTERNS = \[(.*)\]/)[1].matchAll(/\\\.([a-z]+)\$\//g)].map(match => 'x.' + match[1]);
  assert.ok(names.length > 60 && patterns.length > 0);
  const rule = source.match(/SUFFIX_RULE = \/(.*)\/;/)[1];
  assert.deepEqual([...names, ...patterns].filter(name => !new RegExp(rule).test('x.' + name.split('.').at(-1))), [],
    'add the ending to SUFFIX_RULE in static/scramjet/sw.js');
});

// A page with bare-mux. Its SharedWorker answers what transport it has.
function host(path, { silent = false } = {}) {
  const shared = { name: 'libcurl', alive: true };
  const page = { url: origin + path, asked: 0, shared, postMessage({ type, port }) {
    if (type !== 'getPort') return;
    page.asked++;
    if (silent) return;
    const current = page.shared;
    const { port1, port2 } = Channel();
    port1.onmessage = ({ data: { message, port: reply } }) => {
      if (!current.alive) return;
      if (message.type === 'set') current.name = 'libcurl';
      reply.postMessage(message.type === 'get' ? { type: 'get', name: current.name } : { type: message.type });
      reply.close();
    };
    port.postMessage(port2, [port2]);
  } };
  return page;
}

test('a restored tab goes to the setup page unless a page that can connect it is open', async () => {
  const { ensureTransport, open, forget, state } = worker();
  open(...['/', '/tools/spotify/', '/tools/youtube/', '/tools/messages/'].map(path => origin + path).concat('about:blank').map(url => ({ url, postMessage() {} })));
  const started = Date.now();
  assert.equal(await ensureTransport(), false);
  assert.ok(Date.now() - started < 500, 'no wait for pages that can never answer');
  // TikTok's page is busy for seconds while it starts. Its transport is there.
  forget();
  open(host('/tools/tiktok/', { silent: true }));
  assert.equal(await ensureTransport(), true);
  assert.equal(state(), 'busy');
  const { TRANSPORT_HOST, toolPage } = worker();
  const tools = readdirSync(new URL('../static/tools', import.meta.url), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
  const connects = tools.filter(name => { try { return read(`static/tools/${name}/index.html`).includes('/baremux/index.js'); } catch { return false; } });
  assert.ok(connects.length >= 8);
  for (const name of tools) assert.equal(TRANSPORT_HOST.test(`/tools/${name}/`), connects.includes(name), name);
  assert.ok(TRANSPORT_HOST.test(toolPage(encodeURIComponent('https://www.netflix.com/'))));
  assert.ok(TRANSPORT_HOST.test('/scramjet/go/' + encodeURIComponent('https://www.tiktok.com/')));
});

test('the port to the transport is reused until it stops answering', async () => {
  const { ensureTransport, open, forget, state } = worker();
  const page = host('/tools/netflix/');
  open(page);
  for (let i = 0; i < 5; i++) {
    forget();
    assert.equal(await ensureTransport(), true);
  }
  assert.equal(page.asked, 1);
  // The page navigated, and the SharedWorker with it. The new one has no transport yet.
  page.shared.alive = false;
  page.shared = { name: '', alive: true };
  forget();
  const started = Date.now();
  assert.equal(await ensureTransport(), true);
  assert.ok(Date.now() - started < 1000);
  assert.equal(page.shared.name, 'libcurl', 'set up again');
  assert.equal(page.asked, 2);
  // Every tab closed.
  page.shared.alive = false;
  open();
  forget();
  assert.equal(await ensureTransport(), false);
  assert.equal(state(), 'unavailable');
});
