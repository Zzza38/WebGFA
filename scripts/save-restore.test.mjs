import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from 'playwright';

test('restoring a save replaces only its records and rolls back on a failed write', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('**/*', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<body></body>' });
    if (path === '/api/getGames') return route.fulfill({ json: { base: {} } });
    if (path === '/api/saves/states') return route.fulfill({ json: { id: null } });
    if (!['/save-engine.js', '/game-idb.js', '/save-units.js'].includes(path)) return route.abort();
    const body = await readFile(new URL('../static/assets/js' + path, import.meta.url));
    return route.fulfill({ contentType: 'text/javascript', body });
  });
  await page.goto('https://saves.test/');
  const result = await page.evaluate(async () => {
    const engine = await import('/save-engine.js');
    const { unitId } = await import('/save-units.js');
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open('shared', 2);
      open.onupgradeneeded = () => {
        open.result.createObjectStore('files');
        open.result.createObjectStore('slots', { keyPath: 'id' }).createIndex('slot', 'slot', { unique: true });
        open.result.createObjectStore('stale');
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const write = fn => new Promise((resolve, reject) => {
      const tx = db.transaction([...db.objectStoreNames], 'readwrite');
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
      fn(tx.objectStore('files'), tx.objectStore('slots'), tx.objectStore('stale'));
    });
    await write((files, slots) => {
      files.put('root', '/idbfs');
      files.put('old', '/idbfs/a/main');
      files.put('untouched', '/idbfs/b/main');
      slots.put({ id: 1, slot: 'one' });
    });
    await engine.updateState(state => {
      for (const [store, group, game] of [['files', '/idbfs/a', 'A'], ['files', '/idbfs/b', 'B'],
        ['slots', '*', 'A'], ['stale', '*', 'A']]) {
        state.owners[unitId('db', 'shared', store, group)] = { game, how: 'manual' };
      }
      state.owners['ls:old'] = { game: 'A', how: 'manual' };
    });
    const capture = async () => engine.groupLocal(await engine.captureData());
    const before = await capture();
    const snapshot = before.get('A');
    const restore = (data, user) => engine.applyGame('A', data, { from: 'state' }, user);
    await write((files, slots, stale) => {
      files.put('new', '/idbfs/a/main');
      files.put('stale', '/idbfs/a/later');
      slots.put({ id: 1, slot: 'two' });
      slots.put({ id: 2, slot: 'one' });
      stale.put('new level', [2, 3]);
    });
    localStorage.setItem('old', 'kept on failure');
    const changedHash = engine.hashData((await capture()).get('A'));
    const invalid = structuredClone(snapshot);
    invalid.databases[0].stores.find(s => s.name === 'slots').records[0].key.root = 99;
    const failed = await restore(invalid).then(() => false, () => true);
    const rollback = engine.hashData((await capture()).get('A')) === changedHash;
    const blocked = await restore(snapshot, 'member').then(() => false, () => true);
    const unchanged = engine.hashData((await capture()).get('A')) === changedHash;
    const fetch = window.fetch;
    window.fetch = async () => {
      localStorage.setItem('old', 'new progress while backing up');
      return Response.json({ id: 123 });
    };
    const raced = await restore(snapshot, 'member').then(() => false, () => true);
    window.fetch = fetch;
    const protectedChange = localStorage.getItem('old') === 'new progress while backing up';
    await restore(snapshot);
    const after = await capture();
    const backup = (await engine.listStates(null)).find(state => state.hash === changedHash);
    db.close();
    snapshot.databases[0].version++;
    await restore(snapshot);
    const upgraded = engine.hashData((await capture()).get('A')) === engine.hashData(snapshot);
    await restore({ localStorage: { progress: 'classic' } });
    const otherAfterRemoval = (await capture()).get('B');
    return { failed, rollback, blocked, unchanged, raced, protectedChange, upgraded, backup: Boolean(backup),
      exact: engine.hashData(after.get('A')) === engine.hashData(snapshot),
      other: engine.hashData(after.get('B')) === engine.hashData(before.get('B')),
      mount: engine.hashData(otherAfterRemoval) === engine.hashData(before.get('B')) };
  });
  for (const [check, passed] of Object.entries(result)) assert.equal(passed, true, check);
});
