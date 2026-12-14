// Hash the actual inputs and compiled modules, so a copied or stale dist cannot start as this release.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('../', import.meta.url)));
const files = ['package.json', 'tsconfig.json', 'pnpm-lock.yaml', 'dist/revision',
  ...['src', 'dist'].flatMap(dir => readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && /\.(ts|js|json)$/.test(entry.name))
    .map(entry => join(entry.parentPath, entry.name)))].sort();
const hash = createHash('sha256');
for (const file of files) hash.update(file + '\0').update(createHash('sha256').update(readFileSync(file)).digest());
const digest = hash.digest('hex') + '\n';
if (process.argv[2] === '--stamp') writeFileSync('dist/build.sha256', digest);
else if (readFileSync('dist/build.sha256', 'utf8') !== digest) throw Error('Release files changed. Run pnpm run deploy again.');
