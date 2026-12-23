// Run with node --import tsx --test scripts/video-relay.test.mjs.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { videoRelayOptions } from '../src/video-relay.ts';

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

  const { TCPSocket } = videoRelayOptions('tester');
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
