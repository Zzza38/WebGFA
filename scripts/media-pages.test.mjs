// Run with node --import tsx --test scripts/media-pages.test.mjs (set CHROME to use an existing Chromium install).
// The YouTube and Spotify tool pages from static/, with stubbed API answers.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { chromium } from 'playwright';

const base = 'https://media.test';
const root = resolve(import.meta.dirname, '../static');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
const pause = ms => new Promise(done => setTimeout(done, ms));
const until = async (check, what) => {
  for (let i = 0; i < 150; i++) { if (await check()) return; await pause(100); }
  assert.fail('waited for ' + what);
};
const dir = mkdtempSync(join(tmpdir(), 'webgfa-media-'));
let browser;
before(async () => {
  // A small video buffer, so a small file is already too big for it.
  browser = await chromium.launch({ executablePath: process.env.CHROME || undefined,
    args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio', '--mse-video-buffer-size-limit-mb=2'] });
});
after(async () => { await browser?.close(); rmSync(dir, { recursive: true, force: true }); });

/** A browser profile whose tabs share storage. `api(url, body)` returns JSON, { status, json } or { type, body }. */
async function profile(t, api) {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  t.after(() => context.close());
  const posts = [];
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== base) return route.abort();
    if (url.pathname.startsWith('/api/')) {
      const body = request.method() === 'POST' ? request.postDataJSON() : null;
      if (body) posts.push(body);
      const answer = url.pathname.endsWith('/me') ? { user: 'someone' } : await api(url, body);
      if (!answer) return route.fulfill({ status: 404, json: { error: 'x' } });
      if (answer.body) return route.fulfill({ contentType: answer.type, body: answer.body });
      return route.fulfill(answer.status ? answer : { json: answer });
    }
    const file = join(root, url.pathname.endsWith('/') ? url.pathname + 'index.html' : url.pathname);
    if (!existsSync(file)) return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ contentType: types[extname(file)] ?? 'application/octet-stream', body: readFileSync(file) });
  });
  const open = async path => {
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await page.goto(base + path);
    await page.locator('#app').waitFor();
    return page;
  };
  return { context, posts, open };
}
/** What is in a tool's Cache Storage: its index and its file paths. */
const stored = (page, name) => page.evaluate(async name => {
  const cache = await caches.open(`webgfa-${name}-v1`);
  return {
    index: await (await cache.match(`/${name}-cache/index.json`))?.json() ?? {},
    files: (await cache.keys()).map(request => new URL(request.url).pathname),
  };
}, name);

// ---------- Spotify ----------

const song = (id, more) => ({ key: 'sp:' + id, spotifyId: id, title: 'Song ' + id, artists: ['z'], duration: 100, ...more });
const playlist = (id, count, more) => ({ type: 'playlist', id, name: id, subtitle: '', total: count, truncated: false,
  tracks: Array.from({ length: count }, (_, i) => song(id + i)), ...more });
/** Answers like the server when every song is ready at once. `matched(spotifyId)` picks the video. */
const music = (lists, matched = id => 'v-' + id) => (url, body) => {
  const name = url.pathname.slice('/api/spotify/'.length);
  if (name === 'link') return lists[url.searchParams.get('url').split('/').pop()];
  if (name === 'search') { const q = url.searchParams.get('q'); return { source: 'youtube-music', tracks: [{ key: 'yt:' + q, videoId: q, title: q, artists: ['z'], duration: 10 }] }; }
  if (name.startsWith('match/')) return { videoId: matched(name.slice(6)) };
  if (name === 'prepare') { const videoId = body.videoId ?? matched(body.spotifyId); return { videoId, state: 'ready', size: 5, url: '/api/spotify/file/' + videoId }; }
  if (name.startsWith('file/')) return { type: 'audio/mp4', body: 'audio' };
};
const openList = (tab, id) => tab.open('/tools/spotify/?link=' + encodeURIComponent('https://open.spotify.com/playlist/' + id));
const nowPlaying = (page, title) => page.waitForFunction(title => document.querySelector('#now-title').textContent === title && document.querySelector('#icon-load').hidden, title);
const row = (page, list, title) => page.locator(`#${list} .sp-row`, { hasText: title }).first();

test('a saved song that now matches another video is replaced by it', async t => {
  let video = 'old-video';
  const tab = await profile(t, music({ list: playlist('list', 1) }, () => video));
  let page = await openList(tab, 'list');
  await row(page, 'collection-tracks', 'Song list0').locator('.sp-row__main').click();
  await until(async () => (await stored(page, 'spotify')).index.tracks?.['sp:list0'], 'the first save');
  video = 'new-video';
  await page.close();
  page = await tab.open('/tools/spotify/');
  tab.posts.length = 0;
  await row(page, 'library', 'Song list0').locator('.sp-row__main').click();
  await until(async () => (await stored(page, 'spotify')).index.tracks['sp:list0']?.videoId === 'new-video', 'the new match');
  assert.deepEqual(tab.posts, [{ spotifyId: 'list0' }]);
  assert.deepEqual((await stored(page, 'spotify')).files.filter(file => file.endsWith('.m4a')), ['/spotify-cache/audio/new-video.m4a']);
});

test('a saved song stays when its new match can\'t be fetched, and is replaced later', async t => {
  let video = 'old-video', broken = false;
  const answers = music({ list: playlist('list', 1) }, () => video);
  const tab = await profile(t, (url, body) => broken && body ? { status: 502, json: { error: 'YouTube is rate-limiting the server' } } : answers(url, body));
  const page = await openList(tab, 'list');
  const files = async () => (await stored(page, 'spotify')).files.filter(file => file.endsWith('.m4a'));
  const play = () => row(page, 'collection-tracks', 'Song list0').locator('.sp-row__main').click();
  await play();
  await until(async () => (await stored(page, 'spotify')).index.tracks?.['sp:list0'], 'the first save');
  await page.reload();
  await page.locator('#app').waitFor();
  video = 'new-video';
  broken = true;
  tab.posts.length = 0;
  await play();
  await until(() => tab.posts.length, 'the failed request');
  await pause(1000);
  assert.equal((await stored(page, 'spotify')).index.tracks['sp:list0']?.videoId, 'old-video');
  assert.deepEqual(await files(), ['/spotify-cache/audio/old-video.m4a']);
  assert.equal(await page.locator('#bar-status').textContent(), '');
  broken = false;
  await play();
  await until(async () => (await stored(page, 'spotify')).index.tracks['sp:list0']?.videoId === 'new-video', 'the new match');
  await until(async () => (await files()).join() === '/spotify-cache/audio/new-video.m4a', 'the old file to go');
});

test('two music tabs keep each other\'s songs, and one can remove what the other saved', async t => {
  const tab = await profile(t, music({}));
  const [one, two] = [await tab.open('/tools/spotify/'), await tab.open('/tools/spotify/')];
  const play = async (page, name) => {
    await page.fill('#search', name);
    await page.press('#search', 'Enter');
    await row(page, 'results', name).locator('.sp-row__main').click();
    await nowPlaying(page, name);
  };
  const saved = async () => Object.keys((await stored(one, 'spotify')).index.tracks ?? {}).sort();
  await play(one, 'first');
  await play(one, 'second');
  await play(two, 'third');
  await pause(2500); // the time of the last play is saved a little later
  assert.deepEqual(await saved(), ['yt:first', 'yt:second', 'yt:third']);
  await two.locator('#library .sp-row', { hasText: 'first' }).getByTitle('Remove from this device').click();
  await until(async () => (await saved()).length === 2, 'the removal');
  // The first tab still lists it. Playing another song there must not bring it back.
  await play(one, 'second');
  await pause(2500);
  assert.deepEqual(await saved(), ['yt:second', 'yt:third']);
  await two.click('#clear');
  await two.click('#confirm-action');
  await until(async () => !(await saved()).length, 'an empty library');
  await play(one, 'fourth');
  await pause(2500);
  assert.deepEqual(await saved(), ['yt:fourth']);
});

test('saving a playlist stops when the browser runs out of space, and says so', async t => {
  const tab = await profile(t, music({ list: playlist('list', 40) }));
  await tab.context.addInitScript(() => {
    const put = Cache.prototype.put;
    Cache.prototype.put = function (key, value) {
      return String(key).includes('/audio/') ? Promise.reject(new DOMException('full', 'QuotaExceededError')) : put.call(this, key, value);
    };
  });
  const page = await openList(tab, 'list');
  await page.click('#collection-save');
  await page.locator('#collection-progress', { hasText: 'The browser may be out of space' }).waitFor();
  await pause(500);
  assert.equal(await page.locator('#collection-progress').textContent(), 'The browser may be out of space');
  assert.ok(tab.posts.length <= 4, `${tab.posts.length} songs were fetched`);
});

test('a playlist still says which songs were not found after the list refreshes', async t => {
  const answers = music({ list: playlist('list', 3) });
  let missing = true;
  const tab = await profile(t, (url, body) => missing && body?.spotifyId === 'list1' ? { status: 404, json: { error: "Couldn't find it" } } : answers(url, body));
  const page = await openList(tab, 'list');
  await page.click('#collection-save');
  await until(async () => /2 of 3/.test(await page.locator('#collection-progress').textContent()), 'the save');
  await pause(500);
  assert.equal(await page.locator('#collection-progress').textContent(), "2 of 3 songs on this device \u00b7 1 couldn't be found on YouTube");
  // Once the song is there after all, the note is out of date.
  missing = false;
  await row(page, 'collection-tracks', 'Song list1').locator('.sp-row__main').click();
  await until(async () => /3 of 3/.test(await page.locator('#collection-progress').textContent()), 'the last song');
  assert.equal(await page.locator('#collection-progress').textContent(), '3 of 3 songs on this device');
});

test('changing shuffle while a queued song plays keeps the place in the playlist', async t => {
  const tab = await profile(t, music({ list: playlist('list', 40) }));
  const page = await openList(tab, 'list');
  const at = number => page.locator('#collection-tracks .sp-row').nth(number);
  await at(30).locator('.sp-row__main').click();
  await nowPlaying(page, 'Song list30');
  await at(5).getByTitle('Add to queue').click();
  await page.click('#next');
  await nowPlaying(page, 'Song list5');
  await page.click('#shuffle');
  await page.click('#shuffle');
  await page.click('#next');
  await nowPlaying(page, 'Song list31');
});

test('a shortened list says how much of it is shown', async t => {
  const tab = await profile(t, music({ embed: playlist('embed', 3, { truncated: true }), app: playlist('app', 3, { truncated: true, total: 9 }) }));
  assert.match(await (await openList(tab, 'embed')).locator('#collection-meta').textContent(), /3 songs \(Spotify only shares the first 3\)/);
  assert.match(await (await openList(tab, 'app')).locator('#collection-meta').textContent(), /3 songs \(Spotify only shares the first 3 of 9\)/);
});

// ---------- YouTube ----------

/** Noise, which doesn't compress, in the same kind of file src/youtube.ts makes. */
function makeVideo(name, seconds, bitrate) {
  const file = join(dir, name);
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'nullsrc=s=320x180:r=15,geq=random(1)*255:128:128', '-t', String(seconds),
    '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', bitrate, '-minrate', bitrate, '-maxrate', bitrate, '-g', '15', '-threads', '1',
    '-movflags', '+frag_keyframe+empty_moov+default_base_moof+global_sidx', '-f', 'mp4', file]);
  return readFileSync(file);
}
const videos = (body, duration) => url => {
  const name = url.pathname.slice('/api/youtube/'.length);
  if (name.startsWith('video/')) return { id: name.slice(6), title: 'Video ' + name.slice(6), channel: 'c', duration, live: false, qualities: [720], sizes: { 720: body.length } };
  if (name === 'prepare') return { state: 'ready', mime: 'video/mp4; codecs="vp09.00.10.08"', height: 720, size: body.length, progress: 1, url: '/api/youtube/file/x' };
  if (name === 'file/x') return { type: 'video/mp4', body };
};
const videoSaved = page => page.locator('#video-status', { hasText: 'Saved on this device' }).waitFor({ timeout: 30_000 });

test('a video too big for the player\'s buffer is still saved and keeps its place', async t => {
  const body = makeVideo('big.mp4', 24, '4M');
  assert.ok(body.length > 8_000_000, `the test video is ${body.length} bytes`);
  const tab = await profile(t, videos(body, 24));
  await tab.context.addInitScript(() => {
    window.quotaErrors = 0;
    const append = SourceBuffer.prototype.appendBuffer;
    SourceBuffer.prototype.appendBuffer = function (data) {
      try { return append.call(this, data); } catch (error) { if (error.name === 'QuotaExceededError') window.quotaErrors++; throw error; }
    };
    // Playwright delivers the body at once, so hand it over in pieces the way a connection does.
    const getReader = ReadableStream.prototype.getReader;
    ReadableStream.prototype.getReader = function (...args) {
      const reader = getReader.apply(this, args), read = reader.read.bind(reader);
      let rest = null, paced = false;
      reader.read = async () => {
        if (!rest?.length) { const next = await read(); if (next.done) return next; rest = next.value; }
        const value = rest.slice(0, 65_536);
        rest = rest.subarray(65_536);
        if (!paced && (window.sent = (window.sent ?? 0) + value.length) > 6_000_000) {
          paced = true;
          const player = document.getElementById('player');
          player.playbackRate = 1.5;
          await new Promise(done => { const timer = setInterval(() => { if (player.currentTime > 1.5) { clearInterval(timer); done(); } }, 20); });
        }
        return { done: false, value };
      };
      return reader;
    };
  });
  const page = await tab.open('/tools/youtube/?v=AAAAAAAAAAA');
  await videoSaved(page);
  assert.ok(await page.evaluate(() => window.quotaErrors) > 0, 'the buffer was full');
  assert.ok((await stored(page, 'youtube')).files.includes('/youtube-cache/AAAAAAAAAAA/720.mp4'));
  const state = () => page.evaluate(() => { const { currentTime, paused, playbackRate } = document.getElementById('player'); return { currentTime, paused, playbackRate }; });
  await until(async () => (await state()).currentTime > 5, 'the video to keep playing');
  assert.deepEqual({ ...await state(), currentTime: 0 }, { currentTime: 0, paused: false, playbackRate: 1.5 });
});

test('a small video plays to the end without switching files', async t => {
  const body = makeVideo('small.mp4', 6, '500k');
  const tab = await profile(t, videos(body, 6));
  await tab.context.addInitScript(() => {
    window.sources = 0;
    const src = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
    Object.defineProperty(HTMLMediaElement.prototype, 'src', { ...src, set(value) { window.sources++; src.set.call(this, value); } });
  });
  const page = await tab.open('/tools/youtube/?v=AAAAAAAAAAA');
  await videoSaved(page);
  assert.equal(await page.evaluate(() => window.sources), 1);
});

test('two video tabs keep each other\'s videos, and a removed one stays removed', async t => {
  const body = makeVideo('tabs.mp4', 30, '200k');
  const tab = await profile(t, videos(body, 30));
  const saved = async page => Object.keys((await stored(page, 'youtube')).index.videos ?? {}).sort();
  const one = await tab.open('/tools/youtube/?v=AAAAAAAAAAA');
  await videoSaved(one);
  const two = await tab.open('/tools/youtube/?v=BBBBBBBBBBB');
  await videoSaved(two);
  await two.evaluate(() => document.getElementById('player').pause());
  await one.bringToFront();
  await one.evaluate(() => document.getElementById('player').play());
  await until(async () => (await stored(one, 'youtube')).index.videos.AAAAAAAAAAA?.position > 4, 'the position');
  assert.deepEqual(await saved(one), ['AAAAAAAAAAA', 'BBBBBBBBBBB']);
  // The first tab keeps saving its position after the second one removes the video.
  await two.evaluate(() => { history.pushState({}, '', '?v=AAAAAAAAAAA'); dispatchEvent(new PopStateEvent('popstate')); });
  await two.locator('#video-status', { hasText: 'from this device' }).waitFor();
  await two.click('#remove');
  await until(async () => (await saved(one)).length === 1, 'the removal');
  await one.bringToFront();
  await pause(9000);
  assert.deepEqual(await saved(one), ['BBBBBBBBBBB']);
});

test('a quality one tab looked for in vain stays listed after another tab saves it', async t => {
  const body = makeVideo('listed.mp4', 6, '200k');
  let waiting = true;
  const answers = videos(body, 6);
  const tab = await profile(t, url => {
    if (waiting && url.pathname.endsWith('/prepare')) return { state: 'queued', progress: 0 };
    const answer = answers(url);
    return answer?.qualities ? { ...answer, qualities: [720, 360] } : answer;
  });
  const go = (page, search) => page.evaluate(search => { history.pushState({}, '', '/tools/youtube/' + search); dispatchEvent(new PopStateEvent('popstate')); }, search);
  const qualities = async page => (await stored(page, 'youtube')).index.videos.AAAAAAAAAAA.qualities;
  const one = await tab.open('/tools/youtube/?v=AAAAAAAAAAA');
  await one.waitForFunction(() => document.querySelectorAll('#quality option').length === 2);
  await one.selectOption('#quality', '360');
  await one.locator('#loading-label', { hasText: 'Waiting for the server' }).waitFor();
  await go(one, '');
  waiting = false;
  const two = await tab.open('/tools/youtube/?v=AAAAAAAAAAA');
  await videoSaved(two);
  assert.deepEqual(await qualities(two), { 360: body.length });
  await one.bringToFront();
  await go(one, '?v=BBBBBBBBBBB');
  await videoSaved(one);
  assert.deepEqual(await qualities(one), { 360: body.length });
  await one.locator('#library .yt-card', { hasText: 'Video AAAAAAAAAAA' }).waitFor();
});

test('a saved video whose file is gone is fetched again', async t => {
  const body = makeVideo('gone.mp4', 6, '200k');
  const tab = await profile(t, videos(body, 6));
  const page = await tab.open('/tools/youtube/?v=AAAAAAAAAAA');
  await videoSaved(page);
  await page.evaluate(async () => (await caches.open('webgfa-youtube-v1')).delete('/youtube-cache/AAAAAAAAAAA/720.mp4'));
  tab.posts.length = 0;
  await page.reload();
  await videoSaved(page);
  assert.equal(tab.posts.length, 1);
  const { index, files } = await stored(page, 'youtube');
  assert.deepEqual(index.videos.AAAAAAAAAAA.qualities, { 720: body.length });
  assert.ok(files.includes('/youtube-cache/AAAAAAAAAAA/720.mp4'));
});
