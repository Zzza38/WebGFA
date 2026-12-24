// Run with node --test scripts/packages-build.test.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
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

test('the PM2 setup runs one worker and does not restart when the site writes its own files', t => {
  const dir = mkdtempSync(join(tmpdir(), 'webgfa-pm2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  copyFileSync(resolve(import.meta.dirname, '../ecosystem.config.cjs'), join(dir, 'ecosystem.config.cjs'));
  copyFileSync(resolve(import.meta.dirname, '../default-config.json'), join(dir, 'config.json'));
  const [site] = createRequire(import.meta.url)(join(dir, 'ecosystem.config.cjs')).apps;
  // YouTube downloads are only known to the worker that started them. Cluster mode is what lets pm2 reload swap it.
  assert.deepEqual([site.name, site.watch, site.instances, site.exec_mode], ['webgfa', false, 1, 'cluster']);
});
