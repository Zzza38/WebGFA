// Run with node --import tsx --test scripts/selfplay-default.test.mjs.
import assert from 'node:assert/strict';
import { copyFileSync, cpSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

test('self-play can be opt-in, and an admin choice holds under either default', async t => {
  const root = resolve(import.meta.dirname, '..');
  const dir = mkdtempSync(join(tmpdir(), 'webgfa-selfplay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(join(root, 'src'), join(dir, 'src'), { recursive: true });
  for (const name of ['package.json', 'games.json']) copyFileSync(join(root, name), join(dir, name));
  copyFileSync(join(root, 'default-config.json'), join(dir, 'config.json'));
  for (const name of ['node_modules', 'static']) symlinkSync(join(root, name), join(dir, name), 'dir');
  process.env.WEBGFA_DB = join(dir, 'synthetic.db');
  const { db, metadata, users } = await import(pathToFileURL(join(dir, 'src/database.ts')));
  const selfplay = await import(pathToFileURL(join(dir, 'src/selfplay-optout.ts')));
  t.after(() => db.close());
  for (const username of ['Chosen', 'Plain', 'Refused']) users.create({ username, password: 'synthetic' });
  users.setSessionId('Chosen', 'session-chosen');
  users.setSessionId('Plain', 'session-plain');
  const out = name => selfplay.selfplayOptedOut(name);
  const outSession = session => selfplay.selfplayOptedOutSession(session);

  // Default on: everyone runs it except accounts an admin turned off.
  assert.equal(selfplay.selfplayDefaultOn(), true);
  assert.equal(selfplay.setSelfplayOptOut('Refused', true, 'admin'), true);
  assert.deepEqual([out('Plain'), out('Refused'), out(undefined), outSession('GUEST-ACCOUNT-1')], [false, true, false, false]);

  // Default off: nobody runs it, guests included, until an admin turns an account on.
  metadata.set('selfplay_default', 'off');
  assert.equal(selfplay.selfplayDefaultOn(), false);
  assert.deepEqual([out('Plain'), out('Chosen'), out('Refused'), out(undefined), out('guest')], [true, true, true, true, true]);
  assert.deepEqual([outSession('GUEST-ACCOUNT-1'), outSession(undefined), outSession('session-plain')], [true, true, true]);
  assert.equal(selfplay.setSelfplayOptOut('chosen', false, 'admin'), true);
  assert.deepEqual([out('Chosen'), outSession('session-chosen'), out('Plain')], [false, false, true]);
  assert.deepEqual(selfplay.selfplayAccounts().optIns.map(entry => entry.username), ['Chosen']);
  assert.equal(selfplay.selfplayAccounts().defaultOn, false);

  // Turning an account back off removes it again, and the site-wide switch still beats everything.
  selfplay.setSelfplayOptOut('Chosen', true, 'admin');
  assert.equal(out('Chosen'), true);
  selfplay.setSelfplayOptOut('Chosen', false, 'admin');
  metadata.set('selfplay_disabled', '1');
  assert.equal(out('Chosen'), true);
  metadata.set('selfplay_disabled', '0');

  // Back to default on: the account turned on stays on, the one turned off stays off.
  metadata.set('selfplay_default', 'on');
  assert.deepEqual([out('Chosen'), out('Plain'), out('Refused')], [false, false, true]);
  assert.equal(selfplay.setSelfplayOptOut('Nobody', false, 'admin'), false);
});
