// Run with node --test scripts/games-cli.test.mjs.
// Runs scripts/games.mjs in a scratch checkout against a local stand-in for R2 and the CDN.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const sha = body => createHash('sha256').update(body).digest('base64url');

async function checkout(t) {
  const dir = mkdtempSync(join(tmpdir(), 'webgfa-games-'));
  const objects = new Map();
  const hooks = {};
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const key = decodeURIComponent(new URL(request.url, 'http://x').pathname).replace(/^\/(?:webgfa-cdn\/)?games\//, '');
    await hooks[request.method]?.(key);
    if (request.method === 'PUT') {
      const intact = request.headers['content-md5'] === createHash('md5').update(body).digest('base64')
        && request.headers['x-amz-content-sha256'] === createHash('sha256').update(body).digest('hex');
      if (intact) objects.set(key, body);
      return response.writeHead(intact ? 200 : 400).end();
    }
    const object = objects.get(key);
    if (!object) return response.writeHead(404).end();
    response.writeHead(200, { 'content-length': object.length }).end(request.method === 'HEAD' ? undefined : object);
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true, force: true }); });

  mkdirSync(join(dir, 'scripts'));
  copyFileSync(join(import.meta.dirname, 'games.mjs'), join(dir, 'scripts/games.mjs'));
  symlinkSync(resolve(import.meta.dirname, '../node_modules'), join(dir, 'node_modules'), 'dir');
  const manifestFile = join(dir, 'game-assets.json');
  writeFileSync(manifestFile, '{}');
  const manifest = () => JSON.parse(readFileSync(manifestFile, 'utf8'));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const node = (...args) => new Promise(done => {
    const child = spawn(process.execPath, args, { cwd: dir, env: { ...process.env, HOME: dir, WEBGFA_GAME_CDN: origin, WEBGFA_GAME_CACHE: join(dir, 'cache'),
      R2_ENDPOINT: origin, R2_ACCESS_KEY_ID: 'made-up', R2_SECRET_ACCESS_KEY: 'made-up', R2_BUCKET: 'webgfa-cdn' } });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
    child.on('close', status => done({ status, output }));
  });
  const run = async (...args) => {
    const { status, output } = await node('scripts/games.mjs', ...args);
    assert.equal(status, 0, output);
    return output;
  };
  // Someone else publishes files: the CDN and the manifest have them, this folder does not.
  const publish = files => {
    const entries = manifest();
    for (const [name, body] of Object.entries(files)) {
      entries[name] = [Buffer.byteLength(body), sha(body)];
      objects.set(`assets/${sha(body)}/${name.split('/').at(-1)}`, Buffer.from(body));
    }
    writeFileSync(manifestFile, JSON.stringify(entries));
  };
  const drop = name => {
    const entries = manifest();
    delete entries[name];
    writeFileSync(manifestFile, JSON.stringify(entries));
  };
  const local = name => join(dir, 'static/games', name);
  const read = name => readFileSync(local(name), 'utf8');
  const write = (name, body) => { mkdirSync(dirname(local(name)), { recursive: true }); writeFileSync(local(name), body); };
  // Puts back an earlier game-assets.json, as a merge conflict or another branch can.
  const restore = entries => writeFileSync(manifestFile, JSON.stringify(entries));
  return { dir, hooks, manifest, node, run, publish, drop, restore, local, read, write };
}

test('a folder name with a trailing slash means the same files', async t => {
  const { run, publish, manifest, write } = await checkout(t);
  publish({ 'demo/index.html': 'old page', 'demo/game.js': 'game' });
  await run('pull', 'static/games/demo/');
  for (const name of ['demo', 'demo/', 'static/games/demo/', './static/games//demo//']) assert.equal(await run('status', name), 'No local changes.\n', name);
  write('demo/index.html', 'new page');
  assert.match(await run('status', 'demo/'), /^demo\/index\.html\n1 files differ/);
  await run('push', 'static/games/demo/');
  assert.deepEqual(Object.keys(manifest()).sort(), ['demo/game.js', 'demo/index.html']);
  assert.equal(manifest()['demo/index.html'][1], sha('new page'));
  assert.match(await run('rm', 'demo/'), /Removed 2 entries/);
});

test('pull keeps edited files and refreshes untouched old ones', async t => {
  const { run, publish, read, write } = await checkout(t);
  publish({ 'demo/index.html': 'page 1', 'demo/game.js': 'game 1', 'demo/older.js': 'older 1' });
  // A copy pulled before there was a record could hold edits.
  write('demo/older.js', 'older 0');
  await run('pull', 'demo');
  assert.equal(read('demo/older.js'), 'older 0');
  write('demo/index.html', 'page 1 with my edit');
  publish({ 'demo/index.html': 'page 2', 'demo/game.js': 'game 2' });
  const output = await run('pull', 'demo');
  assert.match(output, /Pulled 1 of 3 files/);
  assert.match(output, /Kept 2 local files.*--force.*\ndemo\/index\.html\ndemo\/older\.js\n/);
  assert.equal(read('demo/index.html'), 'page 1 with my edit');
  assert.equal(read('demo/game.js'), 'game 2');
  await run('pull', '--force', 'demo');
  assert.deepEqual(['index.html', 'game.js', 'older.js'].map(name => read('demo/' + name)), ['page 2', 'game 2', 'older 1']);
});

test('push leaves out untouched copies that the manifest has moved past', async t => {
  const { run, publish, drop, manifest, read, write } = await checkout(t);
  publish({ 'demo/index.html': 'page 1', 'demo/game.js': 'game 1' });
  await run('pull', 'demo');
  publish({ 'demo/game.js': 'game 2 (fixed)' });
  assert.match(await run('push', 'demo'), /demo\/game\.js \(out of date, run pull\)\n[^]*No edits to upload/);
  write('demo/index.html', 'page 1 with my edit');
  write('demo/new.js', 'new file');
  assert.match(await run('status', 'demo'), /demo\/game\.js \(out of date, run pull\)\ndemo\/index\.html\ndemo\/new\.js\n2 files differ/);
  assert.match(await run('push', 'demo'), /Updated 2 manifest entries/);
  assert.equal(manifest()['demo/game.js'][1], sha('game 2 (fixed)'));
  assert.equal(manifest()['demo/index.html'][1], sha('page 1 with my edit'));
  assert.equal(manifest()['demo/new.js'][1], sha('new file'));
  // What was pushed is no longer an edit, so the next published version replaces it.
  publish({ 'demo/index.html': 'page 2' });
  await run('pull', 'demo');
  assert.equal(read('demo/index.html'), 'page 2');
  assert.equal(await run('status'), 'No local changes.\n');
  // Going back to an older copy on purpose.
  publish({ 'demo/index.html': 'page 3' });
  await run('push', '--force', 'demo');
  assert.equal(manifest()['demo/index.html'][1], sha('page 2'));
  // A file someone else dropped stays dropped, but one dropped here can be added again.
  publish({ 'demo/extra.js': 'extra' });
  await run('pull', 'demo');
  drop('demo/extra.js');
  assert.match(await run('push', 'demo'), /demo\/extra\.js \(no longer in the manifest/);
  assert.equal(manifest()['demo/extra.js'], undefined);
  await run('rm', 'demo/game.js');
  await run('push', 'demo/game.js');
  assert.equal(manifest()['demo/game.js'][1], sha('game 2 (fixed)'));
});

test('pushed edits are edits again when the manifest goes back', async t => {
  const { run, publish, manifest, restore, read, write } = await checkout(t);
  publish({ 'demo/index.html': 'page 1', 'demo/game.js': 'game 1' });
  await run('pull', 'demo');
  const before = manifest();
  const check = async (page, files) => {
    restore(before);
    assert.match(await run('status', 'demo'), /^demo\/index\.html\ndemo\/new\.js\n2 files differ/);
    assert.match(await run('pull', 'demo'), /Kept 1 local files[^]*\ndemo\/index\.html\n/);
    assert.equal(read('demo/index.html'), page);
    assert.match(await run('push', 'demo'), /Updated 2 manifest entries/);
    assert.deepEqual(manifest(), files);
  };
  write('demo/index.html', 'my edit');
  write('demo/new.js', 'new file');
  await run('push', 'demo');
  await check('my edit', manifest());
  // A second push, and a pull or push with nothing to do, still know the first manifest is older.
  write('demo/index.html', 'my second edit');
  await run('push', 'demo');
  await run('pull', 'demo');
  await run('push', 'demo');
  await check('my second edit', manifest());
  // Someone else's version is not older, so the message names both ways out.
  publish({ 'demo/index.html': 'page 2' });
  assert.match(await run('push', 'demo'), /demo\/index\.html \(out of date, run pull, or push it with --force/);
  assert.equal(manifest()['demo/index.html'][1], sha('page 2'));
  await run('pull', 'demo');
  assert.equal(read('demo/index.html'), 'page 2');
});

test('the usage text is the whole header comment and nothing else', async t => {
  const { node } = await checkout(t);
  const { status, output } = await node('scripts/games.mjs');
  assert.equal(status, 1);
  assert.match(output, /^Game files live in/);
  assert.match(output, /\n--from <dir> [^\n]*\n$/);
});

test('push from another folder leaves no record in it', async t => {
  const { dir, run, manifest } = await checkout(t);
  mkdirSync(join(dir, 'elsewhere/demo'), { recursive: true });
  writeFileSync(join(dir, 'elsewhere/demo/game.js'), 'game');
  await run('push', '--from', join(dir, 'elsewhere'));
  assert.equal(manifest()['demo/game.js'][1], sha('game'));
  assert.deepEqual(readdirSync(join(dir, 'elsewhere')), ['demo']);
});

test('a failed push keeps the edits as edits', async t => {
  const { hooks, node, run, publish, manifest, local, write } = await checkout(t);
  publish({ 'demo/game.js': 'game 1' });
  await run('pull', 'demo');
  write('demo/game.js', 'game A');
  // The file changes to other bytes of the same size between the comparison and the upload.
  hooks.HEAD = () => writeFileSync(local('demo/game.js'), 'game B');
  const puts = [];
  hooks.PUT = key => { puts.push(key); };
  const failed = await node('scripts/games.mjs', 'push', 'demo');
  assert.equal(failed.status, 1);
  assert.match(failed.output, /File changed during upload/);
  assert.deepEqual(puts, []);
  assert.equal(manifest()['demo/game.js'][1], sha('game 1'));
  delete hooks.HEAD;
  await run('push', 'demo');
  assert.equal(manifest()['demo/game.js'][1], sha('game B'));
});

test('several processes can read the same uncached game file at once', async t => {
  const { dir, hooks, node, publish } = await checkout(t);
  const body = 'x'.repeat(4_000_000);
  publish({ 'demo/data.js': body });
  const readers = 4;
  let waiting = 0, release;
  const everyone = new Promise(done => { release = done; });
  hooks.GET = () => { if (++waiting === readers) release(); return everyone; };
  const code = `const { readGameFile } = await import(${JSON.stringify(pathToFileURL(join(dir, 'scripts/games.mjs')).href)});
    console.log((await readGameFile('demo/data.js')).length);`;
  const results = await Promise.all(Array.from({ length: readers }, () => node('--input-type=module', '-e', code)));
  assert.deepEqual(results, Array(readers).fill({ status: 0, output: body.length + '\n' }));
  assert.deepEqual(readdirSync(join(dir, 'cache', sha(body))), ['data.js']);
});
