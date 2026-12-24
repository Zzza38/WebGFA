// node --import tsx --test scripts/save-owners.test.mjs (set CHROME to use an existing Chromium install)
// Which game a save piece belongs to, across devices whose clocks disagree. Real browser, real routes.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { chromium } from 'playwright';

test('a correction beats a wrong choice from a device with a fast clock, and stays', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'webgfa-save-owners-'));
  process.env.WEBGFA_DB = join(dir, 'test.db');
  const { registerSaves } = await import('../src/saves.ts');
  const { db, users } = await import('../src/database.ts');
  users.create({ username: 'member', password: 'unused', session_id: 'sample' });
  const app = Fastify();
  await app.register(cookie);
  registerSaves(app);
  const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
  t.after(async () => { await browser.close(); await app.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });

  const day = 24 * 60 * 60 * 1000;
  async function device(ahead = 0) {
    const context = await browser.newContext();
    await context.addInitScript(ahead => { const now = Date.now; Date.now = () => now() + ahead; }, ahead);
    await context.route('**/*', async route => {
      const request = route.request();
      const { pathname } = new URL(request.url());
      if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
      if (pathname === '/api/get-user') return route.fulfill({ json: { user: 'member' } });
      if (pathname === '/api/getGames') return route.fulfill({ json: { base: {} } });
      if (pathname.startsWith('/api/')) {
        const reply = await app.inject({ method: request.method(), url: pathname, cookies: { uid: 'sample' },
          ...(request.postData() ? { payload: request.postDataJSON() } : {}) });
        return route.fulfill({ status: reply.statusCode, contentType: 'application/json', body: reply.body });
      }
      return route.fulfill({ contentType: 'text/javascript', body: await readFile(new URL('../static' + pathname, import.meta.url)) });
    });
    const page = await context.newPage();
    await page.goto('https://saves.test/');
    // Runs one engine call and returns this device's choice for the key.
    return (name, ...args) => page.evaluate(async ({ name, args }) => {
      const engine = await import('/assets/js/save-engine.js');
      if (name === 'set') await engine.updateState(state => { state.owners['ls:key'] = args[0]; });
      else if (name === 'pull') { const account = await engine.accountOverview(); await engine.pullOwners(account); }
      else if (name) await engine[name](...args);
      return engine.readState().owners['ls:key'];
    }, { name, args });
  }
  const account = () => db.prepare("SELECT game FROM save_owners WHERE unit_id = 'ls:key'").pluck().get();
  const sync = async on => { await on('pull'); return on('pushOwners', 'member'); };
  const inAccount = (game, at) => db.prepare("UPDATE save_owners SET game = ?, how = 'manual', updated_at = ? WHERE unit_id = 'ls:key'").run(game, at);

  const fast = await device(day);
  const right = await device();
  const chosen = await fast('assignUnits', ['ls:key'], 'Wrong');
  assert.equal(chosen.game, 'Wrong');
  assert.ok(chosen.at <= Date.now(), 'the device takes the time the account stored');
  assert.equal((await sync(right)).game, 'Wrong');
  await right('assignUnits', ['ls:key'], 'Right');
  assert.equal(account(), 'Right');
  assert.equal((await sync(fast)).game, 'Right');
  assert.equal(account(), 'Right');

  // A device that picked up a future time from the account before times were capped.
  const other = await device();
  await other('set', { game: 'Wrong', how: 'manual', at: Date.now() + day });
  assert.equal((await sync(other)).game, 'Right');
  assert.equal(account(), 'Right');

  // A newer choice on a device with a correct clock still replaces the account's.
  await other('set', { game: 'Newer', how: 'manual', at: Date.now() });
  await sync(other);
  assert.equal(account(), 'Newer');

  // The device with the fast clock still has the future time it stored before times were capped.
  await fast('set', { game: 'Wrong', how: 'manual', at: Date.now() + day });
  inAccount('Wrong', Date.now() + day);
  await right('set', { game: 'Wrong', how: 'manual', at: Date.now() + day });
  await right('assignUnits', ['ls:key'], 'Right');
  assert.equal(account(), 'Right');
  assert.equal((await sync(fast)).game, 'Right');
  assert.equal(account(), 'Right');
  assert.equal((await sync(right)).game, 'Right');

  // The same, but that time has passed by now. The choice was made 25 hours ago, before the correction.
  const hour = day / 24;
  inAccount('Right', Date.now() - 2 * hour);
  for (const first of ['pull', 'pushOwners']) {
    await fast('set', { game: 'Wrong', how: 'manual', at: Date.now() - hour });
    assert.equal((await fast(first, 'member')).game, 'Right', first);
    assert.equal(account(), 'Right');
  }

  // A choice it made an hour ago and couldn't send yet is newer than the account's, so it stays.
  await fast('set', { game: 'Unsent', how: 'manual', at: Date.now() + day - hour });
  assert.equal((await fast('pull')).game, 'Unsent');
  assert.equal((await sync(fast)).game, 'Unsent');
  assert.equal(account(), 'Unsent');
});
