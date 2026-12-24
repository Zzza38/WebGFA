// Run with node --import tsx --test scripts/leaderboard-saves.test.mjs.
// Reading game saves for the leaderboards: real ones in full, made-up ones without hanging or running out of memory.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const dir = mkdtempSync(join(tmpdir(), 'webgfa-leaderboard-saves-'));
process.env.WEBGFA_DB = join(dir, 'test.db');
const { db, users } = await import('../src/database.ts');
await import('../src/saves.ts');
const { adapterForGame, guestReport, saveStored } = await import('../src/leaderboards/index.ts');
const { lastSaveHash } = await import('../src/leaderboards/store.ts');
const { binaryFormatterFields } = await import('../src/leaderboards/games/gunspin.ts');
const { decodeChSave } = await import('../src/leaderboards/games/clicker-heroes.ts');
const { readNrbf } = await import('../src/leaderboards/games/space-waves.ts');
const { haxeUnserialize } = await import('../src/leaderboards/games/run-3.ts');
const { decodeIdbValue, readSol } = await import('../src/leaderboards/save-formats.ts');
process.on('exit', () => { db.close(); rmSync(dir, { recursive: true, force: true }); });

// ---------- Building saves ----------

const i32 = (...numbers) => { const out = Buffer.alloc(4 * numbers.length); numbers.forEach((n, i) => out.writeInt32LE(n, i * 4)); return out; };
const f32 = (...numbers) => { const out = Buffer.alloc(4 * numbers.length); numbers.forEach((n, i) => out.writeFloatLE(n, i * 4)); return out; };
const f64 = number => { const out = Buffer.alloc(8); out.writeDoubleBE(number); return out; };
const bytes = (...parts) => Buffer.concat(parts.map(part => typeof part === 'number' ? Buffer.from([part]) : Buffer.from(part)));
const repeat = (count, make) => Buffer.concat(Array.from({ length: count }, (_, i) => make(i)));
const local = localStorage => ({ localStorage, cookies: {}, databases: [] });
const read = (game, save) => { const { adapter, version } = adapterForGame(game); return adapter.fromSave(save, { game, version }); };

// .NET BinaryFormatter (Gunspin and Space Waves).
const text = string => bytes(string.length, string);
const header = root => bytes(0, i32(root, -1, 1, 0));
const gunspin = best => bytes(header(1), 12, i32(2), text('Assembly'), 5, i32(1), text('GameData'), i32(3),
  text('_currentLevel'), text('_musicOn'), text('_best'), 0, 0, 0, 8, 1, 11, i32(2), i32(4), 1, f32(best), 11);
const wavesSave = data => local({ SDK_DATA_local: JSON.stringify({ data: { USER_DATA: data.toString('base64') } }) });
const worldClass = (id, list) => bytes(5, i32(id), text('WorldData'), i32(1), text('LevelProgress'), 7, 11, i32(99), 9, i32(list));
const waves = (best, worlds) => bytes(header(1), 12, i32(99), text('Assembly'),
  5, i32(1), text('UserData+Data'), i32(2), text('HighscoreEndless'), text('Worlds'), 0, 4, 8, text('WorldData[]'), i32(99), i32(99), i32(best), 9, i32(2),
  7, i32(2), 0, i32(1, worlds.length), 4, text('WorldData'), i32(99), repeat(worlds.length, i => bytes(9, i32(10 + i))),
  repeat(worlds.length, i => i === 0 ? worldClass(10, 50) : bytes(1, i32(10 + i, 10), 9, i32(50 + i))),
  repeat(worlds.length, i => bytes(15, i32(50 + i, worlds[i].length), 11, f32(...worlds[i]))), 11);

// Flash SharedObjects.
const u29 = n => n < 0x80 ? bytes(n) : n < 0x4000 ? bytes(0x80 | n >> 7, n & 0x7f) : bytes(0x80 | n >> 14, 0x80 | (n >> 7 & 0x7f), n & 0x7f);
const amfText = string => bytes(u29(string.length << 1 | 1), string);
const solBytes = (name, ...body) => bytes(0, 0xbf, 0, 0, 0, 0, 'TCSO', 0, 4, 0, 0, 0, 0, 0, name.length, name, 0, 0, 0, 3, ...body);
const flash = (name, fields) => solBytes(name, ...Object.entries(fields).map(([key, value]) =>
  bytes(amfText(key), typeof value === 'number' ? bytes(5, f64(value)) : bytes(6, amfText(value)), 0))).toString('base64');
const btd5Packed = packed => solBytes('guest_BTD5', amfText('ud'), 10, 0x0b, 1, amfText('data'), 6, amfText(packed.toString('base64')), 1, 0).toString('base64');
const btd5 = medals => {
  const json = JSON.stringify({ trackMedals: { data: medals } });
  return btd5Packed(zlib.deflateSync(bytes(6, u29(json.length << 1 | 1), json)));
};
const vector = (...items) => bytes(16, u29(items.length << 1 | 1), 0, 1, ...items);

// IndexedDB, the way save sync stores it.
const indexed = records => ({ ...local({}), databases: [{ name: '/idbfs', version: 1, stores: [{ name: 'FILE_DATA', records }] }] });
const record = (key, root, ...nodes) => ({ key: { root: key, nodes: [] }, value: { root, nodes } });
const file = (path, data) => indexed([record(path, ['ref', 0], ['object', [['timestamp', ['ref', 3]], ['contents', ['ref', 1]]]],
  ['view', 'Uint8Array', ['ref', 2], 0, data.length], ['buffer', data.toString('base64')], ['date', 5])]);

const clicker = (account, pack = zlib.deflateRawSync) => 'a'.repeat(32) + pack(typeof account === 'string' ? account : JSON.stringify(account)).toString('base64');

// ---------- Saves that claim more than they hold ----------

const nested = (depth, last, step) => depth === 0 ? last : step(nested(depth - 1, last, step), depth);
const hostile = {
  'Gunspin: a library name of length -10': ['save', 'Gunspin', () => file('/idbfs/a/gunspingwebgl.dat', bytes(0, Buffer.alloc(16), 12, i32(1), 0xf6, 0xff, 0xff, 0xff, 0x0f, 0))],
  'Run 3: text of length -4': ['guest', 'Run 3 ', () => ({ ':Run3': 'ay-4:' })],
  'Run 3: text of length -4 as a key': ['guest', 'Run 3 ', () => ({ ':Run3': 'oy-4:' })],
  'Run 3: lists that hold the one before twice, as a key': ['guest', 'Run 3 ', () => ({ ':Run3': `o${nested(28, 'ay1:xh', (list, depth) => `a${list}r${28 - depth + 2}h`)}ng` })],
  'Run 3: 48,000 lists of 99,999 nulls': ['guest', 'Run 3 ', () => ({ ':Run3': `a${'au99999h'.repeat(48_000)}h` })],
  'Run 3: the same in many copies': ['save', 'Run 3 ', () => local(Object.fromEntries(Array.from({ length: 48_000 }, (_, i) => [i + ':Run3', 'oy1:xau99999hg'])))],
  'Run 3: 390,000 nested lists': ['guest', 'Run 3 ', () => ({ ':Run3': 'a'.repeat(390_000) })],
  'Space Waves: runs of 200,000 nulls': ['guest', 'Space Waves', () => wavesSave(bytes(header(1), repeat(20_000, i => bytes(16, i32(i + 1, 200_000), 14, i32(200_000))))).localStorage],
  'Space Waves: items that take no bytes': ['guest', 'Space Waves', () => wavesSave(bytes(header(1), repeat(20_000, i => bytes(15, i32(i + 1, 200_000), 17)))).localStorage],
  'Space Waves: 400 x 500 lists': ['guest', 'Space Waves', () => wavesSave(bytes(header(1), repeat(10_000, i => bytes(7, i32(i + 1), 2, i32(2, 400, 500), 0, 17)))).localStorage],
  'Space Waves: a class with 20,000 fields, 8,000 times': ['guest', 'Space Waves', () => wavesSave(bytes(header(1), 5, i32(1), text('C'), i32(20_000), Buffer.alloc(40_000),
    Buffer.alloc(20_000, 17), i32(2), repeat(8_000, i => bytes(1, i32(i + 2, 1))))).localStorage],
  'Space Waves: 45,000 worlds that share one long list': ['guest', 'Space Waves', () => wavesSave(bytes(header(1),
    5, i32(1), text('UserData+Data'), i32(1), text('Worlds'), 4, text('W'), i32(2), i32(2), 9, i32(2),
    16, i32(2, 45_000), repeat(45_000, () => bytes(9, i32(3))), worldClass(3, 4), 15, i32(4, 150_000), 17, 11)).localStorage],
  'Clicker Heroes: 66 MB of empty objects': ['guest', 'Clicker Heroes Updated', () => ({ chAccountSO: clicker(`[${'{},'.repeat(22e6)}{}]`) })],
  'BTD4: lists that hold the one before twice, as the difficulty': ['guest', 'Bloons TD 4', () => ({ 'h/bloons-td-4.swf/btd4': solBytes('btd4', amfText('savedGame'), 9, u29(4 << 1 | 1), 1, 4, 1, 4, 1, 4, 1,
    nested(28, vector(bytes(6, amfText('x'))), (list, depth) => vector(list, bytes(16, u29((28 - depth + 2) << 1)))), 0).toString('base64') })],
  'Flash: lists that claim a length of 33 million': ['guest', 'Cubefield', () => ({ 'h/a.swf/cubefield': solBytes('cubefield',
    repeat(4_000, i => bytes(amfText('k' + i), 9, 1, amfText('length'), 5, f64(33_000_000), 1, 0))).toString('base64') })],
  'IndexedDB: lists of 30 million': ['save', 'Slope', () => indexed(Array.from({ length: 400 }, (_, i) => record('k' + i, ['ref', 0], ['array', 30_000_000, []], ['array', 1, [['length', 30_000_000]]])))],
  'IndexedDB: a date made of lists that hold the one before twice': ['save', 'Slope', () => indexed([record('k', ['ref', 0], ['date', ['ref', 29]], ['array', 1, [['0', 'x']]],
    ...Array.from({ length: 28 }, (_, i) => ['array', 2, [['0', ['ref', i + 1]], ['1', ['ref', i + 1]]]]))])],
};

if (process.env.HOSTILE_SAVES) {
  // The child below: reads every save in turn, printing each name first so a hang says which one it was.
  users.create({ username: 'made-up', password: 'x' });
  for (const [name, [how, game, make]] of Object.entries(hostile)) {
    console.log(name);
    const save = make();
    if (how === 'guest') guestReport('guest:made-up', game, save);
    else saveStored('made-up', game, save, name, 1);
  }
  console.log('done');
  process.exit();
}

test('made-up saves are ignored instead of hanging the server or filling its memory', () => {
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--max-old-space-size=500', fileURLToPath(import.meta.url)], {
    env: { ...process.env, HOSTILE_SAVES: '1' }, cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 45_000, killSignal: 'SIGKILL',
  });
  assert.equal(child.stdout.trim().split('\n').at(-1), 'done', child.stdout + child.stderr.slice(-500));
});

test('a made-up save is remembered, so a restart does not read it again', () => {
  users.create({ username: 'looper', password: 'x' });
  saveStored('looper', 'Gunspin', hostile['Gunspin: a library name of length -10'][2](), 'bad-hash', 1);
  assert.equal(lastSaveHash('Gunspin', 'account:looper'), 'bad-hash');
  assert.equal(db.prepare("SELECT count(*) AS n FROM lb_current WHERE player = 'account:looper'").get().n, 0);
});

test('a guest save of the wrong shape is no score, not an error', () => {
  assert.equal(guestReport('guest:odd', '2048', { gameState: '{"grid":{"cells":5}}' }), false);
  assert.equal(guestReport('guest:odd', 'Bloons TD 5', { 'h/a/guest_BTD5': btd5(5) }), false);
});

// ---------- Real saves ----------

test('Gunspin reads its best distance and refuses text that runs past the end', () => {
  assert.deepEqual(binaryFormatterFields(gunspin(812.5)), { _currentLevel: 4, _musicOn: true, _best: 812.5 });
  assert.deepEqual(read('Gunspin', file('/idbfs/a/gunspingwebgl.dat', gunspin(812.5))), { best: 812 });
  assert.equal(binaryFormatterFields(bytes(0, Buffer.alloc(16), 12, i32(1), 40, 'short')), null);
});

test('Run 3 reads back-references, and the best of both copies', () => {
  assert.deepEqual(haxeUnserialize('oy7:exploreay3:oneR1hy1:bR1g'), { explore: ['one', 'one'], b: 'one' });
  assert.throws(() => haxeUnserialize('y99:a'), /bad string/);
  const site = 'oy14:exploreprimaryi12y13:explorewinteri3y8:infinitei3000g';
  const launcher = 'oy14:exploreprimaryi5y13:explorewinteri9y8:infinitei90000g';
  const expected = [{ stat: 'levels', value: 21 }, { stat: 'infinite', value: 3000 }];
  assert.deepEqual(read('Run 3 ', local({ '/games/run-3/:Run3': site, '/launcher/:Run3': launcher })), expected);
  assert.deepEqual(read('Run 3 ', local({ '/launcher/:Run3': launcher, '/broken/:Run3': 'ay-4:', '/games/run-3/:Run3': site })), expected);
  assert.deepEqual(read('Run 3 ', local({ '/games/run-3/:Run3': site })), [{ stat: 'levels', value: 15 }, { stat: 'infinite', value: 100 }]);
  assert.equal(read('Run 3 ', local({ ':Run3': 'n' })), null);
});

test('Space Waves counts finished levels in every world', () => {
  assert.deepEqual(read('Space Waves', wavesSave(waves(1234, [[1, 1, .5], [1, 0], [0, 0, 1]]))), { levels: 4, endless: 1234 });
  const long = Array.from({ length: 5_000 }, () => 1);
  assert.deepEqual(read('Space Waves', wavesSave(waves(1, [long, long, long]))), { levels: 15_000, endless: 1 });
  assert.equal(readNrbf(bytes(header(1), 16, i32(1, 200_001), 14, i32(200_001))), null);
});

test('Clicker Heroes reads a very large account, in both compressed forms', () => {
  const account = {
    highestFinishedZonePersist: 8_123_456, heroSouls: '1.5e4021', numWorldResets: 77,
    items: Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [i, { id: i, name: 'Relic ' + i, bonus1Level: `${i}.25e${i}`, bonusType1: i % 40, level: i }])),
  };
  assert.ok(JSON.stringify(account).length > 1_500_000);
  for (const pack of [zlib.deflateRawSync, zlib.deflateSync]) {
    const stats = read('Clicker Heroes Updated', local({ chAccountSO: clicker(account, pack) }));
    assert.equal(stats.zone, 8_123_456);
    assert.ok(Math.abs(stats.souls - 4021.176) < .001);
    assert.equal(stats.ascensions, 77);
  }
  assert.equal(decodeChSave(clicker(`{"a":"${'x'.repeat(5 << 20)}"}`)), null);
  assert.equal(decodeChSave(clicker('{"a":')), null);
});

test('Bloons boards read the copies from the site and the launcher', () => {
  const cats = readings => readings.map(entry => `${entry.cat?.map ?? ''} ${entry.cat?.difficulty ?? ''} ${entry.value}`.trim()).sort();
  const site = 'webgfa.example/games/bloons-td-3.swf/btd3', launcher = 'launcher.example/games/bloons-td-3.swf/btd3';
  const one = flash('btd3', { bronze1: 'yes', gold2: 'yes' }), two = flash('btd3', { bronze1: 'yes', silver4: 'yes' });
  for (const save of [{ [site]: one, [launcher]: two }, { [launcher]: two, [site]: one }]) {
    assert.deepEqual(cats(read('Bloons TD 3', local(save))), ['Track 1 Easy 50', 'Track 2 Hard 50', 'Track 4 Medium 50']);
  }
  assert.equal(read('Bloons TD 3', local({ [site]: flash('btd3', {}) })), null);
  const five = medal => ({ mode: 0, coop: false, ...medal });
  assert.deepEqual(cats(read('Bloons TD 5', local({
    'a.example/x/guest_BTD5': btd5([five({ track: 'Dollar' }), five({ track: 'Dollar', mode: 2 }), five({ track: 'Any sentence at all' }), five({ track: 'constructor' })]),
    'b.example/x/guest_BTD5': btd5([five({ track: 'Maze', mode: 1 }), five({ track: 'Park', coop: true })]),
  }))), ['Cash Money Easy 50', 'Cash Money Hard 85', 'Maze Medium 65']);
});

test('copies of a BTD5 save that fail to unpack share one limit', t => {
  const inflate = zlib.inflateSync;
  let allowed = 0;
  t.mock.method(zlib, 'inflateSync', (data, options) => { allowed += options.maxOutputLength; return inflate(data, options); });
  const good = btd5([{ track: 'Maze', mode: 1, coop: false }]);
  const tooBig = btd5Packed(zlib.deflateSync(Buffer.alloc((8 << 20) + 1)));
  // Unpacks to just under the limit, then fails its checksum.
  const wrongSum = zlib.deflateSync(Buffer.alloc((8 << 20) - 1));
  wrongSum[wrongSum.length - 1] ^= 1;
  for (const bad of [tooBig, btd5Packed(wrongSum)]) {
    allowed = 0;
    assert.equal(read('Bloons TD 5', local(Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`h${i}/x/guest_BTD5`, bad])))), null);
    assert.ok(allowed <= 16 << 20, `may unpack ${allowed} bytes`);
    // One broken copy still doesn't hide a good one.
    assert.equal(read('Bloons TD 5', local({ 'a/x/guest_BTD5': bad, 'b/x/guest_BTD5': good }))?.length, 1);
  }
});

test('Bloons Player Pack takes the best of both copies', () => {
  const key = host => `${host}/games/bpp1/game.swf/bloonsProfile`;
  const one = flash('bloonsProfile', { level1: 'clear', level2: 'clear', levelbest1: 87.5, levelbest2: 0 });
  const two = flash('bloonsProfile', { level1: 'clear', level2: 'clear', level3: 'clear', levelbest1: 60, levelbest2: 99 });
  const expected = [{ stat: 'best', value: .875, cat: { level: '1' } }, { stat: 'best', value: .99, cat: { level: '2' } }, { stat: 'levels', value: 2 }];
  assert.deepEqual(read('Bloons Player Pack 1', local({ [key('a.example')]: one, [key('b.example')]: two })), expected);
  assert.deepEqual(read('Bloons Player Pack 1', local({ [key('b.example')]: two, [key('a.example')]: one })), expected);
});

test('Brotato only takes character ids the game could write', () => {
  const zones = [{ max_difficulty_beaten: { difficulty_value: 5, wave_number: 20 }, max_endless_wave_beaten: { difficulty_value: 2, wave_number: 33 } }];
  const save = file('/userfs/user/save_v3_0.json', Buffer.from(JSON.stringify({ difficulties_unlocked: [
    { character_id: 'character_well_rounded', zones_difficulty_info: zones }, { character_id: 'character_Any sentence', zones_difficulty_info: zones },
  ] })));
  assert.deepEqual(read('Brotato', save), [
    { stat: 'wave', value: 20, cat: { character: 'Well-Rounded', danger: '5' } }, { stat: 'wave', value: 33, cat: { character: 'Well-Rounded', danger: '2' } },
  ]);
});

test('IndexedDB and Flash values still come out whole', () => {
  assert.deepEqual(decodeIdbValue({ root: ['ref', 0], nodes: [['array', 3, [['0', 'a'], ['1', ['bigint', '12']], ['2', ['ref', 1]]]], ['date', 1000]] }), ['a', 12n, new Date(1000)]);
  const list = bytes(9, u29(2 << 1 | 1), amfText('named'), 4, 7, 1, 4, 1, 4, 2);
  assert.deepEqual(readSol(solBytes('s', amfText('list'), list, 0)).data, { list: Object.assign([1, 2], { named: 7 }) });
});
