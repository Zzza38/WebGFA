// Run with node --import tsx --test scripts/spotify.test.mjs. Spotify and YouTube Music are stubbed, and a small script
// stands in for yt-dlp.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test, { after, beforeEach } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';

const dir = mkdtempSync(join(tmpdir(), 'webgfa-spotify-'));
const script = (name, text) => { writeFileSync(join(dir, name), text); chmodSync(join(dir, name), 0o755); return join(dir, name); };
process.env.WEBGFA_DB = join(dir, 'test.db');
process.env.WEBGFA_YTDLP = script('yt-dlp', `#!${process.execPath}
const args = process.argv.slice(2);
if (args.at(-1).startsWith('ytsearch')) { console.log('{"entries":[]}'); return; }
if (args.at(-1).endsWith('DEADVIDEO01')) { console.error('ERROR: [youtube] DEADVIDEO01: This video is unavailable'); process.exit(1); }
if (args.at(-1).endsWith('BUSYVIDEO01')) { console.error('ERROR: [youtube] BUSYVIDEO01: Sign in to confirm you\u2019re not a bot'); process.exit(1); }
require('node:fs').writeFileSync(args[args.indexOf('-o') + 1].replace('%(ext)s', 'm4a'), 'song');
`);
script('ffmpeg', `#!${process.execPath}\nrequire('node:fs').writeFileSync(process.argv.at(-1), 'converted');\n`);
process.env.PATH = dir + delimiter + process.env.PATH;
delete process.env.SPOTIFY_CLIENT_ID;
delete process.env.SPOTIFY_CLIENT_SECRET;
const { db, users } = await import('../src/database.ts');
const { registerSpotify, score } = await import('../src/spotify.ts');
const app = Fastify();
await app.register(cookie);
registerSpotify(app, dir);
users.create({ username: 'one', password: 'x', session_id: 'session-one' });

const id = name => name.padEnd(22, 'x');
const artistRun = text => ({ text, navigationEndpoint: { browseEndpoint: { browseEndpointContextSupportedConfigs: { browseEndpointContextMusicConfig: { pageType: 'MUSIC_PAGE_TYPE_ARTIST' } } } } });
/** One song the way YouTube Music's search lists it. */
const listed = (videoId, title, artist, clock) => ({ musicResponsiveListItemRenderer: {
  playlistItemData: { videoId },
  thumbnail: { musicThumbnailRenderer: { thumbnail: { thumbnails: [{ url: 'https://lh3.googleusercontent.com/cover=w120-h120-l90-rj' }] } } },
  flexColumns: [[{ text: title }], [artistRun(artist), { text: ' \u2022 ' }, { text: clock }]]
    .map(runs => ({ musicResponsiveListItemFlexColumnRenderer: { text: { runs } } })),
} });
let songs, embeds, api, asked;
beforeEach(() => { songs = []; embeds = {}; api = () => ({ status: 404 }); asked = []; });
globalThis.fetch = async input => {
  const url = new URL(input);
  asked.push(url);
  const answer = (body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  if (url.hostname === 'music.youtube.com') return songs ? answer(songs) : answer('', 503);
  if (url.hostname === 'open.spotify.com' && url.pathname.startsWith('/embed/')) {
    const entity = embeds[url.pathname.slice(7)];
    return entity ? answer(`<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { state: { data: { entity } } } } })}</script>`) : answer('', 502);
  }
  if (url.hostname === 'accounts.spotify.com') return answer({ access_token: 'token', expires_in: 3600 });
  if (url.hostname === 'api.spotify.com') { const { status = 200, body = {} } = api(url); return answer(body, status); }
  throw new Error('unexpected request to ' + url.hostname);
};
after(async () => { await app.close(); db.close(); await sleep(50); rmSync(dir, { recursive: true, force: true }); });

const get = (url, user = 'one') => app.inject({ url, cookies: user ? { uid: 'session-' + user } : {} });
const link = (kind, name) => get('/api/spotify/link?url=' + encodeURIComponent(`https://open.spotify.com/${kind}/${id(name)}`));
/** Asks for a song like the page does and waits until it's ready or has failed. */
async function play(name) {
  let job = (await app.inject({ method: 'POST', url: '/api/spotify/prepare', cookies: { uid: 'session-one' }, payload: { spotifyId: id(name) } })).json();
  for (let i = 0; i < 100 && job.videoId && !['ready', 'error'].includes(job.state); i++) {
    await sleep(50);
    job = (await get('/api/spotify/prepare/' + job.videoId)).json();
  }
  return job;
}

test('visitors who are not signed in are refused however the path is written', async () => {
  for (const path of ['/api/spotify/', '/api/spotif%79/', '/%61pi/spotify/']) {
    for (const rest of ['me', 'search?q=x', 'link?url=x', 'match/' + id('a'), 'file/aaaaaaaaaaa', 'art?u=x']) {
      assert.equal((await get(path + rest, null)).statusCode, 401, path + rest);
    }
    assert.equal((await app.inject({ method: 'POST', url: path + 'prepare', payload: { videoId: 'aaaaaaaaaaa' } })).statusCode, 401);
    assert.equal((await get(path + 'me')).json().user, 'one');
  }
  assert.equal(asked.length, 0);
});

test('a failed search or link is not kept by the browser', async () => {
  const failed = await link('playlist', 'down');
  assert.equal(failed.statusCode, 502);
  assert.equal(failed.headers['cache-control'], 'private, no-store');
  songs = [listed('aaaaaaaaaaa', 'Song', 'Singer', '3:00')];
  const worked = await get('/api/spotify/search?q=song');
  assert.equal(worked.headers['cache-control'], 'private, max-age=600');
  assert.match(decodeURIComponent(worked.json().tracks[0].art), /=w226-h226-l90-rj$/);
});

test('a list that Spotify may have cut short says so', async () => {
  const rows = (count, first = 'track') => Array.from({ length: count }, (_, i) => ({ uri: `spotify:${i ? 'track' : first}:${id('t' + i)}`, title: 'Song', subtitle: 'Singer' }));
  for (const [kind, name, trackList, tracks, truncated] of [
    ['album', 'long', rows(100), 100, true],
    ['album', 'short', rows(12), 12, false],
    ['playlist', 'long', rows(100), 100, true],
    ['playlist', 'almost', rows(99), 99, false],
    ['playlist', 'episode', rows(100, 'episode'), 99, true],
    ['artist', 'top', rows(100), 100, false],
  ]) {
    embeds[`${kind}/${id(name)}`] = { name, trackList };
    const answer = (await link(kind, name)).json();
    assert.deepEqual([answer.tracks.length, answer.truncated], [tracks, truncated], `${kind} ${name}`);
  }
});

test('with a Spotify app, search and long playlists stay within what Spotify allows', async t => {
  process.env.SPOTIFY_CLIENT_ID = process.env.SPOTIFY_CLIENT_SECRET = 'x';
  t.after(() => { delete process.env.SPOTIFY_CLIENT_ID; delete process.env.SPOTIFY_CLIENT_SECRET; });
  const track = i => ({ id: id('p' + i), name: 'Song ' + i, duration_ms: 1000, artists: [{ name: 'Singer' }], type: 'track' });
  api = url => {
    const limit = Number(url.searchParams.get('limit')), offset = Number(url.searchParams.get('offset'));
    if (url.pathname === '/v1/search') return limit > 10 ? { status: 400 } : { body: { tracks: { items: [track(0)], next: null, total: 1 } } };
    if (url.pathname.endsWith('/items')) return { body: { total: 150,
      items: Array.from({ length: offset ? 50 : 100 }, (_, i) => ({ item: track(offset + i) })),
      next: offset ? null : `https://api.spotify.com${url.pathname}?limit=100&offset=100` } };
    if (/^\/v1\/playlists\/\w+$/.test(url.pathname)) return { body: { name: 'Long one' } };
    return { status: 404 };
  };
  assert.equal((await get('/api/spotify/search?q=anything')).json().source, 'spotify');
  const playlist = (await link('playlist', 'whole')).json();
  assert.deepEqual([playlist.tracks.length, playlist.total, playlist.truncated], [150, 150, false]);
});

test('a different song by the same artist is not a match', () => {
  const rate = (title, song, { artist = 'Singer', duration = 200, theirs = 201 } = {}) =>
    score({ title, artists: [artist], duration }, { videoId: 'x', title: song, artists: [artist], duration: theirs, official: true });
  for (const [title, song] of [
    ['Girl Crush - Recorded at Metropolis Studios, London', 'Matilda'], ['Wonderwall', 'YOUtopia'],
    ["Summer's End", 'Motion Sickness'], ['Spooky', 'Steal'], ['Intentions', 'Home'],
    ['22', 'Style'], ['1979', 'Zero'], ['1979', '1989'], ['Style', '22'], ['22', '\u685c'], ['Home', 'Hole'],
    ['!!!', 'Hello'], ['!!!', 'Hello!!!'], ['Hello', '!!!'], ['!!!', '???'], ['The Night', 'The Ocean'], ['Me', 'Home'], ['\uc0ac\ub791', '\uc774\ubcc4'],
  ]) assert.ok(rate(title, song) < 30, `${title} is not ${song}`);
  for (const [title, song] of [
    ['Wonderwall', 'Wonderwall'], ['Song (feat. Someone) - Remastered 2011', 'Song'], ['LoveGame', 'Love Game'],
    ['B.Y.O.B.', 'BYOB'], ['\u6cb3\u6d41', 'Kawa'], ['Kawa', '\u6cb3\u6d41'], ['Song Name Part 2', 'Singer - Song Name Pt. 2'],
    ['\u611b\u4f60', '\u7231\u4f60'], ['\u3055\u304f\u3089', '\u685c'], ['\u611b\u4f60 MV', '\u7231\u4f60 Audio'], ['\u0412\u0435\u0441\u043d\u0430', 'Vesna'],
    ['Stra\u00dfe', 'Strasse'], ['Gangsta', 'Gansta'], ['Gangsta', 'Singer - Gansta'], ['22', 'Singer - 22'],
    ['!!!', '!!!'], ['!!!', 'Singer - !!! (Official)'], ['(With You)', 'With You'], ['The The', 'The'], ['The End', 'End'],
  ]) assert.ok(rate(title, song) >= 55, `${title} is ${song}: ${rate(title, song)}`);
});

test('a song whose video was removed is matched again', async () => {
  embeds[`track/${id('gone')}`] = { name: 'Gone Song', artists: [{ name: 'Singer' }], duration: 180_000 };
  songs = [listed('DEADVIDEO01', 'Gone Song', 'Singer', '3:00')];
  const first = await play('gone');
  assert.deepEqual([first.videoId, first.error], ['DEADVIDEO01', 'This video is unavailable.']);
  // YouTube Music still lists the dead upload first.
  songs = [listed('DEADVIDEO01', 'Gone Song', 'Singer', '3:00'), listed('GOODVIDEO02', 'Gone Song', 'Singer', '3:01')];
  const second = await play('gone');
  assert.deepEqual([second.videoId, second.state], ['GOODVIDEO02', 'ready']);
});

test('a video YouTube refuses for now keeps its match', async () => {
  embeds[`track/${id('busy')}`] = { name: 'Busy Song', artists: [{ name: 'Singer' }], duration: 180_000 };
  songs = [listed('BUSYVIDEO01', 'Busy Song', 'Singer', '3:00')];
  assert.match((await play('busy')).error, /rate-limiting/);
  asked = [];
  assert.equal((await play('busy')).videoId, 'BUSYVIDEO01');
  assert.equal(asked.length, 0, 'no new search');
});
