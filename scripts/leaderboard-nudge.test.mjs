// Run with node --test scripts/leaderboard-nudge.test.mjs.
// The guest score reporter on game pages: which failed reports it sends again.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../static/assets/js/leaderboard-nudge.js', import.meta.url), 'utf8');

/** Runs the script on a page with fake timers. Each answer is a status, or an Error for a lost connection. */
function page(answers, storage) {
  const timers = [];
  const sent = [];
  const cards = [];
  const localStorage = { get length() { return Object.keys(storage).length; }, key: i => Object.keys(storage)[i], getItem: key => storage[key] };
  const element = () => ({ setAttribute() {}, addEventListener() {}, append() {}, classList: { add() {}, remove() {} }, attachShadow: () => ({ querySelector: () => Object.defineProperty(element(), 'textContent', { set: text => cards.push(text) }) }) });
  vm.runInNewContext(source, {
    document: { currentScript: { dataset: { lbGame: 'Core%20Ball', lbBoard: 'core-ball', lbTitle: 'Core%20Ball', lbMode: 'save', lbReport: '1', lbKeys: encodeURIComponent('["level"]') } },
      hidden: false, body: element(), createElement: element },
    localStorage, sessionStorage: { getItem: () => null, setItem() {} }, navigator: { sendBeacon: (url, body) => sent.push(['beacon', body]) },
    fetch: async (url, options) => {
      sent.push(JSON.parse(options.body).storage.level);
      const answer = answers.shift() ?? 200;
      if (answer instanceof Error) throw answer;
      return { ok: answer < 300, status: answer, json: async () => ({ changed: true }) };
    },
    setTimeout: (run, ms) => timers.push([run, ms]), setInterval: (run, ms) => timers.push([run, ms]), requestAnimationFrame() {}, addEventListener() {}, Blob,
  });
  const [first, check] = [timers.find(([, ms]) => ms === 4_000)[0], timers.find(([, ms]) => ms === 20_000)[0]];
  const settle = async run => { run(); await new Promise(resolve => setImmediate(resolve)); };
  return { sent, cards, start: () => settle(first), check: () => settle(check) };
}

test('a report that came too soon or never arrived is sent again', async () => {
  for (const failure of [429, 503, new TypeError('Failed to fetch')]) {
    const storage = { level: '5' };
    const { sent, cards, start, check } = page([failure], storage);
    await start();
    await check();
    await check();
    assert.deepEqual(sent, ['5', '5'], String(failure));
    assert.deepEqual(cards, [], 'the first score that lands was already there before');
    storage.level = '6';
    await check();
    assert.deepEqual(sent, ['5', '5', '6']);
    assert.equal(cards.length, 1);
  }
});

test('a report the server refuses is not repeated until the score changes', async () => {
  for (const refusal of [400, 413]) {
    const storage = { level: '5' };
    const { sent, start, check } = page([refusal], storage);
    await start();
    await check();
    await check();
    assert.deepEqual(sent, ['5']);
    storage.level = '6';
    await check();
    assert.deepEqual(sent, ['5', '6']);
  }
});
