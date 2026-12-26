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
const search = /^ytsearch\\d+:(.*)/.exec(args.at(-1))?.[1];
if (search) {
  fs.appendFileSync(${JSON.stringify(calls)}, 'search ' + search + '\\nstart\\n');
  setTimeout(() => {
    fs.appendFileSync(${JSON.stringify(calls)}, 'end\\n');
    if (search === 'broken') { console.error('ERROR: [youtube] Something new'); process.exit(1); }
    console.log(JSON.stringify({ entries: [{ ie_key: 'Youtube', id: 'sssssssssss', title: search }] }));
  }, 300);
  return;
}
fs.appendFileSync(${JSON.stringify(calls)}, (download ? 'download' : 'info') + '\\n');
setTimeout(() => {
  if (!download) return console.log(JSON.stringify({ id: args.at(-1).slice(-11), title: 'Video', duration: 10,
    description: 'd'.repeat(6000), automatic_captions: { en: ['x'] },
    formats: [{ format_id: '18', vcodec: 'avc1', acodec: 'mp4a', width: 640, height: 360, protocol: 'https', tbr: 800, fragments: [] }] }));
  fs.writeFileSync(option('-o').replace('%(format_id)s.%(ext)s', '18.mp4'), 'video');
}, download && option('-o').includes('bbbbbbbbbb') ? 1500 : 200); // Still busy when the last of many is asked for.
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

test("yt-dlp's reasons for refusing a video are told apart", () => {
  for (const [text, status] of [
    ['The uploader has not made this video available in your country', 403],
    ['Video unavailable. The uploader has not made this video available in your country', 403],
    ['This video is not available in your country', 403],
    ['Private video. Sign in if you\u2019ve been granted access to this video', 403],
    ['Sign in to confirm your age. This video may be inappropriate for some users.', 403],
    ['This video is unavailable', 404],
    ['Video unavailable', 404],
    ["This video has been removed for violating YouTube's policy on hate speech. Learn more about combating hate speech in your country.", 404],
    // Temporary, so it must not count as a dead video.
    ["Video unavailable. This content isn't available, try again later. The current session has been rate-limited by YouTube for up to an hour.", 503],
    ['Something new', 502],
  ]) assert.equal(explain('ERROR: [youtube] abc: ' + text).status, status, text);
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

const get = (url, user) => app.inject({ url, cookies: user ? { uid: 'session-' + user } : {} });

test('visitors who are not signed in are refused however the path is written', async () => {
  const before = readFileSync(calls, 'utf8');
  for (const path of ['/api/youtube/', '/api/youtub%65/', '/%61pi/youtube/']) {
    for (const rest of ['me', 'search?q=x', 'video/aaaaaaaaaaa', 'prepare?id=aaaaaaaaaaa&quality=360', 'file/aaaaaaaaaaa-360']) {
      assert.equal((await get(path + rest)).statusCode, 401, path + rest);
    }
    const post = await app.inject({ method: 'POST', url: path + 'prepare', payload: { id: 'aaaaaaaaaaa', quality: 360 } });
    assert.equal(post.statusCode, 401);
    assert.equal((await get(path + 'me', 'one')).json().user, 'one');
  }
  assert.equal(readFileSync(calls, 'utf8'), before, 'nothing was looked up');
});

test('a failed search is not kept by the browser', async () => {
  const failed = await get('/api/youtube/search?q=broken', 'one');
  assert.equal(failed.statusCode, 502);
  assert.equal(failed.headers['cache-control'], 'private, no-store');
  const worked = await get('/api/youtube/search?q=working', 'one');
  assert.equal(worked.headers['cache-control'], 'private, max-age=600');
  assert.equal(worked.json().results[0].title, 'working');
});

test('lookups beyond a few wait, and people take turns', async () => {
  const from = readFileSync(calls, 'utf8').length;
  const many = Array.from({ length: 16 }, (_, i) => get('/api/youtube/search?q=many' + i, 'one'));
  await sleep(100);
  const other = get('/api/youtube/search?q=other', 'two');
  const same = [get('/api/youtube/search?q=many3', 'two'), get('/api/youtube/search?q=OTHER', 'three')];
  const answers = await Promise.all([...many, other, ...same]);
  assert.deepEqual([...new Set(answers.map(answer => answer.statusCode))], [200]);
  const lines = readFileSync(calls, 'utf8').slice(from).trim().split('\n');
  let alive = 0, most = 0;
  for (const line of lines) {
    if (line === 'start') most = Math.max(most, ++alive);
    if (line === 'end') alive--;
  }
  assert.equal(most, 4);
  const order = lines.filter(line => line.startsWith('search '));
  assert.equal(order.length, 17, 'the same words are searched once');
  assert.ok(order.indexOf('search other') < 8, `the other person's search came ${order.indexOf('search other') + 1}th`);
});

test('a video answers with everything the page shows, though little of it is kept', async () => {
  const answer = (await get('/api/youtube/video/ddddddddddd', 'one')).json();
  assert.equal(answer.description.length, 5000);
  assert.deepEqual(answer.qualities, [360]);
  assert.deepEqual(answer.sizes, { 360: 1_000_000 });
});
