// Run with node --import tsx --test scripts/gamemaker-files.test.mjs.
// GameMaker games read data files with synchronous XHR, which skips the launcher's service worker and reaches S3.
// S3 answers 403 for files it doesn't hold, GameMaker counts that as "exists" and reads the error page as data.
// /assets/js/gamemaker-files.js answers those reads from files fetched through the worker first.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { readGameFile } from './games.mjs';
import Fastify from 'fastify';
import { chromium } from 'playwright';

const root = resolve(import.meta.dirname, '..');
const shared = readFileSync(resolve(root, 'static/assets/js/gamemaker-files.js'), 'utf8');
// GameMaker's own helpers, as in RetroBowl.js: HEAD for "exists", GET with x-user-defined for the bytes.
const gameMaker = `
  function GameMaker_Init() { window.startedWith = { teams: readText('html5game/Teams.txt'), options: exists('html5game/optiondata.dat') }; }
  window.exists = url => { const x = new XMLHttpRequest(); x.open('HEAD', url, false); x.send(); return x.status != 404 && x.status != 0; };
  window.read = url => { const x = new XMLHttpRequest(); x.open('GET', url, false); x.overrideMimeType('text/plain; charset=x-user-defined'); x.send(''); return x.responseText; };
  window.readText = url => { let out = null; const x = new XMLHttpRequest(); x.open('GET', url, false); x.onload = () => { if (x.readyState == 4 && x.status == 200) out = x.responseText; }; x.send(null); return out; };`;
const files = 'html5game/optiondata.dat,html5game/Teams.txt,html5game/savedata.ini';

test('GameMaker games read their data files correctly through the S3 launcher', async t => {
  const app = Fastify();
  app.get('/assets/js/gamemaker-files.js', (_, reply) => reply.type('text/javascript').send(shared));
  for (const start of ['onload', 'inline']) {
    app.get(`/games/${start}/`, (_, reply) => reply.type('text/html').send(`<script>${gameMaker}</script>
      <script src="/assets/js/gamemaker-files.js" data-files="${files}"></script>
      <script>${start === 'onload' ? 'window.onload = GameMaker_Init;' : 'GameMaker_Init();'}</script>`));
  }
  app.get('/games/:game/html5game/:name', (request, reply) => {
    const body = { 'Teams.txt': 'Team,Città\n', 'savedata.ini': '[a]\nb="1"\n' }[request.params.name];
    return body ? reply.type('text/plain').send(body) : reply.code(404).send('missing');
  });
  app.get('/games/:game/other.json', async () => ({ ok: true }));
  const port = (await app.listen({ host: '127.0.0.1', port: 0 })).split(':').pop();
  const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined,
    args: ['--host-resolver-rules=MAP bucket.s3.localhost 127.0.0.1, MAP site.localhost 127.0.0.1'] });
  t.after(async () => { await browser.close(); await app.close(); });

  async function open(host, game = 'onload') {
    const page = await browser.newPage();
    // Like the bucket: synchronous requests never reach the worker, and S3 answers 403 for every data file.
    // The loader's own fetch() goes through (here straight to the server, standing in for the worker).
    await page.route('**/html5game/**', route => route.request().resourceType() === 'xhr'
      ? route.fulfill({ status: 403, contentType: 'application/xml', body: '<Error><Code>AccessDenied</Code></Error>' })
      : route.continue());
    await page.goto(`http://${host}:${port}/games/${game}/`);
    await page.waitForFunction(() => window.startedWith, null, { timeout: 5000 }).catch(() => {});
    return page;
  }

  for (const game of ['onload', 'inline']) {
    const launcher = await open('bucket.s3.localhost', game);
    assert.deepEqual(await launcher.evaluate(() => window.startedWith), { teams: 'Team,Città\n', options: false },
      `${game}: the game starts only once the files are in, and sees real data`);
    assert.equal(await launcher.evaluate(() => exists('html5game/Teams.txt')), true);
    const bytes = await launcher.evaluate(() => Array.from(read('html5game/Teams.txt'), c => c.charCodeAt(0) & 0xff));
    assert.deepEqual(bytes, [...Buffer.from('Team,Città\n')]);
    assert.equal(await launcher.evaluate(() => readText('html5game/savedata.ini')), '[a]\nb="1"\n');
    assert.equal(await launcher.evaluate(() => exists('html5game/unlisted.txt')), true, 'unlisted files still go to the network');
  }

  // The game's other requests go out exactly as it made them. An open() with no third argument is asynchronous.
  const requests = await (await open('bucket.s3.localhost')).evaluate(async () => {
    const x = new XMLHttpRequest();
    x.open('GET', 'other.json');
    x.responseType = 'json';
    const done = new Promise(resolve => { x.onloadend = resolve; });
    x.send();
    const early = x.readyState;
    await done;
    return { early, status: x.status, body: x.response };
  });
  assert.deepEqual(requests, { early: 1, status: 200, body: { ok: true } });

  // On WebGFA's own address the loader stays out of the way.
  const site = await open('site.localhost');
  assert.equal(await site.evaluate(() => window.webgfaGameFiles), undefined);
  assert.equal(await site.evaluate(() => exists('html5game/optiondata.dat')), true, 'the route above still answers 403 here');
});

test('each launcher-affected GameMaker game loads the shared file loader with its files', async () => {
  const pages = {
    'retro-bowl': 'html5game/Teams.txt', 'retro-bowl-old': 'html5game/LanguageUS.txt', 'tiny-fishing': 'html5game/trads.csv',
    'amidst-the-sky': 'Clouds/Save.ini', 'idle-breakout': 'assets/save.dat',
  };
  for (const [game, file] of Object.entries(pages)) {
    const html = await readGameFile(`${game}/index.html`);
    const tag = /<script src="\/assets\/js\/gamemaker-files\.js" data-files="([^"]+)"><\/script>/.exec(html);
    assert.ok(tag, game);
    assert.ok(tag[1].split(',').includes(file), `${game} lists ${file}`);
    // It has to come after the game script defines GameMaker_Init and before anything calls it.
    assert.ok(html.indexOf(tag[0]) < html.search(/GameMaker_Init[;(]/), `${game}: loader before the start call`);
  }
});
