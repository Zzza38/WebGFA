// Run with node --import tsx --test scripts/retro-bowl-files.test.mjs.
// Retro Bowl's synchronous file reads skip the launcher's service worker and reach S3, which answers 403 for files
// it doesn't hold. GameMaker counts a 403 as "exists" and reads the error page as data. sync-files.js answers those
// reads from files fetched through the worker first.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import { chromium } from 'playwright';

const shim = readFileSync(resolve(import.meta.dirname, '../static/games/retro-bowl/sync-files.js'), 'utf8');
// GameMaker's own helpers, as in RetroBowl.js: HEAD for "exists", GET with x-user-defined for the bytes.
const gameMaker = `
  window.exists = url => { const x = new XMLHttpRequest(); x.open('HEAD', url, false); x.send(); return x.status != 404 && x.status != 0; };
  window.read = url => { const x = new XMLHttpRequest(); x.open('GET', url, false); x.overrideMimeType('text/plain; charset=x-user-defined'); x.send(''); return x.responseText; };
  window.readText = url => { let out = null; const x = new XMLHttpRequest(); x.open('GET', url, false); x.onload = () => { if (x.readyState == 4 && x.status == 200) out = x.responseText; }; x.send(null); return out; };`;

test('Retro Bowl reads its data files correctly through the S3 launcher', async t => {
  const app = Fastify();
  app.get('/games/retro-bowl/', (_, reply) => reply.type('text/html').send(`<script>${shim}</script><script>${gameMaker}</script>`));
  app.get('/games/retro-bowl/html5game/:name', (request, reply) => {
    const files = { 'Teams.txt': 'Team,Città\n', 'savedata.ini': '[a]\nb="1"\n' };
    const body = files[request.params.name];
    return body ? reply.type('text/plain').send(body) : reply.code(404).send('missing');
  });
  const port = (await app.listen({ host: '127.0.0.1', port: 0 })).split(':').pop();
  const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined,
    args: ['--host-resolver-rules=MAP bucket.s3.localhost 127.0.0.1, MAP site.localhost 127.0.0.1'] });
  t.after(async () => { await browser.close(); await app.close(); });

  async function open(host) {
    const page = await browser.newPage();
    // Like the bucket: synchronous requests never reach the worker and S3 answers 403 for every data file.
    // The shim's own fetch() goes through (here: straight to the site, standing in for the worker).
    await page.route('**/html5game/**', route => route.request().resourceType() === 'xhr'
      ? route.fulfill({ status: 403, contentType: 'application/xml', body: '<Error><Code>AccessDenied</Code></Error>' })
      : route.continue());
    await page.goto(`http://${host}:${port}/games/retro-bowl/`);
    await page.evaluate(() => window.webgfaGameFiles);
    return page;
  }

  const launcher = await open('bucket.s3.localhost');
  assert.equal(await launcher.evaluate(() => exists('html5game/optiondata.dat')), false, 'a missing file is missing, not a 403 page');
  assert.equal(await launcher.evaluate(() => exists('html5game/Teams.txt')), true);
  assert.equal(await launcher.evaluate(() => readText('html5game/Teams.txt')), 'Team,Città\n');
  const bytes = await launcher.evaluate(() => Array.from(read('html5game/Teams.txt'), c => c.charCodeAt(0) & 0xff));
  assert.deepEqual(bytes, [...Buffer.from('Team,Città\n')]);
  assert.equal(await launcher.evaluate(() => readText('html5game/savedata.ini')), '[a]\nb="1"\n');
  // Other synchronous requests are left alone.
  assert.equal(await launcher.evaluate(() => exists('html5game/not-a-game-file.txt')), true, 'unlisted files still go to the network');

  // On WebGFA's own address the shim stays out of the way.
  const site = await open('site.localhost');
  assert.equal(await site.evaluate(() => window.webgfaGameFiles), undefined);
  assert.equal(await site.evaluate(() => exists('html5game/optiondata.dat')), true, 'the route above still answers 403 here');
});
