// Run with node --import tsx --test scripts/video-relay.test.mjs.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { server as wisp } from '@mercuryworkshop/wisp-js/server';
import { WebSocket } from 'ws';
// 127.0.0.1 counts as a video site here, and localhost as any other.
process.env.WEBGFA_VIDEO_MBPS_PER_USER = '8';
const { startVideoRelay, videoRelayOptions } = await import('../src/video-relay.ts');
startVideoRelay(['127.0.0.1']);
// The sites here listen on IPv4 only, and some machines (GitHub's) look localhost up as IPv6 first.
Object.assign(wisp.options, { allow_loopback_ips: true, allow_private_ips: true, allow_direct_ip: true, wisp_version: 1, dns_result_order: 'ipv4first' });

test('closing a stream that is held back lets go of the site connection', async t => {
  let received = '';
  const connections = [];
  const site = createServer(socket => {
    connections.push(socket);
    socket.on('error', () => {});
    socket.on('data', data => { received += data; });
    // More than the relay queues, so the stream gets paused.
    const chunk = Buffer.alloc(65_536);
    const fill = () => { while (!socket.destroyed && socket.write(chunk)); };
    socket.on('drain', fill);
    fill();
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  t.after(() => { connections.forEach(socket => socket.destroy()); site.close(); });

  const { TCPSocket } = videoRelayOptions('tester', new PassThrough());
  const stream = new TCPSocket('127.0.0.1', site.address().port);
  await stream.connect();
  const { socket } = stream;
  for (let i = 0; i < 200 && !stream.paused; i++) { await sleep(10); stream.pause(); }
  assert.equal(stream.paused, true);
  stream.send(Buffer.from('last words'));
  await stream.close();
  // The relay can still be passing data on when the browser closes the stream.
  stream.pause();
  if (!socket.destroyed) await Promise.race([once(socket, 'close'), sleep(2000)]);
  assert.equal(socket.destroyed, true);
  await sleep(50);
  assert.equal(received, 'last words', 'what the browser sent still went out');
});

const listen = async (t, server) => {
  const sockets = new Set();
  server.on('connection', socket => { sockets.add(socket); socket.on('error', () => {}).on('close', () => sockets.delete(socket)); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { sockets.forEach(socket => socket.destroy()); server.close(); });
  return server.address().port;
};

/** A relay, and a browser on a link that takes `rate` bytes per second (0 for as fast as it goes). */
async function relay(t, rate = 0) {
  const state = {};
  const http = createHttpServer();
  http.on('upgrade', (req, socket, head) => {
    state.socket = socket;
    wisp.routeRequest(req, socket, head, videoRelayOptions('viewer' + Math.random(), socket));
  });
  const port = await listen(t, http);
  const browser = new WebSocket(`ws://127.0.0.1:${port}/wisp/`);
  await once(browser, 'open');
  if (rate) {
    // Reads a slice at a time, like a slow connection would.
    let left = 0;
    const timer = setInterval(() => { left = rate / 100; browser.resume(); }, 10);
    browser._socket.on('data', data => { if ((left -= data.length) <= 0) browser.pause(); });
    t.after(() => clearInterval(timer));
  }
  const streams = new Map();
  browser.on('message', data => {
    const stream = streams.get(data.readUInt32LE(1));
    if (!stream) return;
    if (data[0] === 2) { stream.bytes += data.length - 5; stream.first ??= Date.now(); }
    if (data[0] === 4) stream.closed = true;
  });
  t.after(() => browser.terminate());
  const packet = (type, id, ...payload) => {
    const head = Buffer.alloc(5);
    head[0] = type;
    head.writeUInt32LE(id, 1);
    return Buffer.concat([head, ...payload]);
  };
  let last = 0;
  return {
    browser, state,
    open(host, sitePort) {
      const id = ++last, stream = { bytes: 0, closed: false };
      streams.set(id, stream);
      browser.send(packet(1, id, Buffer.from([1, sitePort & 255, sitePort >> 8]), Buffer.from(host)));
      stream.send = text => browser.send(packet(2, id, Buffer.from(text)));
      stream.close = () => browser.send(packet(4, id, Buffer.from([2])));
      stream.end = async (ms = 15_000) => {
        for (let i = 0; i < ms / 10 && !stream.closed; i++) await sleep(10);
        assert.ok(stream.closed, `still open after ${stream.bytes} bytes`);
        return stream.bytes;
      };
      return stream;
    },
  };
}

test('what a site sent before it closed is passed on, unless the browser left', async t => {
  const port = await listen(t, createServer(async socket => {
    for (let i = 0; i < 5; i++) { socket.write(Buffer.alloc(20_000)); await sleep(5); }
    socket.end();
  }));
  for (const leaves of [false, true]) {
    const { TCPSocket } = videoRelayOptions('reader', new PassThrough());
    const stream = new TCPSocket('localhost', port);
    await stream.connect();
    assert.ok(await until(() => !stream.socket), 'the site closed');
    await stream.send(Buffer.from('window update'));
    if (leaves) await stream.close();
    let bytes = 0;
    for (let data; (data = await stream.recv());) bytes += data.length;
    assert.equal(bytes, leaves ? 0 : 100_000);
  }
});

const until = async (check, ms = 5000) => { for (let i = 0; i < ms / 10 && !check(); i++) await sleep(10); return check(); };

test('the end of a response arrives when the site closes the connection right after it', async t => {
  let connections = 0;
  const port = await listen(t, createServer(async socket => {
    const size = 100_000 * (1 + connections++ % 8);
    for (let sent = 0; sent < size; sent += 20_000) { socket.write(Buffer.alloc(20_000)); await sleep(1); }
    socket.end();
  }));
  const limited = await relay(t), slow = await relay(t, 3_000_000);
  for (const [{ open }, host] of [[limited, '127.0.0.1'], [slow, 'localhost']]) {
    const streams = Array.from({ length: 8 }, () => open(host, port));
    await sleep(600);
    // The browser can still send something once the site is gone, as HTTP/2 does while it reads.
    for (const stream of streams) stream.send('window update');
    const sizes = await Promise.all(streams.map(stream => stream.end()));
    assert.deepEqual(sizes.sort((x, y) => x - y), [1, 2, 3, 4, 5, 6, 7, 8].map(n => n * 100_000), host);
  }
});

test('a slow browser holds the site back, and small requests do not wait behind a big one', async t => {
  let sent = 0;
  const big = await listen(t, createServer(socket => {
    const chunk = Buffer.alloc(65_536);
    const fill = () => { while (!socket.destroyed && sent < 150_000_000) { sent += chunk.length; if (!socket.write(chunk)) return; } };
    socket.on('drain', fill);
    fill();
  }));
  const small = await listen(t, createServer(socket => { socket.end('small'); }));
  const { open, state } = await relay(t, 10_000_000);
  const stream = open('localhost', big);
  await sleep(1500);
  assert.ok(stream.bytes > 1_000_000, `${stream.bytes} bytes arrived`);
  assert.ok(state.socket.writableLength < 1_000_000, `${state.socket.writableLength} bytes wait for the browser`);
  // What the system's own buffers hold comes on top.
  assert.ok(sent - stream.bytes < 60_000_000, `${sent - stream.bytes} bytes held between the site and the browser`);
  const asked = Date.now();
  const quick = open('localhost', small);
  await quick.end();
  assert.ok(Date.now() - asked < 3000, `took ${Date.now() - asked} ms`);
});

test('leaving a video ends its download, by closing the stream or the tab', async t => {
  for (const leave of ['stream', 'tab']) {
    let sent = 0, open = 0;
    const port = await listen(t, createServer(socket => {
      open++;
      const timer = setInterval(() => { sent += 50_000; socket.write(Buffer.alloc(50_000)); }, 5);
      socket.on('close', () => { open--; clearInterval(timer); });
    }));
    const { browser, open: openStream } = await relay(t, 3_000_000);
    const stream = openStream('localhost', port);
    assert.ok(await until(() => stream.bytes > 1_000_000));
    if (leave === 'stream') stream.close(); else browser.terminate();
    assert.ok(await until(() => !open, 3000), `the site connection stayed open after closing the ${leave}`);
    const [atClose, got] = [sent, stream.bytes];
    await sleep(500);
    assert.equal(sent, atClose);
    assert.ok(stream.bytes - got < 8_000_000, 'only what was already on its way still arrives');
  }
});
