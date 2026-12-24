// node --import tsx --test scripts/save-sync.test.mjs (set CHROME to use an existing Chromium install)
// Save sync in a real browser against a small stand-in for the account API (src/saves.ts).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { after, before } from 'node:test';
import { chromium } from 'playwright';
import { canonicalData, hashData, hashString, isGameDatabase } from '../static/assets/js/save-units.js';

const base = 'https://saves.test';
const user = 'member';
const MiB = 1024 * 1024;
const scripts = new Map();
const script = async path => scripts.get(path) ?? scripts.set(path, await readFile(new URL('../static' + path, import.meta.url), 'utf8')).get(path);
let browser;
before(async () => { browser = await chromium.launch({ executablePath: process.env.CHROME || undefined }); });
after(() => browser?.close());

// One browser profile with its own account. `account.uploads` lists the games in each upload request.
async function profile(t) {
  const context = await browser.newContext();
  t.after(() => context.close());
  const account = { games: new Map(), owners: {}, uploads: [], overviews: 0, limit: 12 * MiB, fail: null, gate: null };
  const summary = ([game, { hash, updatedAt }]) => ({ game, hash, updatedAt, size: 1, source: { site: 'other', device: '' } });
  await context.route('**/*', async route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const json = (body, status = 200) => route.fulfill({ status, json: body });
    if (pathname === '/blank') return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
    if (pathname === '/page') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><body><script type="module" src="/assets/js/save-sync.js"></script>' });
    if (pathname === '/frame') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><iframe src="/games/plain/"></iframe><script type="module" src="/assets/js/save-sync.js"></script>' });
    if (pathname === '/games/plain/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
    const game = /^\/games\/(alpha|beta)\/$/.exec(pathname)?.[1];
    if (game) return route.fulfill({ contentType: 'text/html', body: `<!doctype html><script type="module" src="/assets/js/save-sync.js" data-save-game="${game === 'alpha' ? 'Alpha' : 'Beta'}"></script>` });
    if (pathname.startsWith('/assets/js/')) return route.fulfill({ contentType: 'text/javascript', body: await script(pathname) });
    if (pathname === '/api/getGames') return json({ base: { Alpha: '/games/alpha/', Beta: '/games/beta/', Plain: '/games/plain/' } });
    if (pathname === '/api/get-user') return json({ user });
    if (pathname === '/api/saves') {
      account.overviews++;
      const reply = { games: [...account.games].map(summary), states: [], owners: account.owners, usage: { used: 0, limit: 40 * MiB } };
      const gate = account.gate;
      account.gate = null;
      await gate?.();
      return json({ ...reply, games: [...account.games].map(summary), owners: account.owners });
    }
    if (pathname === '/api/saves/owners') return json({ owners: account.owners });
    if (pathname === '/api/saves/states') return json({ id: 1 });
    if (pathname === '/api/saves/upload') {
      const body = request.postData();
      const { games } = JSON.parse(body);
      account.uploads.push(games.map(entry => entry.game));
      if (Buffer.byteLength(body) > account.limit) return json({ error: 'too big' }, 413);
      if (account.fail?.(games)) return json({ error: 'down' }, 500);
      const results = {};
      for (const { game, data, baseHash, updatedAt } of games) {
        if (Buffer.byteLength(JSON.stringify(data)) > 10 * MiB) { results[game] = { status: 'too-large' }; continue; }
        const old = account.games.get(game);
        if (old && old.hash !== baseHash && updatedAt <= old.updatedAt) { results[game] = { status: 'stale', account: summary([game, old]) }; continue; }
        account.games.set(game, { data, hash: hashData(data), updatedAt });
        results[game] = { status: 'saved', hash: hashData(data) };
      }
      return json({ results });
    }
    return json({}, 404);
  });
  const open = async path => {
    const page = await context.newPage();
    await page.goto(base + path);
    return page;
  };
  return { context, account, open };
}

// Fills localStorage and IndexedDB, and leaves the tracking state as a device that has been used before, with an upload due.
async function seed(page, { local = {}, databases = {}, owners = {}, synced = {}, how = 'manual' }) {
  await page.evaluate(async ({ local, databases, owners, synced, how, user }) => {
    for (const [key, value] of Object.entries(local)) localStorage.setItem(key, value);
    for (const [name, value] of Object.entries(databases)) {
      await new Promise((resolve, reject) => {
        const request = indexedDB.open(name, 1);
        request.onupgradeneeded = () => request.result.createObjectStore('files');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const tx = request.result.transaction('files', 'readwrite');
          tx.objectStore('files').put(typeof value === 'number' ? 'x'.repeat(value) : value, 'save');
          tx.oncomplete = () => { request.result.close(); resolve(); };
        };
      });
    }
    localStorage.setItem('webgfa.saves', JSON.stringify({
      v: 1, baselineAt: 1, linked: { [user]: 1 }, synced: { [user]: synced },
      owners: Object.fromEntries(Object.entries(owners).map(([id, game]) => [id, { game, how, at: 1 }])),
    }));
    const engine = await import('/assets/js/save-engine.js');
    await engine.recordChanges(await engine.captureData(), () => null);
    await engine.updateState(state => { Object.assign(state, { uploadDueAt: 1, lastUploadAt: 0 }); });
  }, { local, databases, owners, synced, how, user });
}
const dbUnit = name => 'db:' + JSON.stringify([name, 'files', '*']);
const readState = page => page.evaluate(() => JSON.parse(localStorage.getItem('webgfa.saves')));
async function until(check, what) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail('timed out waiting for ' + what);
}

test('emulator downloads are not saves, emulator save states are', () => {
  for (const name of ['ejs-roms', 'ejs-system', 'ejs-bios', 'EmulatorJS-roms', 'EmulatorJS-core', 'EmulatorJS-bios', 'UnityCache']) {
    assert.equal(isGameDatabase(name), false, name);
  }
  for (const name of ['ejs-states', 'EmulatorJS-states', '/data/saves', '/idbfs']) assert.equal(isGameDatabase(name), true, name);
});

test('a capture leaves emulator downloads out', async t => {
  const { open } = await profile(t);
  const page = await open('/blank');
  await seed(page, { databases: { 'ejs-roms': 'cartridge', 'EmulatorJS-core': 'core', 'ejs-states': 'state', '/data/saves': 'battery' } });
  const names = await page.evaluate(async () => {
    const { captureGameDatabases } = await import('/assets/js/game-idb.js');
    return (await captureGameDatabases()).map(database => database.name).sort();
  });
  assert.deepEqual(names, ['/data/saves', 'ejs-states']);
});

test('an emulator download tracked by an older version does not make an old save look new', async t => {
  const { account, open } = await profile(t);
  const page = await open('/blank');
  const hour = 3600_000;
  const save = level => ({ localStorage: { 'alpha-key': level }, cookies: {}, databases: [] });
  await seed(page, { local: { 'alpha-key': 'LEVEL 1' }, databases: { 'ejs-roms': 'ROM' }, owners: { 'ls:alpha-key': 'Alpha', [dbUnit('ejs-roms')]: 'Alpha' } });
  // The older version synced a day ago, with the cartridge counted in the hash.
  const rom = { name: 'ejs-roms', stores: [{ name: 'files', records: [{ key: 'save', value: 'ROM' }] }] };
  await page.evaluate(({ unit, synced, user, at }) => {
    const state = JSON.parse(localStorage.getItem('webgfa.saves'));
    state.units[unit] = { hash: 'rom', at, src: 'saves.test', from: 'here' };
    state.units['ls:alpha-key'].at = at;
    Object.assign(state, { synced: { [user]: { Alpha: synced } }, gameEvents: {}, uploadDueAt: 1, lastUploadAt: 0 });
    localStorage.setItem('webgfa.saves', JSON.stringify(state));
    localStorage.removeItem('webgfa.saves.writes');
  }, { unit: dbUnit('ejs-roms'), synced: hashString(canonicalData({ ...save('LEVEL 1'), databases: [rom] })), user, at: Date.now() - 24 * hour });
  // Another device played on an hour ago.
  account.games.set('Alpha', { data: save('LEVEL 50'), hash: hashData(save('LEVEL 50')), updatedAt: Date.now() - hour });
  await page.goto(base + '/games/beta/');
  await until(() => account.overviews > 0, 'the sync');
  await page.waitForTimeout(2500);
  assert.deepEqual(account.uploads, []);
  assert.equal(account.games.get('Alpha').data.localStorage['alpha-key'], 'LEVEL 50');
  const after = await readState(page);
  assert.equal(after.gameEvents.Alpha, undefined);
  assert.equal(after.units[dbUnit('ejs-roms')].hash, 'rom', 'an old page still finds what it tracked');
  const verdict = () => page.evaluate(async user => {
    const engine = await import('/assets/js/save-engine.js');
    const { state, groups, account } = await engine.snapshotOverview(user);
    return engine.compareGame({ local: engine.localInfo(state, groups.get('Alpha'), 'Alpha'), account: account.games[0], base: state.synced[user].Alpha });
  }, user);
  assert.equal(await verdict(), 'download');
  await page.evaluate(async ({ copy, user }) => {
    const engine = await import('/assets/js/save-engine.js');
    await engine.applyGame('Alpha', copy, { from: 'account', updatedAt: Date.now() }, user);
  }, { copy: save('LEVEL 50'), user });
  assert.equal(await verdict(), 'same');
});

test('a copy that holds only an emulator download never replaces progress', async t => {
  const { open } = await profile(t);
  const page = await open('/blank');
  await seed(page, { local: { 'alpha-key': 'LEVEL 9' }, owners: { 'ls:alpha-key': 'Alpha' } });
  const rom = { name: 'ejs-roms', version: 1, stores: [{ name: 'files', keyPath: null, autoIncrement: false, indexes: [],
    records: [{ key: { nodes: [], root: 'save' }, value: { nodes: [], root: 'ROM' } }] }] };
  const [error, level] = await page.evaluate(async ({ rom, user }) => {
    const engine = await import('/assets/js/save-engine.js');
    const error = await engine.applyGame('Alpha', { databases: [rom] }, { from: 'state' }, user).then(() => null, error => error.message);
    return [error, localStorage.getItem('alpha-key')];
  }, { rom, user });
  assert.match(error, /no game progress/);
  assert.equal(level, 'LEVEL 9');
});

test('a save over the limit does not stop other games from syncing or go up again', async t => {
  const { account, open } = await profile(t);
  const page = await open('/blank');
  await seed(page, {
    databases: { 'a-big': 13 * MiB, 'b-small': 'level 3' },
    owners: { [dbUnit('a-big')]: 'Alpha', [dbUnit('b-small')]: 'Beta' },
  });
  await page.goto(base + '/games/beta/');
  await until(() => account.games.has('Beta'), 'the small game to upload');
  assert.deepEqual([...account.games.keys()], ['Beta']);
  await until(async () => (await readState(page)).synced[user].Beta, 'the synced hash');
  const state = await readState(page);
  assert.equal(state.synced[user].Beta, account.games.get('Beta').hash);
  assert.equal(state.uploadDueAt, 0, 'nothing is scheduled until something changes');
  assert.deepEqual(account.uploads, [['Beta']], 'the big save is never sent');
});

test('an account copy without progress is named instead of reported as loaded', async t => {
  const { account, open } = await profile(t);
  const page = await open('/blank');
  account.games.set('Alpha', { data: {}, hash: 'cartridge', updatedAt: 1000 });
  await page.route('**/api/saves/download', route => route.fulfill({ json: { games: {} } }));
  await page.goto(base + '/page');
  await page.getByRole('button', { name: 'Load all' }).click();
  await page.getByText("The account copy of Alpha has no progress in it, so it wasn't loaded.").waitFor();
});

test('an offer left open does not replace a save the account got meanwhile', async t => {
  const { account, open } = await profile(t);
  const page = await open('/blank');
  await seed(page, { local: { 'alpha-key': 'LEVEL 1' } });
  await page.evaluate(() => localStorage.removeItem('webgfa.saves'));
  await page.goto(base + '/page');
  const save = page.getByRole('button', { name: 'Save all' });
  await save.waitFor();
  // Another tab uploads newer progress from this browser, so the synced hash is the account's.
  const data = { localStorage: { 'alpha-key': 'LEVEL 50' }, cookies: {}, databases: [] };
  account.games.set('Alpha', { data, hash: hashData(data), updatedAt: Date.now() });
  await page.evaluate(async ({ hash, user }) => {
    const engine = await import('/assets/js/save-engine.js');
    await engine.updateState(state => { (state.synced[user] ??= {}).Alpha = hash; });
  }, { hash: hashData(data), user });
  await save.click();
  await page.getByText("Alpha couldn't be saved to your account.").waitFor();
  assert.equal(account.games.get('Alpha').data.localStorage['alpha-key'], 'LEVEL 50');
});

test('the offer to save this device names a save that is too big', async t => {
  const { account, open } = await profile(t);
  const page = await open('/blank');
  await seed(page, { databases: { 'alpha-db': 13 * MiB }, local: { 'beta-key': '1' } });
  // A device WebGFA has never tracked: saves from before are offered instead of uploaded.
  await page.evaluate(() => localStorage.removeItem('webgfa.saves'));
  await page.goto(base + '/page');
  await page.getByRole('button', { name: 'Save all' }).click();
  await page.getByText('Alpha is over 10 MB, too big to upload.').waitFor();
  assert.deepEqual([...account.games.keys()], ['Beta']);
});

test('one refused or failed request keeps what other requests saved', async t => {
  const { account, open } = await profile(t);
  const page = await open('/blank');
  const upload = names => page.evaluate(async ({ names, user }) => {
    const engine = await import('/assets/js/save-engine.js');
    const entries = names.map(([game, size, letter = 'x']) => ({ game, data: { localStorage: { save: letter.repeat(size) }, cookies: {}, databases: [] }, updatedAt: 5 }));
    const results = await engine.uploadGames(entries, user).then(value => ({ value }), error => ({ error: error.message }));
    return { ...results, synced: engine.readState().synced[user] ?? {} };
  }, { names, user });

  // Characters outside ASCII take more bytes than characters: 4 million of these are 12 MB.
  const wide = await upload([['Wide', 4_000_000, '你'], ['Tiny', 10]]);
  assert.equal(wide.value.Wide.status, 'too-large');
  assert.equal(wide.value.Tiny.status, 'saved');

  // A stricter limit on the way (a proxy) refuses the shared request. The small game still gets through on its own.
  account.limit = 100_000;
  account.uploads.length = 0;
  const strict = await upload([['Large', 200_000], ['Small', 10]]);
  assert.equal(strict.value.Large.status, 'too-large');
  assert.equal(strict.value.Small.status, 'saved');
  assert.ok(strict.synced.Small && !strict.synced.Large);

  account.limit = 12 * MiB;
  account.fail = games => games.some(entry => entry.game === 'Second');
  const failed = await upload([['First', 5 * MiB], ['Second', 5 * MiB]]);
  assert.equal(failed.error, 'down', 'the caller still learns about it and tries again');
  assert.ok(failed.synced.First, 'the accepted game is recorded as synced');
});

test('a database that cannot be read is not treated as deleted', async t => {
  const { context, account, open } = await profile(t);
  const page = await open('/blank');
  const owners = { 'ls:alpha-key': 'Alpha', [dbUnit('alpha-db')]: 'Alpha', 'ls:beta-key': 'Beta' };
  await seed(page, { local: { 'alpha-key': '1', 'beta-key': '1' }, databases: { 'alpha-db': 'level 50' }, owners });
  await page.goto(base + '/games/beta/');
  await until(async () => account.games.size === 2 && Object.keys((await readState(page)).synced[user]).length === 2, 'the first upload');
  await page.goto(base + '/blank');
  const full = account.games.get('Alpha').hash;

  for (const failure of ['open', 'list']) {
    const broken = await context.newPage();
    await broken.addInitScript(kind => {
      const factory = IDBFactory.prototype;
      const { open, databases } = factory;
      if (kind === 'open') factory.open = function (name, ...rest) {
        if (name === 'alpha-db') throw new DOMException('Internal error', 'UnknownError');
        return open.call(this, name, ...rest);
      };
      else factory.databases = function () { return Promise.reject(new DOMException('Internal error', 'UnknownError')); };
      if (location.pathname !== '/games/beta/') return;
      localStorage.setItem('alpha-key', 'changed ' + kind);
      localStorage.setItem('beta-key', 'changed ' + kind);
      const state = JSON.parse(localStorage.getItem('webgfa.saves'));
      localStorage.setItem('webgfa.saves', JSON.stringify({ ...state, uploadDueAt: 1, lastUploadAt: 0 }));
    }, failure);
    account.uploads.length = 0;
    await broken.goto(base + '/games/beta/');
    await until(() => account.games.get('Beta').data.localStorage['beta-key'] === 'changed ' + failure, 'the other game to sync');
    await broken.waitForTimeout(2500); // past the first full scan
    assert.deepEqual(account.uploads, [['Beta']], failure);
    assert.equal(account.games.get('Alpha').hash, full, 'the account keeps the full save');
    const state = await readState(broken);
    assert.ok(state.units[dbUnit('alpha-db')], 'the database is still known');
    // Loading a copy or deleting this one would also work from half a save.
    const refused = await broken.evaluate(async user => {
      const engine = await import('/assets/js/save-engine.js');
      const empty = { localStorage: { 'alpha-key': 'other' }, cookies: {}, databases: [] };
      return [await engine.applyGame('Alpha', empty, { from: 'file' }, user).catch(error => error.message),
        await engine.removeGameFromDevice('Alpha', user).catch(error => error.message), localStorage.getItem('alpha-key')];
    }, user);
    assert.match(refused[0], /couldn't read all/);
    assert.match(refused[1], /couldn't read all/);
    assert.equal(refused[2], 'changed ' + failure);
    await broken.close();
  }

  // Once it reads again, the whole save goes up.
  await page.evaluate(() => {
    const state = JSON.parse(localStorage.getItem('webgfa.saves'));
    localStorage.setItem('webgfa.saves', JSON.stringify({ ...state, uploadDueAt: 1, lastUploadAt: 0 }));
  });
  await page.goto(base + '/games/beta/');
  await until(() => account.games.get('Alpha').hash !== full, 'the full save to upload');
  assert.equal(account.games.get('Alpha').data.databases.length, 1);
});

test('a sync that overlaps loading the account copy does not upload the old save', async t => {
  const { account, open } = await profile(t);
  const other = await open('/blank');
  const data = level => ({ localStorage: { 'alpha-key': level }, cookies: {}, databases: [] });
  const old = hashData(data('LEVEL 1'));
  account.games.set('Alpha', { data: data('LEVEL 50'), hash: hashData(data('LEVEL 50')), updatedAt: Date.now() - 1000 });
  // The device that made the newer save also has a newer owner entry for the key.
  account.owners = { 'ls:alpha-key': { game: 'Alpha', how: 'seen', at: Date.now() } };
  await seed(other, { local: { 'alpha-key': 'LEVEL 1' }, owners: { 'ls:alpha-key': 'Alpha' }, synced: { Alpha: old }, how: 'seen' });
  const applied = Promise.withResolvers();
  account.gate = async () => {
    await other.evaluate(async ({ copy, user }) => {
      const engine = await import('/assets/js/save-engine.js');
      await engine.applyGame('Alpha', copy, { from: 'account', updatedAt: Date.now() }, user);
    }, { copy: data('LEVEL 50'), user });
    applied.resolve();
  };
  const page = await open('/games/beta/');
  await applied.promise;
  await page.waitForTimeout(1500);
  assert.deepEqual(account.uploads, []);
  assert.equal(account.games.get('Alpha').data.localStorage['alpha-key'], 'LEVEL 50');
  assert.equal(await page.evaluate(() => localStorage.getItem('alpha-key')), 'LEVEL 50');
  assert.ok(account.overviews >= 2, 'the sync started over with the new save');
});

test('a game that saves constantly is scanned about once a second, with exact change times', async t => {
  const { context, open } = await profile(t);
  await context.addInitScript(() => {
    if (window !== top) return;
    window.__scans = 0;
    window.__heard = 0;
    const getItem = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      if (key === 'seeded') window.__scans++;
      return getItem.call(this, key);
    };
    window.addEventListener('storage', event => { if (event.key === 'progress') window.__heard = Date.now(); });
  });
  const blank = await open('/blank');
  await seed(blank, { local: { seeded: 'x' } });
  const page = await open('/frame');
  await page.waitForTimeout(1500); // past the first full scan
  const game = page.frames().find(frame => frame.url().endsWith('/games/plain/'));
  await page.evaluate(() => { window.__scans = 0; });
  await game.evaluate(async () => {
    for (let i = 0; i < 40; i++) {
      localStorage.setItem('progress', String(i));
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  });
  const scans = await page.evaluate(() => window.__scans);
  // Two seconds: about four of the twice-a-second checks, and at most three scans.
  assert.ok(scans <= 12, `other games' saves were read ${scans} times in 2 seconds`);
  await page.waitForTimeout(1300);
  const heard = await page.evaluate(() => window.__heard);
  const state = await readState(page);
  assert.equal(state.owners['ls:progress'].game, 'Plain');
  assert.ok(Math.abs(state.units['ls:progress'].at - heard) <= 25, `recorded ${state.units['ls:progress'].at - heard} ms off`);
  assert.equal(state.log.Plain[0].text, 'Changed while playing on saves.test');
});
