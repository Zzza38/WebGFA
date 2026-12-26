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

/** A tone long enough to be playing while a test looks at it. */
function makeSong() {
  const file = join(dir, 'song.mp4');
  if (!existsSync(file)) execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=60', '-c:a', 'libopus', '-b:a', '16k', file]);
  return readFileSync(file);
}
/** Which icons of the play button can be seen, and what the player is doing. */
const button = page => page.evaluate(() => {
  const audio = document.getElementById('audio');
  return { icons: ['play', 'pause', 'load'].filter(name => getComputedStyle(document.getElementById('icon-' + name)).display !== 'none').join(),
    label: document.getElementById('play').getAttribute('aria-label'), playing: !audio.paused, loaded: audio.hasAttribute('src'), time: audio.currentTime };
});

test('the play button shows what the player does, and never starts the last song under the next one\'s title', async t => {
  const body = makeSong(), answers = music({ list: playlist('list', 3) });
  let answer, held, broken = false;
  const tab = await profile(t, async (url, post) => {
    if (url.pathname.includes('/file/')) return { type: 'audio/mp4', body };
    if (post?.spotifyId === 'list1' && tab.waiting) { await held; if (broken) return { status: 403, json: { error: 'age-restricted' } }; }
    return answers(url, post);
  });
  const page = await openList(tab, 'list');
  await row(page, 'collection-tracks', 'Song list0').locator('.sp-row__main').click();
  await until(async () => (await button(page)).time > 0.3, 'the first song');
  assert.deepEqual({ ...await button(page), time: 0 }, { icons: 'pause', label: 'Pause', playing: true, loaded: true, time: 0 });
  await page.click('#play');
  await until(async () => (await button(page)).icons === 'play', 'the pause');
  await page.click('#play');
  await until(async () => (await button(page)).icons === 'pause', 'the song to go on');
  // The next one takes a while, and then can't be played.
  held = new Promise(done => { answer = done; });
  tab.waiting = broken = true;
  await page.click('#next');
  await until(async () => (await button(page)).icons === 'load', 'the spinner');
  await page.click('#play');
  await pause(400);
  assert.deepEqual({ ...await button(page), label: '' }, { icons: 'load', label: '', playing: false, loaded: false, time: 0 });
  answer();
  await page.locator('#bar-status', { hasText: 'age-restricted' }).waitFor();
  assert.equal((await button(page)).icons, 'play');
  broken = false;
  await page.click('#play');
  await until(async () => (await button(page)).time > 0.2, 'the second try');
  assert.equal(await page.locator('#now-title').textContent(), 'Song list1');
  assert.equal((await button(page)).icons, 'pause');
});

test('a list where every song fails is tried once, and one bad song is skipped', async t => {
  const answers = music({ list: playlist('list', 3), other: playlist('other', 3) });
  let status = 404;
  const tab = await profile(t, (url, body) => body?.spotifyId?.startsWith('list') || body?.spotifyId === 'other0' ? { status, json: { error: 'no' } } : answers(url, body));
  const page = await openList(tab, 'list');
  await page.locator('#repeat').dispatchEvent('click'); // the player isn't up yet
  await page.click('#collection-play');
  await until(() => tab.posts.length === 3, 'all three');
  await pause(4000);
  assert.deepEqual(tab.posts.map(body => body.spotifyId), ['list0', 'list1', 'list2']);
  assert.equal(await page.locator('#bar-status').textContent(), 'no');
  // Pressing play starts over. A login that ended fails for every song, so the first answer is enough.
  tab.posts.length = 0;
  status = 401;
  await page.click('#collection-play');
  await until(() => tab.posts.length, 'the first');
  await pause(2500);
  assert.equal(tab.posts.length, 1);
  status = 404;
  await page.fill('#search', 'https://open.spotify.com/playlist/other');
  await page.press('#search', 'Enter');
  await page.locator('#collection-name', { hasText: 'other' }).waitFor();
  await page.click('#collection-play');
  await nowPlaying(page, 'Song other1');
});

test('after the login ended, the songs on this device still play', async t => {
  const body = makeSong(), answers = music({ list: playlist('list', 6), some: { ...playlist('some', 0), tracks: [song('list0'), song('list3'), song('list5')] } });
  let loggedOut = false;
  const tab = await profile(t, (url, post) => loggedOut && url.pathname.startsWith('/api/spotify/') && url.pathname !== '/api/spotify/link' ? { status: 401, json: { error: 'Log in' } }
    : url.pathname.includes('/file/') ? { type: 'audio/mp4', body } : answers(url, post));
  const page = await openList(tab, 'some');
  await page.click('#collection-save');
  await page.locator('#collection-progress', { hasText: '3 of 3' }).waitFor();
  loggedOut = true;
  await page.fill('#search', 'https://open.spotify.com/playlist/list');
  await page.press('#search', 'Enter');
  await page.locator('#collection-name', { hasText: 'list' }).waitFor();
  const playing = async title => { await nowPlaying(page, title); await until(async () => (await button(page)).playing, title + ' to play'); };
  await page.click('#collection-play');
  await playing('Song list0');
  // Saved songs in the queue come first, and the ones that would need the server stay in it.
  for (const title of ['Song list4', 'Song list5']) await row(page, 'collection-tracks', title).getByTitle('Add to queue').click();
  tab.posts.length = 0;
  await page.click('#next');
  await page.locator('#bar-status', { hasText: 'Log in' }).waitFor();
  assert.equal(await page.locator('#now-title').textContent(), 'Song list4');
  await playing('Song list5');
  await page.click('#next');
  await page.locator('#bar-status', { hasText: 'Log in' }).waitFor();
  assert.equal(await page.locator('#now-title').textContent(), 'Song list1');
  await playing('Song list3');
  assert.equal(await page.locator('#bar-status').textContent(), '');
  // Nothing after the last one: the list ends there, or starts over when it repeats.
  const last = row(page, 'collection-tracks', 'Song list4').locator('.sp-row__main');
  await row(page, 'library', 'Song list5').getByTitle('Remove from this device').click();
  await until(async () => !(await stored(page, 'spotify')).index.tracks['sp:list5'], 'the removal');
  await last.click();
  await page.locator('#bar-status', { hasText: 'Log in' }).waitFor();
  await pause(2500);
  assert.equal(await page.locator('#now-title').textContent(), 'Song list4');
  assert.equal(await page.locator('#bar-status').textContent(), 'Log in');
  await page.click('#repeat');
  await last.click();
  await playing('Song list0');
});

test('songs that arrive after their playlist or the library was removed are not kept', async t => {
  const answers = music({ list: playlist('list', 6), other: { ...playlist('other', 1), tracks: [song('list3')] } });
  let slow = null;
  const tab = await profile(t, async (url, body) => { if (body) await slow; return answers(url, body); });
  const page = await openList(tab, 'other');
  await page.click('#collection-save');
  await page.locator('#collection-progress', { hasText: '1 of 1' }).waitFor();
  const saved = async () => Object.keys((await stored(page, 'spotify')).index.tracks ?? {}).sort();
  const files = async () => (await stored(page, 'spotify')).files.filter(file => file.endsWith('.m4a')).length;
  const start = async () => {
    let send;
    slow = new Promise(done => { send = done; });
    await page.fill('#search', 'https://open.spotify.com/playlist/list');
    await page.press('#search', 'Enter');
    await page.locator('#collection-name', { hasText: 'list' }).waitFor();
    tab.posts.length = 0;
    await page.click('#collection-save');
    await until(() => tab.posts.length === 4, 'four songs');
    return send;
  };
  let send = await start();
  // Changing your mind doesn't stop the save.
  await page.click('#collection-remove');
  await page.locator('#confirm').getByRole('button', { name: 'Cancel' }).click();
  await page.locator('#confirm').waitFor({ state: 'hidden' });
  await page.click('#collection-remove');
  await page.click('#confirm-action');
  await until(async () => !(await stored(page, 'spotify')).index.collections['playlist:list'], 'the removal');
  send();
  await page.locator('#collection-save', { hasText: 'Save for offline' }).waitFor();
  await pause(500);
  assert.deepEqual(await saved(), ['sp:list3'], 'the other playlist still has this one');
  assert.equal(await files(), 1);
  assert.equal(tab.posts.length, 4);
  send = await start();
  await page.click('#clear');
  await page.click('#confirm-action');
  await until(async () => !(await saved()).length, 'an empty library');
  send();
  await page.locator('#collection-save', { hasText: 'Save for offline' }).waitFor();
  await pause(500);
  assert.deepEqual([await saved(), await files()], [[], 0]);
});

test('a song whose video is already saved as another song is listed too, without a second download', async t => {
  let downloads = 0;
  const answers = music({ list: playlist('list', 1) }, () => 'same');
  const tab = await profile(t, (url, body) => { if (url.pathname.includes('/file/')) downloads++; return answers(url, body); });
  const page = await openList(tab, 'list');
  await row(page, 'collection-tracks', 'Song list0').locator('.sp-row__main').click();
  await until(async () => (await stored(page, 'spotify')).index.tracks?.['sp:list0'], 'the first save');
  await page.fill('#search', 'same');
  await page.press('#search', 'Enter');
  await row(page, 'results', 'same').locator('.sp-row__main').click();
  await nowPlaying(page, 'same');
  assert.equal(await page.locator('#bar-status').textContent(), '');
  await page.locator('#results .sp-saved').waitFor();
  const keys = async () => Object.keys((await stored(page, 'spotify')).index.tracks).sort();
  assert.deepEqual([await keys(), downloads], [['sp:list0', 'yt:same'], 1]);
  // Either one can go without taking the other's audio.
  await page.locator('#library .sp-row', { hasText: 'Song list0' }).getByTitle('Remove from this device').click();
  await until(async () => (await keys()).join() === 'yt:same', 'the removal');
  assert.ok((await stored(page, 'spotify')).files.includes('/spotify-cache/audio/same.m4a'));
});

test('leaving a slow search or link clears its note', async t => {
  const answers = music({ list: playlist('list', 1) });
  let slow = null;
  const tab = await profile(t, async (url, body) => { if (/search|link/.test(url.pathname)) await slow; return answers(url, body); });
  const page = await openList(tab, 'list');
  await page.click('#collection-save');
  await page.locator('.sp-card').waitFor();
  const status = page.locator('#status');
  for (const text of ['words', 'https://open.spotify.com/playlist/list?x']) {
    for (const leave of [() => page.locator('.sp-card').click(), () => page.evaluate(() => { history.pushState({}, '', '/tools/spotify/'); dispatchEvent(new PopStateEvent('popstate')); })]) {
      let send;
      slow = new Promise(done => { send = done; });
      await page.fill('#search', text);
      await page.press('#search', 'Enter');
      await status.getByText(/Searching|Loading/).waitFor();
      await leave();
      send();
      await pause(300);
      assert.equal(await status.textContent(), '');
    }
  }
});

test('the keyboard stays on a song when the lists are drawn again, and the mouse leaves nothing behind', async t => {
  const list = playlist('list', 6);
  list.tracks[4] = list.tracks[1]; // the same song twice
  const tab = await profile(t, music({ list }));
  const page = await openList(tab, 'list');
  await page.click('#collection-save');
  await page.locator('#collection-progress', { hasText: '6 of 6' }).waitFor();
  await pause(500);
  const focused = () => page.evaluate(() => {
    const row = document.activeElement.closest('.sp-row');
    return row && [row.parentElement.id, [...row.parentElement.children].indexOf(row), row.dataset.key, document.activeElement.getAttribute('aria-label')];
  });
  const press = async (list, index, name) => {
    await page.locator(`#${list} .sp-row`).nth(index).getByRole('button', { name }).focus();
    await page.evaluate(list => { window.old = document.querySelector(`#${list} .sp-row`); }, list);
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !window.old.isConnected);
    await pause(100);
  };
  await press('collection-tracks', 4, /^Play/);
  assert.deepEqual(await focused(), ['collection-tracks', 4, 'sp:list1', 'Play Song list1 by z']);
  // Playing from the library moves the song to the top.
  const key = await page.locator('#library .sp-row').nth(3).getAttribute('data-key');
  await press('library', 3, /^Play/);
  assert.deepEqual((await focused()).slice(0, 3), ['library', 0, key]);
  // A removed song leaves the one that took its place.
  const next = await page.locator('#library .sp-row').nth(3).getAttribute('data-key');
  await press('library', 2, /^Remove/);
  assert.deepEqual((await focused()).slice(0, 3), ['library', 2, next]);
  await page.locator('#library .sp-row').nth(1).locator('.sp-row__main').click();
  await pause(800);
  assert.equal(await page.evaluate(() => document.activeElement.tagName), 'BODY');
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

const go = (page, search) => page.evaluate(search => { history.pushState({}, '', '/tools/youtube/' + search); dispatchEvent(new PopStateEvent('popstate')); }, search);
const clock = page => page.evaluate(() => { const { currentTime, paused, readyState } = document.getElementById('player'); return { time: currentTime, paused, ready: readyState }; });

test('opening another saved video keeps the place it was left at', async t => {
  const body = makeVideo('place.mp4', 60, '200k');
  const tab = await profile(t, videos(body, 60));
  const page = await tab.open('/tools/youtube/?v=AAAAAAAAAAA');
  await videoSaved(page);
  await go(page, '?v=BBBBBBBBBBB');
  await videoSaved(page);
  await page.evaluate(async () => {
    const cache = await caches.open('webgfa-youtube-v1'), index = await (await cache.match('/youtube-cache/index.json')).json();
    index.videos.BBBBBBBBBBB.position = 40;
    await cache.put('/youtube-cache/index.json', new Response(JSON.stringify(index)));
  });
  await go(page, '?v=AAAAAAAAAAA');
  await page.reload();
  await until(async () => (await clock(page)).time > 0.5, 'the first video');
  await page.evaluate(() => document.getElementById('player').pause());
  await pause(5500);
  await page.locator('#library .yt-card', { hasText: 'BBBBBBBBBBB' }).click();
  await until(async () => (await clock(page)).ready >= 2, 'the second video');
  await pause(500);
  const { time } = await clock(page);
  assert.ok(time >= 39 && time < 45, `it started at ${time}`);
});

/** A video in several qualities. The server takes as long as `held(quality)` says, and its details as long as `details`. */
async function severalQualities(t, saved) {
  const body = makeVideo('qualities.mp4', 60, '200k'), answers = videos(body, 60);
  const waits = {};
  const tab = await profile(t, async (url, post) => {
    if (post) await waits.prepare;
    if (url.pathname.includes('/video/')) await waits.details;
    const answer = answers(url, post);
    return answer?.qualities ? { ...answer, description: 'About it', qualities: [1080, 720, 480, 360] } : answer;
  });
  const page = await tab.open('/tools/youtube/?v=AAAAAAAAAAA');
  for (const quality of saved) {
    await page.waitForFunction(() => document.querySelectorAll('#quality option').length === 4);
    if (await page.locator('#quality').inputValue() !== quality) await page.selectOption('#quality', quality);
    await page.locator('#video-status', { hasText: `Saved on this device at ${quality}p` }).waitFor({ timeout: 30_000 });
  }
  const hold = name => { let done; waits[name] = new Promise(resolve => { done = resolve; }); return () => { waits[name] = null; done(); }; };
  return { page, tab, hold };
}

test('another quality goes on from where the video is by then, and stays paused if it was', async t => {
  const { page, hold } = await severalQualities(t, ['720', '480']);
  const seek = (time, play) => page.evaluate(([time, play]) => { const player = document.getElementById('player'); player.currentTime = time; return play ? player.play() : player.pause(); }, [time, play]);
  const near = (time, from, to) => assert.ok(time >= from && time < to, `it is at ${time}`);
  await seek(20, false);
  await page.selectOption('#quality', '720');
  await page.locator('#video-status', { hasText: 'Playing 720p from this device' }).waitFor();
  await pause(700);
  let now = await clock(page);
  assert.equal(now.paused, true);
  near(now.time, 19.9, 20.1);
  // This one has to download. The old one plays on, and is paused while the server works.
  await seek(20, true);
  let send = hold('prepare');
  await page.selectOption('#quality', '360');
  await until(async () => (await clock(page)).time > 23, 'the old one to play on');
  send();
  await page.locator('#video-status', { hasText: 'Saved on this device at 360p' }).waitFor();
  await pause(300);
  now = await clock(page);
  assert.equal(now.paused, false);
  near(now.time, 23, 30);
  send = hold('prepare');
  await page.selectOption('#quality', '1080');
  await seek(33, false);
  await pause(300);
  send();
  await page.locator('#video-status', { hasText: 'Saved on this device at 1080p' }).waitFor();
  await pause(500);
  now = await clock(page);
  assert.equal(now.paused, true);
  near(now.time, 32.9, 33.1);
});

test('changing quality while the details load still shows them', async t => {
  const { page, hold } = await severalQualities(t, ['720', '480']);
  const send = hold('details');
  await page.reload();
  await page.locator('#video-status', { hasText: 'from this device' }).waitFor();
  await page.selectOption('#quality', '720');
  await page.locator('#video-status', { hasText: 'Playing 720p from this device' }).waitFor();
  send();
  await page.locator('#description-box').waitFor();
  assert.equal(await page.locator('#quality option').count(), 4);
  assert.equal(await page.locator('#quality').inputValue(), '720');
  await pause(300);
  assert.equal(await page.locator('#video-status').textContent(), 'Playing 720p from this device.');
});

test('a video removed while its details load stays removed', async t => {
  for (const remove of ['#remove', '#clear']) {
    const { page, tab, hold } = await severalQualities(t, ['720']);
    const send = hold('details');
    await page.reload();
    await page.locator('#video-status', { hasText: 'from this device' }).waitFor();
    tab.posts.length = 0;
    await page.click(remove);
    if (remove === '#clear') await page.click('#confirm-action');
    await page.locator('#library-empty').waitFor();
    send();
    await page.locator('#description-box').waitFor();
    await pause(500);
    assert.deepEqual([tab.posts, (await stored(page, 'youtube')).index.videos ?? {}], [[], {}]);
    assert.equal(await page.locator('#quality').inputValue(), '720');
    assert.equal((await clock(page)).paused, false);
  }
});
