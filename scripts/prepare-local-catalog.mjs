import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const staticDir = fileURLToPath(new URL('../static/', import.meta.url));
const metadata = path.join(staticDir, 'assets/json');
const bundles = JSON.parse(await fs.readFile(path.join(metadata, 'local-bundles.json'), 'utf8'));
const ready = {};
const unresolved = {};
const libraries = new Set(['cdnjs.cloudflare.com', 'cdn.jsdelivr.net', 'code.jquery.com', 'www.gstatic.com']);
const attributes = /<(?:base|script|link|source|audio|video|img|iframe)\b[^>]*?\s(?:src|href)\s*=\s*["'](https?:\/\/[^"'<>\s]+)["']/gi;
const cache = new Map();

async function localLibrary(url) {
  const source = new URL(url);
  if (!libraries.has(source.hostname) || (!source.pathname.startsWith('/npm/') && !/\.(?:js|css|wasm)$/i.test(source.pathname))) return;
  const id = createHash('sha256').update(url).digest('hex').slice(0, 20);
  const filename = path.posix.basename(source.pathname);
  if (!/^[\w.@-]+$/.test(filename)) return;
  const route = '/games/bundle-files/libraries/' + id + '/' + (path.extname(filename) ? filename : filename + '.js');
  const file = path.join(staticDir, route);
  try { await fs.access(file); return route; } catch {}
  const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw Error(String(response.status));
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length || /^\s*<(?:html|!doctype)/i.test(bytes.subarray(0, 256).toString())) throw Error('Expected a library file');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file + '.part', bytes);
  await fs.rename(file + '.part', file);
  return route;
}

for (const [name, route] of Object.entries(bundles)) {
  const file = path.join(staticDir, route, 'index.html');
  const original = await fs.readFile(file, 'utf8');
  // Reapply the fixed loader when rebuilding the imported PolyTrack 0.5.2 page.
  // A different bundle needs its own compatibility check before replacing its loader.
  let html = name === 'Poly Track' && original.includes('<base href="/games/bundle-files/add7309ae0589e225e19/">')
    ? await fs.readFile(new URL('./game-loaders/poly-track.html', import.meta.url), 'utf8')
    : original;
  const remaining = [];
  for (const [, url] of html.matchAll(attributes)) {
    if (!cache.has(url)) cache.set(url, localLibrary(url).catch(() => undefined));
    const local = await cache.get(url);
    if (local) html = html.replaceAll(url, local);
    else remaining.push(url);
  }
  if (html !== original) {
    await fs.writeFile(file + '.localizing', html);
    await fs.rename(file + '.localizing', file);
  }
  if (remaining.length) unresolved[name] = remaining;
  else ready[name] = route;
}

async function save(file, data) {
  await fs.writeFile(file + '.tmp', JSON.stringify(data, null, 2) + '\n');
  await fs.rename(file + '.tmp', file);
}
await save(path.join(metadata, 'local-ready.json'), ready);
await save(path.join(staticDir, '../.game-downloads/remote-references.json'), unresolved);
console.log(Object.keys(ready).length + ' entries with local resource attributes, ' + Object.keys(unresolved).length + ' still need assets.');
