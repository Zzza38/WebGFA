import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The source revision and its dependency lock are advanced together.
const revision = 'a5696b2607bb5260d8daaf91b03aeb7ec8bedd35';
const root = fileURLToPath(new URL('../', import.meta.url));
const dir = join(root, '.webgfa-chat');
mkdirSync(dir, { recursive: true });
let source = join(root, 'packages/quasar-chat');
function containsRevision(repo) {
  try {
    execFileSync('git', ['-C', repo, 'cat-file', '-e', revision + '^{commit}'], { stdio: 'ignore' });
    return true;
  } catch { return false; }
}
if (!containsRevision(source)) {
  source = join(dir, 'upstream');
  if (!existsSync(source)) execFileSync('git', ['init', '--bare', source]);
  if (!containsRevision(source)) execFileSync('git', ['-C', source, 'fetch', '--depth=1', 'https://github.com/Zzza38/quasar.git', revision], { stdio: 'inherit' });
}
// Only these two generated directories are replaced when updating the overlay.
for (const folder of ['src', 'public']) rmSync(join(dir, folder), { recursive: true, force: true });
const archive = join(dir, 'sources.tar');
execFileSync('git', ['-C', source, 'archive', '-o', archive, revision, '--',
  'package.json', 'package-lock.json', 'postcss.config.mjs', 'tsconfig.json', 'next-env.d.ts',
  'src/client', 'src/components', 'src/domain', 'src/hooks', 'src/lib', 'src/server', 'src/types',
  'src/app/globals.css', 'src/app/api/chat', 'src/app/api/trpc', 'src/app/api/avatars']);
execFileSync('tar', ['-xf', archive, '-C', dir]);
rmSync(archive);
cpSync(join(root, 'chat/overlay'), dir, { recursive: true });
const tsconfig = JSON.parse(readFileSync(join(dir, 'tsconfig.json'), 'utf8'));
tsconfig.include = ['next-env.d.ts', '.next/types/**/*.ts', 'src/app/**/*.tsx', 'src/app/**/route.ts', 'src/instrumentation.ts', 'src/types/**/*.d.ts'];
writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify(tsconfig, null, 2));
const { adaptClient } = await import('./adapt-client.mjs');
await adaptClient(dir);

const lock = createHash('sha256').update(readFileSync(join(dir, 'package-lock.json'))).digest('hex');
const stamp = join(dir, 'installed-lock');
if (!existsSync(join(dir, 'node_modules/next')) || !existsSync(stamp) || readFileSync(stamp, 'utf8') !== lock) {
  // Upstream pins native dependencies with npm's platform-aware package-lock.
  execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['ci', '--no-fund', '--no-audit'], { cwd: dir, stdio: 'inherit', shell: process.platform === 'win32' });
  writeFileSync(stamp, lock);
}
execFileSync(process.execPath, [resolve(dir, 'node_modules/next/dist/bin/next'), 'build', '--webpack'], {
  cwd: dir, stdio: 'inherit', env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1' },
});
