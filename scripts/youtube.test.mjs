// Run with node --import tsx --test scripts/youtube.test.mjs. A small script stands in for yt-dlp.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';

const dir = mkdtempSync(join(tmpdir(), 'webgfa-youtube-'));
const calls = join(dir, 'calls.log');
const script = (name, text) => { writeFileSync(join(dir, name), text); chmodSync(join(dir, name), 0o755); return join(dir, name); };
process.env.WEBGFA_DB = join(dir, 'test.db');
process.env.WEBGFA_YTDLP = script('yt-dlp', `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2);
const option = name => args[args.indexOf(name) + 1];
const download = args.includes('--load-info-json');
fs.appendFileSync(${JSON.stringify(calls)}, (download ? 'download' : 'info') + '\\n');
setTimeout(() => {
  if (!download) return console.log(JSON.stringify({ id: args.at(-1).slice(-11), title: 'Video', duration: 10,
    formats: [{ format_id: '18', vcodec: 'avc1', acodec: 'mp4a', width: 640, height: 360, protocol: 'https' }] }));
  fs.writeFileSync(option('-o').replace('%(format_id)s.%(ext)s', '18.mp4'), 'video');
}, 200);
`);
script('ffmpeg', `#!${process.execPath}\nrequire('node:fs').writeFileSync(process.argv.at(-1), 'muxed');\n`);
process.env.PATH = dir + delimiter + process.env.PATH;
const { db, users } = await import('../src/database.ts');
const { explain, registerYouTube, run } = await import('../src/youtube.ts');
const app = Fastify();
await app.register(cookie);
registerYouTube(app, dir);
for (const name of ['one', 'two', 'three']) users.create({ username: name, password: 'x', session_id: 'session-' + name });
test.after(async () => { await app.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });

const prepare = (id, user) => app.inject({ method: 'POST', url: '/api/youtube/prepare', cookies: { uid: 'session-' + user }, payload: { id, quality: 360 } });
/** Waits until a download is over, so none still writes files when the folder is removed. */
async function finished(id, user) {
  for (let i = 0; i < 200; i++) {
    const { state } = (await app.inject({ url: `/api/youtube/prepare?id=${id}&quality=360`, cookies: { uid: 'session-' + user } })).json();
    if (state === 'ready' || state === 'error' || !state) return state;
    await sleep(50);
  }
}
const count = kind => existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(line => line === kind).length : 0;

test("YouTube's bot check is recognized with its curly apostrophe", () => {
  const error = explain('ERROR: [youtube] abc: Sign in to confirm you\u2019re not a bot. Use --cookies');
  assert.equal(error.status, 503);
  assert.match(error.message, /rate-limiting/);
});

test('a timeout stops the whole process tree', async () => {
  const pidFile = join(dir, 'worker.pid');
  const tree = script('tree.sh', `#!/bin/sh\nsleep 8 &\necho $! > ${pidFile}\nwait\n`);
  const before = Date.now();
  await run(tree, [], 400);
  assert.ok(Date.now() - before < 3000, `returned after ${Date.now() - before} ms`);
  await sleep(100);
  assert.throws(() => process.kill(Number(readFileSync(pidFile, 'utf8')), 0), { code: 'ESRCH' }, 'the worker is gone');
});

test('two people opening one video share a single download', async () => {
  const id = 'aaaaaaaaaaa';
  const answers = await Promise.all([prepare(id, 'one'), prepare(id, 'two')]);
  assert.deepEqual(answers.map(answer => answer.statusCode), [200, 200]);
  assert.equal(await finished(id, 'one'), 'ready');
  assert.equal(count('download'), 1);
});

test('asking for many videos at once stays within the limit per person', async () => {
  const answers = await Promise.all(Array.from({ length: 6 }, (_, i) => prepare('bbbbbbbbbb' + i, 'three')));
  assert.deepEqual(answers.map(answer => answer.statusCode).sort(), [200, 200, 200, 429, 429, 429]);
  // Someone already at the limit is refused before another lookup starts.
  const lookups = count('info');
  assert.equal((await prepare('ccccccccccc', 'three')).statusCode, 429);
  assert.equal(count('info'), lookups);
  await Promise.all(answers.map((_, i) => finished('bbbbbbbbbb' + i, 'three')));
});
