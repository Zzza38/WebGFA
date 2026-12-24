// Run with node --test scripts/packages-build.test.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

test('installing again clears old optional services without crashing', t => {
  const dir = mkdtempSync(join(tmpdir(), 'webgfa-packages-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'packages/Interstellar/src'), { recursive: true });
  writeFileSync(join(dir, 'packages/Interstellar/src/index.js'), '');
  copyFileSync(resolve(import.meta.dirname, '../packages/build.js'), join(dir, 'packages/build.js'));
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  writeFileSync(join(dir, 'config.json'), '{"features":{"interstellar":false,"webssh":false},"installed":{}}');
  const result = spawnSync(process.execPath, [join(dir, 'packages/build.js')], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(join(dir, 'packages')), ['build.js']);
});
