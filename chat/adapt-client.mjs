import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Apply WebGFA's UI and messaging changes to the pinned Quasar source before Next compiles it. */
export function adaptClient(checkoutDir) {
  const cwd = resolve(checkoutDir);
  const patches = ['client', 'server'].map(name => fileURLToPath(new URL(`./${name}.patch`, import.meta.url)));
  execFileSync('git', ['apply', '--no-index', '--ignore-space-change', '--whitespace=nowarn', ...patches], {
    cwd,
    env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(cwd) },
    stdio: 'inherit',
  });
}
