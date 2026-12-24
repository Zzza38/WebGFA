// Run with node --import tsx --test scripts/username-filter.test.mjs.
// Blocked words are written in ROT13 here, like in src/username-filter.ts, and the dodges are built from them.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'username-filter-'));
process.env.WEBGFA_DB = join(dir, 'test.db');
const { db } = await import('../src/database.ts');
const filter = await import('../src/username-filter.ts');
test.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

const rot13 = text => text.replace(/[a-z]/gi, c => {
  const base = c <= 'Z' ? 65 : 97;
  return String.fromCharCode((c.charCodeAt(0) - base + 13) % 26 + base);
});
const leet = { a: '4', e: '3', i: '1', o: '0', s: '5', t: '7', g: '9' };
const cyrillic = { a: 'а', e: 'е', o: 'о', i: 'і', c: 'с', p: 'р', x: 'х' };

/** Ways people write a word to get it past a filter. */
function dodges(word) {
  return [
    word, word.toUpperCase(), word[0].toUpperCase() + word.slice(1),
    [...word].join('_'), [...word].join('-'), [...word].join(' '), [...word].join('.'),
    [...word].map(c => leet[c] ?? c).join(''),
    [...word].map(c => c + c + c).join(''),
    [...word].map(c => 'aeiou'.includes(c) ? c + '\u0301' : c).join(''),
    [...word].map(c => cyrillic[c] ?? c).join(''),
    [...word].map(c => String.fromCharCode(c.charCodeAt(0) + 0xfee0)).join(''),
    'xX' + word + 'Xx', 'i_love_' + word, 'The' + word[0].toUpperCase() + word.slice(1) + '99',
  ];
}

test('severe slurs are blocked anywhere in a name, however they are written', () => {
  for (const word of ['avttre', 'snttbg', 'jrgonpx'].map(rot13)) {
    for (const name of [...dodges(word), 'abc' + word + 'xyz', word + word]) {
      assert.equal(filter.usernameAllowed(name), false, `should block a form of ${rot13(word)} (ROT13)`);
    }
  }
  // The plural and shortened forms are on the list too.
  for (const name of ['Avttnf', 'avtyrgf', 'avttnm'].map(rot13)) assert.equal(filter.usernameAllowed(name), false);
});

test('milder words are blocked only where they are clearly meant', () => {
  const blocked = ['shpx', 'shhhpx_lbh', 'ovt_nff', 'OvtNff', 'n_f_f', 'ovgpurf', 'fuvgUrnq', 'gur_qvpx', 'SHPXRE', 'f.u.v.g']
    .map(rot13).map(name => name.replace(/\./g, '_'));
  for (const name of blocked) assert.equal(filter.usernameAllowed(name), false, `should block ${rot13(name)} (ROT13)`);
});

test('innocent names pass (the Scunthorpe problem)', () => {
  const innocent = ['Scunthorpe', 'classic', 'Bassist', 'assassin', 'Cocktail', 'Hancock', 'Dickens', 'therapist', 'Grape',
    'Sussex', 'Essex', 'Sextant', 'Nigeria', 'Niger', 'spicy', 'Raccoon', 'Tycoon', 'Cocoon', 'Japan', 'Penistone', 'shiitake',
    'Matsushita', 'Cumberland', 'Analyst', 'Arsenal', 'Pakistan', 'Dykes_Engineer', 'Player90630', 'sammy', 'Glasses', 'Peacock',
    'Scrapbook', 'Title_Holder', 'Hitchcock', 'Kunal', 'Analise', 'Kayak', 'Butterfly'];
  for (const name of innocent) assert.equal(filter.usernameAllowed(name), true, `${name} should pass`);
});

test('game names that only look like slurs pass, and the slurs behind them stay blocked', () => {
  for (const name of ['CookieClicker', 'Clicker', 'ClickerKing', 'Kicker', 'Kickers', 'KickedOut', 'clicked_it', 'HellRider', 'Hell', 'Hello']) {
    assert.equal(filter.usernameAllowed(name), true, `${name} should pass`);
  }
  for (const name of ['urvy', 'x1xr', 'xvpxr'].map(rot13)) assert.equal(filter.usernameAllowed(name), false, `should block ${rot13(name)} (ROT13)`);
});

test('phrases that run together into a blocked word pass, and the word itself stays blocked', () => {
  for (const name of ['PushIt', 'SmashIt', 'CashItIn', 'CrashIt', 'CrushIt', 'TrashIt', 'WashIt', 'WishItWas', 'finishit', 'PunishIt', 'boss_hit', 'his_hits']) {
    assert.equal(filter.usernameAllowed(name), true, `${name} should pass`);
  }
  for (const name of ['fuvg', 'f_u_v_g', 'fu1g', 'Ovt_Fuvg', 'ohyyfuvg', 'ubefrfuvg', 'ubylfuvg', 'rngfuvg', 'qbtfuvg', 'guvf_fuvg', 'uvf_fuvg', 'vzfuvg',
    'zlfuvg', 'cvrprbsfuvg', 'KkfuvgKk'].map(rot13)) {
    assert.equal(filter.usernameAllowed(name), false, `should block ${rot13(name)} (ROT13)`);
  }
});

test('a blocked word that starts its own part of the name is blocked, even when it completes an allowed phrase', () => {
  for (const name of ['uv_fuvg', 'Uv_Fuvg', 'UvFuvg', 'UvFUVG', 'bu_uv_fuvg', 'qryuv_fuvg', 'ch_fuvg', 'ChFUVG', 'obf_fuvg', 'pen_fuvg', 'Gen-fuvg',
    'uv_fuvgf', 'uv_f_u_v_g', 'ch f u v g'].map(rot13)) {
    assert.equal(filter.usernameAllowed(name), false, `should block ${rot13(name)} (ROT13)`);
  }
  for (const name of ['push_it', 'Crash_It', 'Boss_Hit', 'this_hit', 'Big_Shiitake', 'Cookie_Clicker', 'I_Push_It']) {
    assert.equal(filter.usernameAllowed(name), true, `${name} should pass`);
  }
});

test('a very long name is refused without a long check, and an existing one can still be listed', () => {
  const started = performance.now();
  assert.equal(filter.usernameAllowed('c'.repeat(20_000) + 'x'), false);
  filter.blockedWord('c'.repeat(20_000) + 'x');
  assert.equal(filter.blockedWord('player_' + 'a_'.repeat(5000)), null);
  assert.ok(filter.blockedWord(rot13('ovt_shpx_') + 'a_'.repeat(5000)));
  assert.ok(performance.now() - started < 1000);
});

test('admins can add and remove blocked and allowed words', () => {
  assert.equal(filter.usernameAllowed('Bananaman'), true);
  const { blocked, allowed } = filter.filterLists();
  assert.deepEqual(filter.setFilterLists([...blocked, 'banana', '=x', ' '], [...allowed]), { rejected: ['=x'] });
  assert.equal(filter.usernameAllowed('Bananaman'), false);
  assert.equal(filter.usernameAllowed('B4N4N4'), false);
  filter.setFilterLists([...blocked, 'banana'], [...allowed, 'bananaman']);
  assert.equal(filter.usernameAllowed('Bananaman'), true, 'an allowed word wins');
  assert.equal(filter.usernameAllowed('Banana_Man'), true, 'however it is split up');
  assert.equal(filter.usernameAllowed('Bananas'), false, 'but only that word');
  filter.setFilterLists(blocked.filter(entry => entry !== rot13('=nff')), allowed);
  assert.equal(filter.usernameAllowed(rot13('ovt_nff')), true, 'a removed default no longer blocks');
  assert.equal(filter.filterLists().edited, true);
});

test('the message never names the word', () => {
  assert.equal(filter.NAME_NOT_ALLOWED, "That username isn't allowed. Pick another.");
});
