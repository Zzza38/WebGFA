import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../static/games/bundle-files/', import.meta.url));
const folders = new Set(fs.readdirSync(root));
const source = /https?:\/\/(?:(?:cdn|fastly|gcore|testingcf)\.jsdelivr\.net\/gh\/([\w.-]+)\/([\w.-]+)(?:@([\w.-]+))?|(?:raw(?:cdn)?\.githack\.com|raw\.githubusercontent\.com)\/([\w.-]+)\/([\w.-]+)\/([\w.-]+))\//gi;
// A pinned fork stands in for its upstream repo inside the fork's own files.
// Monster Tracks loads index.data from unpinned genizy/google-class, which is
// over jsDelivr's 50 MB repo limit, so jsDelivr answers 403.
const forkOf = new Map([['02d7eec31c28d36ec1b0', 'genizy/google-class@HEAD']]);
let changed = 0;

function scan(directory, bundle) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      scan(file, bundle ?? entry.name);
      continue;
    }
    if (!/\.(?:js|mjs|html|css|json|xml)$/i.test(entry.name) || fs.statSync(file).size > 32 * 1024 * 1024) continue;
    const text = fs.readFileSync(file, 'utf8');
    const local = text.replace(source, (url, a, b, c, d, e, f) => {
      const key = (a ?? d) + '/' + (b ?? e) + '@' + (c ?? f ?? 'HEAD');
      if (forkOf.get(bundle) === key) return '/games/bundle-files/' + bundle + '/';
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
