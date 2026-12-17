import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../static/games/bundle-files/', import.meta.url));
const folders = new Set(fs.readdirSync(root));
const source = /https?:\/\/(?:(?:cdn|fastly|gcore|testingcf)\.jsdelivr\.net\/gh\/([\w.-]+)\/([\w.-]+)(?:@([\w.-]+))?|(?:raw(?:cdn)?\.githack\.com|raw\.githubusercontent\.com)\/([\w.-]+)\/([\w.-]+)\/([\w.-]+))\//gi;
// Unpinned genizy repos are over jsDelivr's 50 MB repo limit, so jsDelivr
// answers 403. These loaders build URLs from them at runtime, so each one
// points at the pinned bundle that holds the same files instead. Ice Dodo runs
// scripts from one bundle but keeps its maps in the bundle its page uses as base.
const pinnedFork = {
  '02d7eec31c28d36ec1b0/monster-tracks/webapp/index.js': ['genizy/google-class@HEAD', '02d7eec31c28d36ec1b0'],
  '39b7ba38ce0d156069c0/bendy/Build/UnityLoader.js': ['genizy/web-port@main', '39b7ba38ce0d156069c0'],
  // Gobble also needs poki-sdk-core-v2.263.0.js copied into the bundle, because scripts are only served locally.
  'a326cfc7e14fc1ff9fe4/poki-sdk.js': ['genizy/fancade@main', 'a326cfc7e14fc1ff9fe4'],
  '5188992ca7e381783062/js/loader.js': ['genizy/ice-dodo@HEAD', 'cc9b333e82f1d047ce0c'],
  '5188992ca7e381783062/libs/babylon.js': ['genizy/ice-dodo@HEAD', 'cc9b333e82f1d047ce0c'],
  'cc9b333e82f1d047ce0c/js/loader.js': ['genizy/ice-dodo@HEAD', 'cc9b333e82f1d047ce0c'],
  'cc9b333e82f1d047ce0c/libs/babylon.js': ['genizy/ice-dodo@HEAD', 'cc9b333e82f1d047ce0c'],
};
// Loader fixes the bundle's own files need, applied once (the "to" text never contains "from" again).
const loaderPatches = {
  // State.io cycles through 13 continent maps, but bubbls/youtube-playables (and every mirror of it) only has
  // United-States.svg, so map 2 failed to load and play stopped. A missing map now loads that one instead.
  '05cfa1a7c25bbe3a2f44/state io/main.js': [[
    'fetch("".concat(o,"assets/maps/").concat(t))',
    'fetch("".concat(o,"assets/maps/").concat(t)).then(function(r){return r.ok?r:fetch("".concat(o,"assets/maps/United-States.svg"))})',
  ]],
};
let changed = 0;

function scan(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      scan(file);
      continue;
    }
    if (!/\.(?:js|mjs|html|css|json|xml)$/i.test(entry.name) || fs.statSync(file).size > 32 * 1024 * 1024) continue;
    const text = fs.readFileSync(file, 'utf8');
    const relative = path.relative(root, file).split(path.sep).join('/');
    const [upstream, fork] = pinnedFork[relative] ?? [];
    let patched = text;
    for (const [from, to] of loaderPatches[relative] ?? []) {
      if (!patched.includes(to)) patched = patched.replace(from, to);
    }
    const local = patched.replace(source, (url, a, b, c, d, e, f) => {
      const key = (a ?? d) + '/' + (b ?? e) + '@' + (c ?? f ?? 'HEAD');
      if (key === upstream) return '/games/bundle-files/' + fork + '/';
      const id = createHash('sha256').update(key).digest('hex').slice(0, 20);
      return folders.has(id) ? '/games/bundle-files/' + id + '/' : url;
    });
    if (text !== local) {
      fs.writeFileSync(file + '.localizing', local);
      fs.renameSync(file + '.localizing', file);
      changed++;
    }
  }
}

scan(root);
console.log('Localized asset references in ' + changed + ' files.');
