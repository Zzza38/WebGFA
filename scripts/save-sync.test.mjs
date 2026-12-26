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
  const account = { games: new Map(), owners: {}, uploads: [], overviews: 0, ownerPosts: 0, catalog: [], limit: 12 * MiB, fail: null, gate: null };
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
    if (pathname === '/api/getGames') account.catalog.push(request.url());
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
    if (pathname === '/api/saves/owners') account.ownerPosts++;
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
  for (const name of ['ejs-roms', 'ejs-system', 'ejs-bios', 'EmulatorJS-roms', 'EmulatorJS-core', 'EmulatorJS-bios', 'EM_PRELOAD_CACHE', 'UnityCache']) {
    assert.equal(isGameDatabase(name), false, name);
  }
  for (const name of ['ejs-states', 'EmulatorJS-states', '/data/saves', '/idbfs']) assert.equal(isGameDatabase(name), true, name);
});

test('a capture leaves emulator downloads out', async t => {
  const { open } = await profile(t);
  const page = await open('/blank');
  await seed(page, { databases: { 'ejs-roms': 'cartridge', EM_PRELOAD_CACHE: 'game files', 'EmulatorJS-core': 'core', 'ejs-states': 'state', '/data/saves': 'battery' } });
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
  await page.getByText("The account copy of Alpha was gone or had no progress in it, so it wasn't loaded.").waitFor();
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

// ---------- Uploads ----------

const levels = (key, level) => ({ localStorage: { [key]: level }, cookies: {}, databases: [] });
const makeDue = page => page.evaluate(() => {
  const state = JSON.parse(localStorage.getItem('webgfa.saves'));
  localStorage.setItem('webgfa.saves', JSON.stringify({ ...state, uploadDueAt: 1, lastUploadAt: 0 }));
});

test('progress saved while a sync waits for the account gets its own upload', async t => {
  const { account, open } = await profile(t);
  for (const synced of [{}, { Alpha: hashData(levels('alpha-key', 'level 10')) }]) {
    // With and without something to upload when the sync starts.
    const page = await open('/blank');
    await seed(page, { local: { 'alpha-key': 'level 10' }, owners: { 'ls:alpha-key': 'Alpha' }, synced });
    if (synced.Alpha) account.games.set('Alpha', { data: levels('alpha-key', 'level 10'), hash: synced.Alpha, updatedAt: 1 });
    let answered = false;
    account.gate = async () => {
      await page.evaluate(() => localStorage.setItem('alpha-key', 'level 99'));
      await page.waitForTimeout(1500);
      answered = true;
    };
    await page.goto(base + '/games/alpha/');
    await until(() => answered, 'the first sync');
    await page.waitForTimeout(500);
    const state = await readState(page);
    assert.ok(state.uploadDueAt > Date.now(), 'the newer save is scheduled');
    account.uploads.length = 0;
    await makeDue(page);
    await page.reload();
    await until(() => account.uploads.length, 'the second upload');
    assert.equal(account.games.get('Alpha').data.localStorage['alpha-key'], 'level 99');
    // Nothing changed since, so it stops there.
    await page.waitForTimeout(1500);
    assert.equal((await readState(page)).uploadDueAt, 0);
    await page.close();
    account.games.clear();
  }
});

test('two open pages look once when there turns out to be nothing to upload', async t => {
  const { account, open } = await profile(t);
  const blank = await open('/blank');
  await seed(blank, { local: { 'alpha-key': 'level 1' }, owners: { 'ls:alpha-key': 'Alpha' }, synced: { Alpha: hashData(levels('alpha-key', 'level 1')) } });
  account.games.set('Alpha', { data: levels('alpha-key', 'level 1'), hash: hashData(levels('alpha-key', 'level 1')), updatedAt: 1 });
  await blank.evaluate(at => {
    const state = JSON.parse(localStorage.getItem('webgfa.saves'));
    localStorage.setItem('webgfa.saves', JSON.stringify({ ...state, uploadDueAt: at, lastUploadAt: 0 }));
  }, Date.now() + 5000);
  await open('/games/alpha/');
  await open('/games/beta/');
  await until(() => account.overviews, 'the check');
  await blank.waitForTimeout(2000);
  assert.equal(account.overviews, 1);
  assert.deepEqual(account.uploads, []);
  assert.equal((await readState(blank)).uploadDueAt, 0);
});

test('two open pages do the work for one upload once, and one that fails does not stop the other', async t => {
  const { context, account, open } = await profile(t);
  const blank = await open('/blank');
  await seed(blank, { local: { 'alpha-key': 'level 1' }, owners: { 'ls:alpha-key': 'Alpha' } });
  const at = Date.now() + 5000;
  const dueAt = at => blank.evaluate(at => {
    const state = JSON.parse(localStorage.getItem('webgfa.saves'));
    localStorage.setItem('webgfa.saves', JSON.stringify({ ...state, uploadDueAt: at, lastUploadAt: 0 }));
  }, at);
  await dueAt(at);
  const pages = [await open('/games/alpha/'), await open('/games/beta/')];
  await until(() => account.uploads.length, 'the upload');
  await blank.waitForTimeout(1500);
  assert.equal(account.overviews, 1);
  assert.deepEqual(account.uploads, [['Alpha']]);
  for (const page of pages) await page.close();

  // The first page to get its turn can't reach the account. The next one still uploads right after.
  await blank.evaluate(() => localStorage.setItem('alpha-key', 'level 2'));
  await dueAt(Date.now() + 5000);
  const broken = await context.newPage();
  await broken.addInitScript(() => { window.fetch = () => new Promise((_, reject) => setTimeout(reject, 1000, new Error('offline'))); });
  await broken.goto(base + '/games/beta/');
  await broken.waitForTimeout(500);
  await open('/games/alpha/');
  account.uploads.length = 0;
  await until(() => account.uploads.length, 'the other page');
  assert.equal(account.games.get('Alpha').data.localStorage['alpha-key'], 'level 2');
});

test('saves upload from a game that replaced fetch with one that only takes text', async t => {
  const { context, account, open } = await profile(t);
  const blank = await open('/blank');
  await seed(blank, { local: { 'alpha-key': '1' } });
  await context.addInitScript(() => {
    const original = window.fetch;
    window.fetch = (url, ...rest) => { url.endsWith('.pck'); return original(url, ...rest); };
  });
  await open('/games/alpha/');
  await until(() => account.games.has('Alpha'), 'the upload');
});

test('times from a clock that ran ahead do not stop uploads', async t => {
  const { context, account, open } = await profile(t);
  const blank = await open('/blank');
  await seed(blank, { local: { 'alpha-key': '1' }, owners: { 'ls:alpha-key': 'Alpha' } });
  await blank.evaluate(() => {
    const ahead = Date.now() + 40 * 86400_000;
    const state = JSON.parse(localStorage.getItem('webgfa.saves'));
    state.units['ls:alpha-key'].at = ahead;
    localStorage.setItem('webgfa.saves', JSON.stringify({ ...state, lastUploadAt: ahead, uploadDueAt: ahead + 60_000, lastCheckAt: ahead }));
  });
  await context.addInitScript(() => {
    window.__long = 0;
    const set = window.setTimeout;
    window.setTimeout = (work, delay, ...rest) => { if (delay > 2 ** 31) window.__long++; return set(work, delay, ...rest); };
  });
  const page = await open('/games/alpha/');
  await until(() => account.games.has('Alpha'), 'the upload that was waiting');
  await until(async () => (await readState(page)).synced[user]?.Alpha, 'the synced hash');
  await page.evaluate(() => localStorage.setItem('alpha-key', '2'));
  await page.waitForTimeout(1500);
  const wait = (await readState(page)).uploadDueAt - Date.now();
  assert.ok(wait > 0 && wait <= 60_000, `the next upload is ${wait} ms away`);
  // Only set back by a little: the upload waits, but isn't forgotten.
  const next = await page.evaluate(async () => {
    const engine = await import('/assets/js/save-engine.js');
    const now = Date.now();
    await engine.updateState(state => { state.lastUploadAt = now + 55_000; state.uploadDueAt = 0; engine.armUploadDue(state); });
    return engine.readState().uploadDueAt - now;
  });
  assert.equal(next, 115_000);
  assert.equal(await page.evaluate(() => window.__long), 0);
});

test('saving the same pieces again does not send the owner list again', async t => {
  const { account, open } = await profile(t);
  const blank = await open('/blank');
  await seed(blank, {});
  const page = await open('/games/alpha/');
  for (const level of ['1', '2', '3']) {
    await page.evaluate(level => localStorage.setItem('progress', level), level);
    await until(async () => (await readState(page)).units['ls:progress']?.hash === hashString(level), 'the change');
    await makeDue(page);
    await page.reload();
    await until(() => account.games.get('Alpha')?.data.localStorage.progress === level, 'the upload');
    await page.waitForTimeout(300);
  }
  assert.equal(account.ownerPosts, 1);
  assert.equal((await readState(page)).owners['ls:progress'].game, 'Alpha');
});

// ---------- Resetting one game ----------

test('a game that clears localStorage only loses its own saves', async t => {
  const { open } = await profile(t);
  const blank = await open('/blank');
  await seed(blank, {
    local: { 'alpha-key': '1', 'beta-key': '2', shared: '3', unsorted: '4', 'cus-mainColor': 'red', 'webgpt-chats': '[]' },
    owners: { 'ls:alpha-key': 'Alpha', 'ls:beta-key': 'Beta', 'ls:shared': 'Beta' },
  });
  const page = await open('/games/alpha/');
  await page.waitForFunction(() => window.__webgfaSaveSync);
  const left = await page.evaluate(() => {
    localStorage.setItem('shared', 'mine now');
    sessionStorage.setItem('session', '1');
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem('prestige', '1');
    return [Object.keys(localStorage).filter(key => !key.startsWith('webgfa.')).sort(), sessionStorage.length];
  });
  assert.deepEqual(left, [['beta-key', 'cus-mainColor', 'prestige', 'unsorted', 'webgpt-chats'], 0]);
  await until(async () => (await readState(page)).gameEvents.Alpha, 'the reset to be recorded');
  const state = await readState(page);
  assert.equal(state.owners['ls:beta-key'].game, 'Beta');
  assert.equal(state.units['ls:alpha-key'], undefined);
});

// ---------- Prompts ----------

test('a save that will not load is named, and the ones after it still load', async t => {
  const { context, account, open } = await profile(t);
  const copies = { Alpha: levels('alpha-key', 'a'), Beta: levels('beta-key', 'x'.repeat(6 * MiB)), Plain: levels('plain-key', 'p') };
  for (const [game, data] of Object.entries(copies)) account.games.set(game, { data, hash: hashData(data), updatedAt: 1000 });
  await context.route('**/api/saves/download', route => {
    const { games } = route.request().postDataJSON();
    return route.fulfill({ json: { games: Object.fromEntries(games.map(game => [game, account.games.get(game)])) } });
  });
  let page = await open('/page');
  await page.getByRole('button', { name: 'Load all' }).click();
  await page.getByText("Couldn't load Beta. This browser is out of storage space for game saves.").waitFor();
  assert.deepEqual(await page.evaluate(() => [localStorage.getItem('alpha-key'), localStorage.getItem('beta-key'), localStorage.getItem('plain-key')]), ['a', null, 'p']);
  // Only the one that failed is offered again.
  await page.evaluate(() => {
    const state = JSON.parse(localStorage.getItem('webgfa.saves'));
    localStorage.setItem('webgfa.saves', JSON.stringify({ ...state, lastCheckAt: 0 }));
  });
  page = await open('/page');
  await page.getByText("Your account has a save for Beta that isn't on this device. Load it?").waitFor();
  await page.getByRole('button', { name: 'Load them' }).click();
  await page.getByText("Couldn't load Beta.").waitFor();
  assert.doesNotMatch(await page.locator('.wgs-status').textContent(), /Loaded/);
});

test('Not now and unchecked games are not asked about again, a newer copy is', async t => {
  const { account, open } = await profile(t);
  const put = (game, level) => account.games.set(game, { data: levels(game, level), hash: hashData(levels(game, level)), updatedAt: Date.now() });
  put('Alpha', '1');
  put('Beta', '1');
  const next = async () => {
    const page = await open('/blank');
    await page.evaluate(() => {
      const state = JSON.parse(localStorage.getItem('webgfa.saves') ?? '{"v":1}');
      localStorage.setItem('webgfa.saves', JSON.stringify({ ...state, lastCheckAt: 0 }));
    });
    const before = account.overviews;
    await page.goto(base + '/page');
    await until(() => account.overviews > before, 'the check');
    await page.waitForTimeout(500);
    return page;
  };
  await (await next()).getByRole('button', { name: 'Not now' }).click();
  assert.equal(await (await next()).locator('.wgs-panel').count(), 0);
  put('Beta', '2');
  await (await next()).getByText("Your account has a save for Beta that isn't on this device.").waitFor();
});

// ---------- Reading and writing ----------

test('loading a save without databases reads the databases once', async t => {
  const { open } = await profile(t);
  const page = await open('/blank');
  await seed(page, { local: { 'alpha-key': '1' }, databases: { 'beta-db': 'level 5' }, owners: { 'ls:alpha-key': 'Alpha', [dbUnit('beta-db')]: 'Beta' } });
  const result = await page.evaluate(async () => {
    const engine = await import('/assets/js/save-engine.js');
    let lists = 0;
    const { databases } = IDBFactory.prototype;
    IDBFactory.prototype.databases = function () { lists++; return databases.call(this); };
    await engine.applyGame('Alpha', { localStorage: { 'alpha-key': '2' } }, { from: 'state' }, null);
    const loading = lists;
    await engine.removeGameFromDevice('Alpha', null);
    const removing = lists - loading;
    const left = (await engine.groupLocal(await engine.captureData())).get('Beta');
    return { loading, removing, alpha: localStorage.getItem('alpha-key'), beta: left?.databases.length };
  });
  assert.deepEqual(result, { loading: 1, removing: 1, alpha: null, beta: 1 });
});

test('bytes come back the same', async t => {
  const { open } = await profile(t);
  const page = await open('/blank');
  const [all, none, broken] = await page.evaluate(async () => {
    const { decodeValue } = await import('/assets/js/game-idb.js');
    const read = text => decodeValue({ root: ['ref', 0], nodes: [['buffer', text]] });
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    const back = read(btoa(String.fromCharCode(...bytes)));
    let error = null;
    try { read('not base64!'); } catch (failure) { error = failure.name; }
    return [back.byteLength === 256 && new Uint8Array(back).every((byte, i) => byte === i), read('').byteLength, error];
  });
  assert.deepEqual([all, none, broken], [true, 0, 'InvalidCharacterError']);
});

test('a save state that does not fit in the browser says so', async t => {
  const { context, open } = await profile(t);
  const page = await open('/blank');
  const session = await context.newCDPSession(page);
  await session.send('Storage.overrideQuotaForOrigin', { origin: base, quotaSize: 3 * MiB });
  const results = await page.evaluate(async () => {
    const engine = await import('/assets/js/save-engine.js');
    const results = [];
    for (let i = 0; i < 5; i++) {
      const text = Array.from({ length: 1024 * 1024 }, () => String.fromCharCode(33 + Math.random() * 90)).join('');
      results.push(await Promise.race([
        engine.createState({ user: null, game: 'Alpha', name: 'State ' + i, data: { localStorage: { text }, cookies: {}, databases: [] } }).then(() => 'saved', error => error.message),
        new Promise(resolve => setTimeout(resolve, 4000, 'no answer')),
      ]));
    }
    return results;
  });
  assert.equal(results[0], 'saved');
  assert.equal(results.at(-1), 'This browser is out of storage space for game saves.', JSON.stringify(results));
  assert.ok(!results.includes('no answer'));
});

test('the game list comes from the address the page names', async t => {
  const { account, open } = await profile(t);
  const page = await open('/blank');
  const load = () => page.evaluate(async () => (await import('/assets/js/save-engine.js')).loadCatalog());
  await load();
  await page.reload();
  await page.evaluate(() => { document.head.innerHTML = '<meta name="webgfa-catalog" data-games="/api/getGames?v=g1">'; });
  assert.equal((await load()).Alpha, '/games/alpha/');
  await page.reload();
  await page.evaluate(() => { document.head.innerHTML = '<meta name="webgfa-catalog" data-public="/list.json">'; });
  await load();
  assert.deepEqual(account.catalog.map(url => url.slice(base.length)), ['/api/getGames', '/api/getGames?v=g1', '/api/getGames']);
});
