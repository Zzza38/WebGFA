// Run with node --test scripts/p2p-downloads.test.mjs.
// When the page asks other players for a file, and when it leaves the file to the CDN.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const MiB = 1024 * 1024;
const CHUNK = 64 * 1024 - 8;
const last = 'if (navigator.serviceWorker) start(navigator.serviceWorker);';
const source = readFileSync(resolve(import.meta.dirname, '../static/assets/js/p2p.js'), 'utf8');
assert.ok(source.includes(last));

/**
 * The page's own script with stand-ins for signaling and WebRTC. `holders` are the peers that have every file.
 * A peer in `reachable` connects and sends at 2 MiB/s, like a real tab. Others never answer.
 * With `latency`, the answer and the connection each take that many milliseconds.
 */
function page(t, { holders, reachable = [], latency = 0, file = () => null, document = Object.assign(new EventTarget(), { hidden: false }), timer = setTimeout }) {
  const offers = [];
  let current;
  class Connection {
    constructor() {
      this.signalingState = 'stable';
      this.channel = { readyState: 'connecting', bufferedAmount: 0, close() { this.readyState = 'closed'; } };
    }
    createDataChannel() { return this.channel; }
    async setLocalDescription() {
      const type = this.offered ? 'answer' : 'offer';
      this.localDescription = { type, toJSON: () => ({ type }) };
    }
    async setRemoteDescription() { this.offered = true; }
    close() {}
  }
  const senders = new Map();
  function send(channel, id, { id: request, hash, start, end }) {
    const bytes = file(hash);
    const sender = senders.get(id) ?? { free: 0 };
    senders.set(id, sender);
    for (let index = start; index < end; index++) {
      const part = bytes.subarray(index * CHUNK, (index + 1) * CHUNK);
      const frame = new Uint8Array(8 + part.length);
      new DataView(frame.buffer).setUint32(0, request);
      new DataView(frame.buffer).setUint32(4, index);
      frame.set(part, 8);
      const now = performance.now();
      sender.free = Math.max(now, sender.free) + frame.length * 1000 / (2 * MiB);
      setTimeout(() => channel.readyState === 'open' && channel.onmessage({ data: frame.buffer }), sender.free - now);
    }
  }
  function connect(id) {
    const { channel } = swarm.peers.get(id);
    channel.readyState = 'open';
    channel.send = data => { const get = JSON.parse(data); if (get.t === 'get') send(channel, id, get); };
    channel.onopen();
  }
  /** Another player's offer. Says whether the page took it. */
  async function call(id) {
    current.answer({ t: 'signal', from: id, signal: { type: 'offer' } });
    await new Promise(done => setTimeout(done, 20));
    if (!swarm.peers.has(id)) return false;
    connect(id);
    return true;
  }
  class Socket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    bufferedAmount = 0;
    constructor() {
      super();
      current = this;
      queueMicrotask(() => this.answer({ t: 'hello', id: 'me' }));
    }
    answer(message) { this.onmessage?.({ data: JSON.stringify(message) }); }
    send(text) {
      const message = JSON.parse(text);
      if (message.t === 'find') queueMicrotask(() => this.answer({ t: 'found', request: message.request, peers: holders }));
      if (message.t !== 'signal' || message.signal.type !== 'offer') return;
      offers.push(message.to);
      if (!reachable.includes(message.to)) return;
      if (!latency) return connect(message.to);
      setTimeout(() => setTimeout(() => swarm.peers.has(message.to) && connect(message.to), latency), latency);
    }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  }
  const stop = new AbortController();
  t.after(() => stop.abort());
  const indexedDB = { open() { const open = {}; queueMicrotask(() => open.onerror()); return open; } };
  const names = ['navigator', 'document', 'indexedDB', 'WebSocket', 'RTCPeerConnection', 'fetch', 'setTimeout'];
  const Swarm = new Function(...names, source.replace(last, 'return Swarm;').replaceAll('import.meta.url', '"https://site.test"'))(
    {}, document, indexedDB, Socket, Connection, async () => { throw new Error('offline'); }, timer);
  const swarm = new Swarm('https://site.test', stop.signal);
  const get = async (hash, size) => {
    const started = performance.now();
    const { ok, reason } = await swarm.download(hash, size, () => {});
    return { result: ok ? 'ok' : reason, ms: performance.now() - started };
  };
  return { swarm, offers, get, call };
}
const hash = index => String(index).padStart(43, 'A');
const files = new Map();
function made(size, index = 0) {
  const bytes = Buffer.alloc(size, index + 1);
  const name = createHash('sha256').update(bytes).digest('base64url');
  files.set(name, bytes);
  return [name, size];
}
const file = name => files.get(name);

test('a player who cannot be reached holds up one file, not every file', async t => {
  const { get, offers } = page(t, { holders: ['silent'] });
  const waits = [];
  for (let i = 0; i < 5; i++) waits.push((await get(hash(i), 1000)).ms);
  assert.ok(waits[0] < 2300, `${waits[0]} ms`);
  assert.ok(waits.slice(1).every(ms => ms < 100), waits.join());
  assert.deepEqual(offers, ['silent']);
});

test('after two downloads in a row that reach nobody, files skip the search until someone connects', async t => {
  const holders = ['one'];
  const reachable = [];
  const { get, offers, call } = page(t, { holders, reachable, file });
  await get(hash(1), 1000);
  holders.push('two');
  await get(hash(2), 1000);
  holders.push('three');
  reachable.push('three');
  assert.ok((await get(...made(1000))).ms < 50);
  assert.deepEqual(offers, ['one', 'two']);
  // Someone else's offer gets through, so this network does allow connections.
  assert.equal(await call('friend'), true);
  assert.equal((await get(...made(1000))).result, 'ok');
  assert.deepEqual(offers, ['one', 'two', 'three']);
});

test('one download that reaches nobody counts once, however many players it called', async t => {
  const holders = ['one', 'two', 'three', 'four'];
  const { get, offers } = page(t, { holders, reachable: ['good'], file });
  await get(hash(1), 1000);
  await new Promise(done => setTimeout(done, 700));
  holders.push('good');
  assert.equal((await get(...made(1000))).result, 'ok');
  assert.deepEqual(offers, ['one', 'two', 'three', 'four', 'good']);
});

test('a page that froze while connecting keeps sharing files with the same players', async t => {
  const { swarm, get, offers } = page(t, { holders: ['a', 'b'], reachable: ['a', 'b'], latency: 120, file });
  const first = get(...made(1000));
  await new Promise(done => setTimeout(done, 210));
  const end = performance.now() + 2100;
  while (performance.now() < end);
  await first;
  await new Promise(done => setTimeout(done, 400));
  for (let i = 1; i < 4; i++) {
    const { result, ms } = await get(...made(1000, i));
    assert.equal(result, 'ok');
    assert.ok(ms < 150, `${ms} ms`);
  }
  assert.deepEqual(offers, ['a', 'b']);
  assert.deepEqual(swarm.debugStatus().errors.filter(({ message }) => /setup/.test(message)), []);
});

test('a player who did not answer can still call this page, and one who sent a damaged file cannot', async t => {
  const holders = ['slow'];
  const { get, offers, call } = page(t, { holders, reachable: ['bad'], file: name => files.get(name) ?? Buffer.alloc(1000) });
  await get(...made(1000));
  assert.equal((await get(...made(1000))).result, 'no-peers');
  assert.equal(await call('slow'), true);
  assert.equal((await get(...made(1000))).result, 'ok');
  assert.deepEqual(offers, ['slow']);

  holders[0] = 'bad';
  assert.equal((await get(hash(1), 1000)).result, 'hash-mismatch');
  assert.equal(await call('bad'), false);
  assert.equal((await get(...made(1000))).result, 'no-peers');
});

test('one reachable player keeps file sharing on next to three silent ones', async t => {
  const { get } = page(t, { holders: ['silent1', 'silent2', 'good', 'silent3'], reachable: ['good'], file });
  assert.equal((await get(...made(MiB))).result, 'ok');
  await new Promise(done => setTimeout(done, 2400));
  for (let i = 1; i < 4; i++) {
    const { result, ms } = await get(...made(1000, i));
    assert.equal(result, 'ok');
    assert.ok(ms < 150, `${ms} ms`);
  }
});

test('a file too big to arrive in time goes to the CDN at once', async t => {
  const one = page(t, { holders: ['a'], reachable: ['a'], file });
  assert.equal((await one.get(...made(4 * MiB))).result, 'ok');
  for (const size of [6 * MiB, 16 * MiB, 24 * MiB]) {
    const { result, ms } = await one.get(hash(size), size);
    assert.equal(result, 'too-slow');
    assert.ok(ms < 100, `${ms} ms`);
  }
  const together = await Promise.all([1, 2, 3, 4].map(i => one.get(...made(2 * MiB, i))));
  assert.deepEqual(together.map(({ result }) => result).sort(), ['ok', 'ok', 'too-slow', 'too-slow']);
  assert.equal((await one.get(...made(2 * MiB, 5))).result, 'ok');

  const names = ['a', 'b', 'c', 'd'];
  const four = page(t, { holders: names, reachable: names, file });
  assert.equal((await four.get(...made(16 * MiB))).result, 'ok');
  assert.equal((await four.get(hash(9), 24 * MiB)).result, 'too-slow');
});

test('players who are busy with one file do not hold back a file that others have', async t => {
  const names = ['a', 'b', 'c', 'd'];
  const holders = ['a', 'b'];
  const { get } = page(t, { holders, reachable: names, file });
  const big = get(...made(8 * MiB));
  await new Promise(done => setTimeout(done, 100));
  assert.equal((await get(hash(1), 2 * MiB)).result, 'too-slow');
  holders.splice(0, 2, 'c', 'd');
  assert.equal((await get(...made(2 * MiB, 1))).result, 'ok');
  assert.equal((await big).result, 'ok');
});

test('a hidden tab sends as fast on average as a visible one', async t => {
  // Browsers run a hidden tab's timers once a second.
  const document = Object.assign(new EventTarget(), { hidden: false });
  const timer = (run, ms = 0, ...rest) => {
    const now = performance.now();
    return setTimeout(run, document.hidden && ms > 0 ? Math.ceil((now + ms) / 1000) * 1000 - now : ms, ...rest);
  };
  const { swarm } = page(t, { holders: [], document, timer });
  await swarm.ready.promise;
  const [name, size] = made(2 * MiB);
  swarm.have(name);
  swarm.advertise();
  swarm.seedFile = async () => new Blob([file(name)]);
  const upload = async () => {
    let bytes = 0;
    const peer = { writes: new Map(), channel: { bufferedAmount: 0 }, send: data => { bytes += data.byteLength ?? 0; return true; } };
    const started = performance.now();
    for (let start = 0; start < size / CHUNK; start += 16) {
      await swarm.upload(peer, { id: start + 1, hash: name, size, start, end: Math.min(start + 16, Math.ceil(size / CHUNK)) });
    }
    assert.ok(bytes >= size);
    return performance.now() - started;
  };
  const visible = await upload();
  assert.ok(visible > 900 && visible < 1300, `${visible} ms`);
  document.hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  await upload();
  const hidden = await upload();
  assert.ok(hidden > 700 && hidden < 2100, `${hidden} ms`);
});
