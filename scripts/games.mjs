#!/usr/bin/env node
// Game files live in the webgfa-cdn R2 bucket behind cdn.ziona.dev, not in Git.
// game-assets.json pins every file: path under static/games -> [size, sha256, originalPath?].
// New uploads use content-addressed keys (games/assets/<sha256>/<name>), so a commit's
// manifest always points at the exact bytes it was tested with.
//
//   node scripts/games.mjs pull <dir|file>...      copy game files into static/games to edit them
//   node scripts/games.mjs status [<dir|file>...]   list local files that differ from the manifest
//   node scripts/games.mjs push [<dir|file>...]     upload changed local files and update the manifest
//   node scripts/games.mjs rm <dir|file>...         drop files from the manifest
//
// push reads R2 credentials from the environment (R2_ENDPOINT, R2_ACCESS_KEY_ID,
// R2_SECRET_ACCESS_KEY, optional R2_BUCKET) or from ~/.config/webgfa/r2.env.
// --from <dir> reads files from another static/games tree, such as the server's checkout.
import { createHash, createHmac } from 'node:crypto';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifestFile = path.join(root, 'game-assets.json');
const CDN = (process.env.WEBGFA_GAME_CDN || 'https://cdn.ziona.dev').replace(/\/+$/, '');
const skipped = /(?:^|\/)\.|\.(?:part|localizing)$/i;

const requireFromStatic = createRequire(createRequire(import.meta.url).resolve('@fastify/static'));
const { mime } = requireFromStatic('@fastify/send');

export function readManifest() {
  return JSON.parse(readFileSync(manifestFile, 'utf8'));
}

export function objectKey(name, [, sha256, originalPath]) {
  return originalPath ? name : 'assets/' + sha256 + '/' + path.posix.basename(name);
}

export function objectUrl(name, entry) {
  return CDN + '/games/' + objectKey(name, entry).split('/').map(encodeURIComponent).join('/');
}

async function writeManifest(entries) {
  const names = Object.keys(entries).sort();
  const body = '{\n' + names.map(name => JSON.stringify(name) + ':' + JSON.stringify(entries[name])).join(',\n') + '\n}\n';
  await writeFile(manifestFile + '.tmp', body);
  await rename(manifestFile + '.tmp', manifestFile);
}

function normalize(arg) {
  const name = arg.replace(/\\/g, '/').replace(/^\.?\/?(?:static\/)?(?:games\/)?/, '').replace(/^\/+/, '');
  if (name.split('/').some(part => part === '..')) throw new Error('Paths must stay inside static/games: ' + arg);
  return name;
}

function matches(name, prefixes) {
  return !prefixes.length || prefixes.some(prefix => !prefix || name === prefix || name.startsWith(prefix.replace(/\/?$/, '/')));
}

async function hashFile(file) {
  const sha256 = createHash('sha256');
  const md5 = createHash('md5');
  let size = 0;
  for await (const chunk of createReadStream(file)) {
    sha256.update(chunk);
    md5.update(chunk);
    size += chunk.length;
  }
  return { size, sha256: sha256.digest('base64url'), md5: md5.digest('base64') };
}

// Walks a static/games tree. Top-level game libraries are often symlinks to a bigger disk.
async function* walk(base, dir = '', seen = new Set()) {
  const real = await realpath(path.join(base, dir));
  if (seen.has(real)) return;
  seen.add(real);
  for (const item of await readdir(path.join(base, dir), { withFileTypes: true })) {
    const name = dir ? dir + '/' + item.name : item.name;
    if (skipped.test(name)) continue;
    const info = await stat(path.join(base, name)).catch(() => null);
    if (info?.isDirectory()) yield* walk(base, name, seen);
    else if (info?.isFile()) yield { name, size: info.size };
  }
}

async function pool(items, limit, run) {
  let next = 0;
  let failed;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length && !failed) {
      const item = items[next++];
      try { await run(item); } catch (error) { failed ??= error; }
    }
  }));
  if (failed) throw failed;
}

function credentials() {
  const env = { ...process.env };
  const file = path.join(os.homedir(), '.config/webgfa/r2.env');
  if (!env.R2_ENDPOINT && existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const match = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (match) env[match[1]] ??= match[2].replace(/^(['"])(.*)\1$/, '$2');
    }
  }
  for (const name of ['R2_ENDPOINT', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY']) {
    if (!env[name]) throw new Error(`Set ${name} or add it to ${file} to upload game files.`);
  }
  return { endpoint: new URL(env.R2_ENDPOINT), id: env.R2_ACCESS_KEY_ID, secret: env.R2_SECRET_ACCESS_KEY, bucket: env.R2_BUCKET || 'webgfa-cdn' };
}

// Minimal AWS Signature V4 for R2's S3 API, so uploads need no SDK.
function signed(creds, method, key, headers = {}, payloadHash = 'UNSIGNED-PAYLOAD') {
  const encode = value => encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  const pathname = '/' + creds.bucket + '/' + key.split('/').map(encode).join('/');
  const amzDate = new Date().toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const all = { ...headers, host: creds.endpoint.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  const names = Object.keys(all).map(name => name.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(all).map(([name, value]) => [name.toLowerCase(), String(value).trim()]));
  const canonical = [method, pathname, '', ...names.map(name => name + ':' + lower[name]), '', names.join(';'), payloadHash].join('\n');
  const scope = `${day}/auto/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, createHash('sha256').update(canonical).digest('hex')].join('\n');
  const hmac = (key, value) => createHmac('sha256', key).update(value).digest();
  const signingKey = ['auto', 's3', 'aws4_request'].reduce(hmac, hmac('AWS4' + creds.secret, day));
  const signature = createHmac('sha256', signingKey).update(toSign).digest('hex');
  delete lower.host;
  return {
    url: new URL(pathname, creds.endpoint),
    headers: { ...lower, authorization: `AWS4-HMAC-SHA256 Credential=${creds.id}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` },
  };
}

async function exists(creds, key, size) {
  const request = signed(creds, 'HEAD', key);
  const response = await fetch(request.url, { method: 'HEAD', headers: request.headers });
  if (response.status === 404) return false;
  if (!response.ok) throw new Error(`R2 HEAD ${key}: ${response.status}`);
  return Number(response.headers.get('content-length')) === size;
}

async function upload(creds, file, key, { size, md5 }) {
  const body = await readFile(file);
  if (body.length !== size) throw new Error('File changed during upload: ' + file);
  const payloadHash = createHash('sha256').update(body).digest('hex');
  // Cloudflare rewrites HTML in transit: it swaps http links for https, hides email
  // addresses and replaces polyfill.io. The bytes then no longer match the manifest
  // and the server refuses the page. no-transform makes it pass pages through as stored.
  const request = signed(creds, 'PUT', key, {
    'cache-control': 'public, max-age=31536000, immutable' + (/\.html?$/i.test(key) ? ', no-transform' : ''),
    'content-md5': md5,
    'content-type': mime.getType(key) || 'application/octet-stream',
  }, payloadHash);
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(request.url, { method: 'PUT', headers: request.headers, body }).catch(error => ({ ok: false, status: error.message }));
    if (response.ok) return;
    if (attempt >= 4) throw new Error(`R2 PUT ${key}: ${response.status} ${await response.text?.().catch(() => '')}`);
    await new Promise(resolve => setTimeout(resolve, attempt * 2000));
  }
}

async function localChanges(base, prefixes, entries) {
  const changed = [];
  const files = [];
  for (const prefix of prefixes.length ? prefixes : ['']) {
    const start = path.join(base, prefix);
    const info = await stat(start).catch(() => null);
    if (info?.isFile()) files.push({ name: prefix, size: info.size });
    else if (info?.isDirectory()) for await (const file of walk(base, prefix)) files.push(file);
    else if (prefix) throw new Error('Not found: ' + start);
  }
  await pool(files, 16, async file => {
    const entry = entries[file.name];
    if (entry && entry[0] !== file.size) return void changed.push({ ...file, hash: await hashFile(path.join(base, file.name)) });
    const hash = await hashFile(path.join(base, file.name));
    if (!entry || entry[1] !== hash.sha256) changed.push({ ...file, hash });
  });
  return changed.sort((a, b) => a.name.localeCompare(b.name));
}

async function push(base, prefixes) {
  const entries = readManifest();
  const changed = await localChanges(base, prefixes, entries);
  if (!changed.length) return console.log('Every local game file already matches the CDN.');
  const creds = credentials();
  const total = changed.reduce((sum, file) => sum + file.size, 0);
  console.log(`Uploading up to ${changed.length} files (${(total / 2 ** 20).toFixed(1)} MiB)`);
  let done = 0;
  let sent = 0;
  await pool(changed, 12, async file => {
    const entry = [file.hash.size, file.hash.sha256];
    const key = 'games/' + objectKey(file.name, entry);
    if (!await exists(creds, key, file.hash.size)) {
      await upload(creds, path.join(base, file.name), key, file.hash);
      sent += file.hash.size;
    }
    entries[file.name] = entry;
    if (++done % 500 === 0) {
      await writeManifest(entries);
      console.log(`${done}/${changed.length} (${(sent / 2 ** 20).toFixed(0)} MiB sent)`);
    }
  });
  await writeManifest(entries);
  console.log(`Updated ${changed.length} manifest entries, sent ${(sent / 2 ** 20).toFixed(1)} MiB. Commit game-assets.json.`);
}

export async function download(name, entry, target) {
  // An edge that cached a page before it had no-transform keeps rewriting it, so a
  // copy that doesn't match is fetched again under a URL no edge has cached.
  let body;
  for (const query of ['', '?fresh=' + entry[1]]) {
    const response = await fetch(objectUrl(name, entry) + query, { redirect: 'error', signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(`CDN ${response.status} for ${name}`);
    body = Buffer.from(await response.arrayBuffer());
    if (body.length === entry[0] && createHash('sha256').update(body).digest('base64url') === entry[1]) break;
    body = undefined;
  }
  if (!body) throw new Error('CDN copy does not match the manifest: ' + name);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target + '.part', body);
  await rename(target + '.part', target);
}

// For tests: a local edit in static/games wins, otherwise the pinned CDN copy (cached like the server's).
export async function readGameFile(name, encoding = 'utf8') {
  const key = normalize(name);
  const local = path.join(root, 'static/games', key);
  if (existsSync(local)) return readFile(local, encoding);
  const entry = readManifest()[key];
  if (!entry) throw new Error('Not in game-assets.json: ' + key);
  const cached = path.join(process.env.WEBGFA_GAME_CACHE || path.join(root, '.game-cache'), entry[1], path.posix.basename(key));
  if ((await stat(cached).catch(() => null))?.size !== entry[0]) await download(key, entry, cached);
  return readFile(cached, encoding);
}

async function pull(base, prefixes) {
  if (!prefixes.length) throw new Error('Name the games to pull, for example: pnpm games pull drift-boss');
  const entries = readManifest();
  const names = Object.keys(entries).filter(name => matches(name, prefixes));
  if (!names.length) throw new Error('No game files match ' + prefixes.join(', '));
  let fetched = 0;
  await pool(names, 12, async name => {
    const target = path.join(base, name);
    const info = await stat(target).catch(() => null);
    if (info?.size === entries[name][0] && (await hashFile(target)).sha256 === entries[name][1]) return;
    await download(name, entries[name], target);
    fetched++;
  });
  console.log(`Pulled ${fetched} of ${names.length} files into ${path.relative(process.cwd(), base) || '.'}`);
}

async function main() {
  const args = process.argv.slice(2);
  const command = args.shift();
  let base = path.join(root, 'static/games');
  const from = args.indexOf('--from');
  if (from >= 0) base = path.resolve(args.splice(from, 2)[1]);
  const prefixes = args.map(normalize);
  if (command === 'push') return push(base, prefixes);
  if (command === 'pull') return pull(base, prefixes);
  if (command === 'status') {
    const changed = await localChanges(base, prefixes, readManifest());
    for (const file of changed) console.log(file.name);
    return console.log(changed.length ? `${changed.length} files differ. Run push to upload them.` : 'No local changes.');
  }
  if (command === 'rm') {
    if (!prefixes.length) throw new Error('Name the files or folders to remove.');
    const entries = readManifest();
    const names = Object.keys(entries).filter(name => matches(name, prefixes));
    for (const name of names) delete entries[name];
    await writeManifest(entries);
    return console.log(`Removed ${names.length} entries. The CDN keeps the old objects for older releases.`);
  }
  console.error(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 15).map(line => line.replace(/^\/\/ ?/, '')).join('\n'));
  process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
