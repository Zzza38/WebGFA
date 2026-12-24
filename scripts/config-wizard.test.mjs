// Run with node --import tsx --test scripts/config-wizard.test.mjs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '..');
const defaults = () => JSON.parse(readFileSync(join(root, 'default-config.json'), 'utf8'));

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'webgfa-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'src'));
  copyFileSync(join(root, 'src/config.ts'), join(dir, 'src/config.ts'));
  copyFileSync(join(root, 'default-config.json'), join(dir, 'default-config.json'));
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  const file = join(dir, 'config.json');
  // Answers each question as it is asked: the matching answer, or just Enter.
  const run = (answers = []) => new Promise(done => {
    const child = spawn(process.execPath, ['--import', 'tsx', join(dir, 'src/config.ts')], { cwd: root });
    let asked = '';
    child.stdout.on('data', chunk => {
      asked += chunk;
      if (!asked.endsWith(': ')) return;
      const question = asked.split('\n').at(-1);
      asked = '';
      child.stdin.write((answers.find(([match]) => match.test(question))?.[1] ?? '') + '\n');
    });
    child.on('close', status => done(status));
  });
  return { file, run };
}

test('running the wizard again keeps every setting that was not answered', { timeout: 60_000 }, async t => {
  const { file, run } = scratch(t);
  const saved = defaults();
  saved.ports.main = 9001;
  Object.assign(saved.features.login, { emailEnabled: true, email: 'sender@games.test', url: 'https://games.test' });
  Object.assign(saved.features.openai, { enabled: true, model: 'custom' });
  saved.features.openai.coinAllocation.initial = 500;
  saved.features.openai.fileUpload.allowedMimeTypes = ['image/png'];
  saved.features.websshURL = 'https://ssh.games.test';
  saved.installed.interstellar = true;
  saved['client-config'].email.email = 'sender@games.test';
  saved.addedByHand = { kept: [1, 2] };
  writeFileSync(file, JSON.stringify(saved));
  assert.equal(await run([[/^Name of site/, 'Renamed']]), 0);
  saved['client-config'].name = 'Renamed';
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), saved);

  // A file from before a setting existed gets that setting's default.
  delete saved.features.openai;
  writeFileSync(file, JSON.stringify(saved));
  await run();
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ...saved, features: { ...saved.features, openai: defaults().features.openai } });
});

test('the wizard works without a config file and never replaces one it cannot read', { timeout: 60_000 }, async t => {
  const { file, run } = scratch(t);
  assert.equal(await run([[/^Port for general use/, '8123']]), 0);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).ports.main, 8123);
  writeFileSync(file, '{ "ports": { "main": 9001, } }');
  assert.equal(await run(), 1);
  assert.equal(readFileSync(file, 'utf8'), '{ "ports": { "main": 9001, } }');
});
