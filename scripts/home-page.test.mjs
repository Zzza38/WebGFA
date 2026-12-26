// node --test scripts/home-page.test.mjs (set CHROME to use an existing Chromium install)
// The home page, served from static/ with stubbed API answers.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { chromium } from 'playwright';

const base = 'https://site.test';
const root = resolve(import.meta.dirname, '../static');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png' };
const pause = ms => new Promise(done => setTimeout(done, ms));
let browser;
before(async () => { browser = await chromium.launch({ executablePath: process.env.CHROME || undefined }); });
after(() => browser?.close());

const catalog = names => Object.fromEntries(names.map((name, index) => [name, `/games/g${index}/`]));
const numbered = count => Array.from({ length: count }, (_, i) => `Title ${String(i).padStart(3, '0')}`);

/** A stand-in for the feed: 8 discoveries, then the grid in an order that changes with every play. */
function site(names, { tools = {} } = {}) {
  const games = catalog(names);
  const state = { games, tools, favorites: [], played: [], plays: 0, avoid: [], fail: () => undefined, player: 'player-a', user: 'alex', requests: [], modules: null };
  const item = (name, lane = 'wildcard') => ({ name, url: games[name], kind: 'Game', reason: 'Try something different', lane });
  const rank = i => Math.imul((i + 1) ^ (state.plays * 40503), 2654435761) >>> 0;
  state.feed = url => {
    const order = names.map((name, i) => [rank(i), name]).sort((a, b) => a[0] - b[0]).map(([, name]) => name);
    const discoveries = order.filter(name => !state.played.includes(name) && !state.favorites.includes(name)).slice(0, 8);
    const grid = order.filter(name => !discoveries.includes(name) && !state.favorites.includes(name)).map(name => item(name));
    const [offset, limit] = [Number(url.searchParams.get('offset') ?? 0), Number(url.searchParams.get('limit') ?? 9999)];
    const parts = url.searchParams.get('parts');
    if (parts === 'grid') return { grid: grid.slice(offset, offset + limit), gridTotal: grid.length };
    const top = { favorites: state.favorites.map(name => item(name, 'favorite')), discoveries: discoveries.map(name => item(name)), played: state.played,
      search: discoveries.slice(0, 5).map(name => ({ ...item(name), group: 'discovery' })) };
    return parts === 'resume' ? { ...top, grid: [] } : { ...top, grid: grid.slice(offset, offset + limit), gridTotal: grid.length };
  };
  return state;
}

async function visitor(t, state, options = {}) {
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, serviceWorkers: 'block', ...options });
  t.after(() => context.close());
  context.setDefaultTimeout(8000);
  await context.addInitScript(() => { window.open = () => null; window.config = { email: { enabled: true }, defaultColors: {} }; });
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) return route.abort();
    state.requests.push(url.pathname + url.search);
    const answer = await state.fail(url, route.request());
    if (answer === 'abort') return route.abort();
    if (answer) return route.fulfill(answer);
    switch (url.pathname) {
    case '/api/recommendations': return route.fulfill({ json: state.feed(url) });
    case '/api/getGames': return route.fulfill({ json: { base: state.games } });
    case '/api/getTools': return route.fulfill({ json: { base: state.tools } });
    case '/api/getPopGames': return route.fulfill({ json: Object.fromEntries(Object.keys(state.games).map(name => [name, { allTime: 9, monthly: 5, weekly: 2, playtimeMs: 0 }])) });
    case '/api/artwork': return route.fulfill({ json: { game: {}, tool: {} } });
    case '/login': return route.fulfill({ contentType: 'text/html', body: '<h1>Log in</h1>' });
    }
    if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 204, body: '' });
    const file = join(root, decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));
    if (!existsSync(file)) return route.fulfill({ status: 404, body: '' });
    let body = readFileSync(file);
    if (url.pathname === '/') {
      body = body.toString().replace('<head>', `<head><meta name="webgfa-player" content="${state.player}"><meta name="webgfa-user" content="${state.user}">`)
        .replace('</body>', state.user === 'guest' ? '<script src="/assets/js/account-nudge.js"></script></body>' : '</body>');
    }
    return route.fulfill({ contentType: types[extname(file)] ?? 'application/octet-stream', body });
  });
  const page = await context.newPage();
  page.errors = [];
  page.on('pageerror', error => page.errors.push(error.message));
  return page;
}
const ready = page => page.waitForSelector('.home-title.art-ready');
async function home(t, state, options) {
  const page = await visitor(t, state, options);
  await page.goto(base + '/');
  await ready(page);
  return page;
}
async function reload(page) {
  await page.reload();
  await ready(page);
}
const feedNames = page => page.evaluate(() => [...document.querySelectorAll('#feed-panel .feed-card')].map(card => card.dataset.name));
const cards = page => page.locator('#personal-grid .feed-card').count();
/** Scrolls the way a person does. It never presses "More games". */
async function scrollToEnd(page, selector = '#feed-scroll') {
  let last = -1;
  for (let same = 0; same < 6;) {
    const height = await page.evaluate(async selector => {
      const box = document.querySelector(selector);
      box.scrollTop = box.scrollHeight;
      // The page hears about the scroll while the next frames are drawn.
      for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
      return box.scrollHeight;
    }, selector);
    same = height === last ? same + 1 : 0;
    last = height;
    await pause(60);
  }
}
const recommendations = state => state.requests.filter(url => url.startsWith('/api/recommendations?'));

test('every game can be reached after coming back, with or without a play', async t => {
  const names = numbered(900);
  for (const [play, seen] of [[true, 0], [false, 600], [false, 892]]) {
    const state = site(names);
    const page = await home(t, state);
    if (!play) {
      while (await cards(page) < seen) {
        await page.evaluate(() => { const box = document.querySelector('#feed-scroll'); box.scrollTop = box.scrollHeight; });
        await pause(50);
      }
      await page.evaluate(() => { document.querySelector('#feed-scroll').scrollTop = 0; });
      await pause(300);
    } else {
      state.plays++;
      state.favorites = [names[7]];
      state.played = [names[7]];
    }
    await reload(page);
    await scrollToEnd(page);
    const shown = await feedNames(page);
    assert.deepEqual(names.filter(name => !shown.includes(name)), [], `play: ${play}, cards seen: ${seen}`);
    assert.equal(new Set(shown).size, shown.length, 'no game twice');
    assert.equal(await page.locator('#more-feed').isHidden(), true);
  }
});

test('a discovery that was played moves to Favorites next to the ones already there', async t => {
  const names = numbered(60);
  const state = site(names);
  state.favorites = [names[3]];
  const page = await home(t, state);
  const discovery = await page.locator('#discovery-list .feed-card').first().getAttribute('data-name');
  state.favorites = [discovery, names[3]];
  state.played = [discovery, names[3]];
  await reload(page);
  assert.deepEqual(await page.locator('#favorites-list .feed-card').evaluateAll(list => list.map(card => card.dataset.name)), [names[3], discovery]);
});

test('a first visit asks for the feed once, and again only when that failed', async t => {
  const state = site(numbered(60));
  await home(t, state);
  assert.equal(recommendations(state).length, 1);

  const shaky = site(numbered(60));
  let failed = false;
  shaky.fail = url => url.pathname === '/api/recommendations' && !failed && (failed = true) ? { status: 502, body: '' } : undefined;
  const page = await home(t, shaky);
  assert.equal(await page.locator('#feed-status').textContent(), '');
  assert.equal(await cards(page), 36);
  await page.click('#refresh-feed');
  await page.waitForFunction(() => !document.querySelector('#refresh-feed').disabled);
  const seeds = recommendations(shaky).map(url => new URLSearchParams(url.split('?')[1]).get('seed'));
  assert.equal(seeds.length, 3);
  assert.equal(seeds[0], seeds[1]);
  assert.notEqual(seeds[1], seeds[2]);
});

test('one failed catalog load does not empty the next visit', async t => {
  const catalogs = url => ['/api/getGames', '/assets/json/public-catalog.json'].includes(url.pathname) ? { status: 502, body: '' } : undefined;
  const state = site(numbered(600));
  state.fail = catalogs;
  const page = await home(t, state);
  assert.equal(await cards(page), 0);
  await pause(300);
  assert.equal(recommendations(state).length, 1, 'no more pages of games it cannot show');
  state.fail = () => undefined;
  await reload(page);
  assert.equal(await cards(page), 36);
  assert.equal(await page.locator('#discovery-list .feed-card').count(), 8);

  // A good copy survives a failed load, too.
  const before = await feedNames(page);
  state.fail = catalogs;
  await reload(page);
  state.fail = () => undefined;
  state.plays++;
  await reload(page);
  assert.deepEqual(await feedNames(page), before);
});

test('coming back builds only the cards it takes to reach the same place', async t => {
  const page = await home(t, site(numbered(600)));
  const place = () => page.evaluate(() => {
    const box = document.querySelector('#feed-scroll');
    const top = box.getBoundingClientRect().top;
    return [box.scrollTop, [...document.querySelectorAll('#personal-grid .feed-card')].find(card => card.getBoundingClientRect().bottom > top)?.dataset.name];
  });
  const go = async y => { await page.evaluate(y => { document.querySelector('#feed-scroll').scrollTop = y; }, y); await pause(300); };
  await scrollToEnd(page);
  await pause(300);
  const [end, all] = [await place(), await cards(page)];
  await reload(page);
  assert.deepEqual(await place(), end);
  assert.equal(await cards(page), all);

  await go(5000);
  const middle = await place();
  await reload(page);
  assert.deepEqual(await place(), middle);
  assert.ok(await cards(page) < 200, `${await cards(page)} cards`);

  await go(0);
  await reload(page);
  assert.equal(await cards(page), 36);
});

test('Refresh starts the new picks at the top, and a failed one changes nothing', async t => {
  const state = site(numbered(400));
  const page = await home(t, state);
  const position = () => page.evaluate(() => [document.querySelector('#feed-scroll').scrollTop, document.querySelector('#discovery-list').scrollLeft]);
  const start = await position();
  await page.evaluate(() => { document.querySelector('#discovery-list').scrollLeft = 300; });
  for (let i = 0; i < 4; i++) { await page.evaluate(() => { document.querySelector('#feed-scroll').scrollTop += 2000; }); await pause(100); }
  const [before, shown] = [await position(), await cards(page)];
  assert.ok(before[0] > 3000 && before[1] > 200);
  const refresh = async () => {
    await page.evaluate(() => document.querySelector('#refresh-feed').click());
    await page.waitForFunction(() => !document.querySelector('#refresh-feed').disabled);
    await pause(200);
  };
  state.fail = url => url.pathname === '/api/recommendations' ? { status: 502, body: '' } : undefined;
  await refresh();
  assert.match(await page.locator('#feed-status').textContent(), /couldn’t update/);
  assert.deepEqual([await position(), await cards(page)], [before, shown]);
  state.fail = () => undefined;
  state.plays++;
  await refresh();
  assert.deepEqual(await position(), start);
  assert.equal(await cards(page), 36);
});

test('feeds saved under old guest ids are cleared after an hour', async t => {
  const state = site(numbered(60));
  const page = await visitor(t, state);
  await page.goto(base + '/login');
  await page.evaluate(() => {
    const save = (name, minutes) => {
      localStorage.setItem('webgfa-feed-v2-' + name, JSON.stringify({ lastSeen: Date.now() - minutes * 60_000 }));
      localStorage.setItem(`webgfa-feed-v2-${name}-cards`, '{}');
    };
    save('old-guest', 90);
    save('other-account', 10);
    localStorage.setItem('webgfa-feed-v2-orphan-cards', '{}');
    localStorage.setItem('webgfa-feed-v2-broken', '{');
    localStorage.setItem('some-game-save', '1');
  });
  await page.goto(base + '/');
  await ready(page);
  assert.deepEqual((await page.evaluate(() => Object.keys(localStorage))).filter(name => /feed|save/.test(name)).sort(), [
    'some-game-save', 'webgfa-feed-v2-other-account', 'webgfa-feed-v2-other-account-cards', 'webgfa-feed-v2-player-a', 'webgfa-feed-v2-player-a-cards']);
});

test('the stats box goes away with its game and stays at the pointer while the page scrolls', async t => {
  const page = await home(t, site(numbered(300)), { viewport: { width: 1200, height: 600 } });
  const shown = () => page.evaluate(() => { const rect = document.querySelector('#gameStats').getBoundingClientRect(); return rect.height ? [Math.round(rect.left), Math.round(rect.top)] : null; });
  await page.fill('#searchG', 'title');
  await page.evaluate(() => { window.scrollTo(0, 100); document.activeElement.blur(); });
  const tile = await page.locator('#game-links .game-tile').nth(1).boundingBox();
  const [x, y] = [Math.round(tile.x + 40), Math.round(tile.y + 80)];
  await page.mouse.move(x, y);
  await page.mouse.move(x, y + 1);
  assert.deepEqual(await shown(), [x + 14, y + 15]);
  await page.evaluate(() => window.scrollBy(0, 40));
  assert.deepEqual(await shown(), [x + 14, y + 15]);
  await page.keyboard.press('/');
  await page.keyboard.type('zzzz');
  assert.equal(await shown(), null);
});

test('search finds names typed without their punctuation, and adds nothing to short searches', async t => {
  const names = ["Papa's Freezeria", "Papa's Pizzeria", 'Spider-Man', '1v1.LOL', 'Retro Bowl', "Five Nights at Freddy's", 'Pokémon Red', 'The Attic', 'Eat It', 'What?', '**Mario** HACKED'];
  const page = await home(t, site(names, { tools: { "Zion's Notes": '/tools/notes/' } }));
  const search = async text => {
    await page.fill('#searchG', text);
    return page.locator('#game-links .game-tile').evaluateAll(list => list.map(tile => tile.dataset.name));
  };
  for (const text of ["papa's", 'papa’s', 'papas']) assert.deepEqual(await search(text), ["Papa's Freezeria", "Papa's Pizzeria"], text);
  for (const [text, name] of [['papas freezeria', "Papa's Freezeria"], ['spiderman', 'Spider-Man'], ['1v1 lol', '1v1.LOL'], ['retro  bowl', 'Retro Bowl'],
    ['five nights at freddys', "Five Nights at Freddy's"], ['pokemon', 'Pokémon Red'], ['a’s f', "Papa's Freezeria"], ['?', 'What?'], ['mario hacked', '**Mario** HACKED']]) {
    assert.deepEqual(await search(text), [name], text);
  }
  assert.deepEqual(await search('eat'), ['Eat It']);
  for (const text of ['zzzz', '!!!!', '-----']) assert.deepEqual(await search(text), [], text);
  assert.equal(await page.locator('#games-empty').textContent(), 'No gаmеs match "-----". Try the request form below.');
  await search('zions');
  assert.equal(await page.locator('#tool-links .game-tile').count(), 1);
});

test('a broad search shows its results in pages and keeps its place', async t => {
  const state = site(numbered(400));
  const page = await home(t, state);
  const tiles = () => page.locator('#game-links .game-tile').count();
  await page.fill('#searchG', 't');
  assert.equal(await tiles(), 60);
  assert.equal(await page.locator('#games-count').textContent(), '400 of 400');
  await scrollToEnd(page, '#catalog-scroll');
  assert.equal(await tiles(), 400);
  assert.deepEqual(await page.locator('#game-links .game-tile').evaluateAll(list => list.map(tile => tile.dataset.name)), numbered(400));

  await page.evaluate(() => { document.querySelector('#catalog-scroll').scrollTop = 6000; });
  await pause(300);
  await reload(page);
  assert.equal(await page.evaluate(() => document.querySelector('#catalog-scroll').scrollTop), 6000);
  const [count, saved] = [await tiles(), await page.inputValue('#searchG')];
  assert.equal(saved, 't');
  assert.ok(count > 120 && count < 400, `${count} tiles`);

  await page.fill('#searchG', 'ti');
  assert.equal(await tiles(), 60);
  assert.equal(await page.evaluate(() => document.querySelector('#catalog-scroll').scrollTop), 0);

  // The same text typed again after clearing is a new search, too.
  await scrollToEnd(page, '#catalog-scroll');
  await page.press('#searchG', 'Escape');
  await page.fill('#searchG', 'ti');
  assert.equal(await tiles(), 60);
  assert.equal(await page.evaluate(() => document.querySelector('#catalog-scroll').scrollTop), 0);
});

test('plays that arrive late keep the results that are already on the page', async t => {
  const state = site(numbered(300));
  let answer;
  const waiting = new Promise(done => { answer = done; });
  state.fail = async url => { if (url.pathname === '/api/getPopGames') await waiting; };
  const page = await visitor(t, state);
  await page.goto(base + '/');
  await page.fill('#searchG', 'title');
  await page.waitForSelector('#game-links .game-tile');
  await scrollToEnd(page, '#catalog-scroll');
  await page.evaluate(() => { document.querySelector('#catalog-scroll').scrollTop = 4000; });
  answer();
  await page.waitForFunction(() => /^5 plays/.test(document.querySelector('#game-links .tile-meta').textContent));
  assert.equal(await page.locator('#game-links .game-tile').count(), 300);
  assert.equal(await page.evaluate(() => document.querySelector('#catalog-scroll').scrollTop), 4000);
});

test('search says when the game list is loading or failed', async t => {
  const state = site(['Mario Kart']);
  let answer;
  const waiting = new Promise(done => { answer = done; });
  state.fail = async url => { if (url.pathname === '/api/getGames') await waiting; };
  const page = await visitor(t, state);
  const empty = page.locator('#games-empty');
  await page.goto(base + '/');
  await page.fill('#searchG', 'mario');
  assert.equal(await empty.textContent(), 'Loading gаmеs…');
  answer();
  await page.waitForSelector('#game-links .game-tile');
  assert.equal(await empty.isHidden(), true);
  await page.fill('#searchG', 'zelda');
  assert.match(await empty.textContent(), /^No gаmеs match "zelda"/);

  state.fail = url => ['/api/getGames', '/assets/json/public-catalog.json'].includes(url.pathname) ? 'abort' : undefined;
  const other = await home(t, state);
  await other.fill('#searchG', 'mario');
  assert.equal(await other.locator('#games-empty').textContent(), "Gаmеs couldn't load. Reload to try again.");
});

test('the end of a list is clear of the fade at its bottom edge', async t => {
  for (const viewport of [{ width: 1200, height: 900 }, { width: 390, height: 800 }]) {
    const page = await home(t, site(numbered(90)), { viewport });
    // 28 pixels, but a list scrolls to a whole pixel, which can take up to one off.
    const gap = selector => page.evaluate(selector => {
      const box = document.querySelector(selector);
      const last = [...box.querySelectorAll('.game-tile')].at(-1);
      return Math.round(box.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom);
    }, selector);
    await scrollToEnd(page);
    assert.ok(await gap('#feed-scroll') >= 27);
    await page.fill('#searchG', 'title');
    await scrollToEnd(page, '#catalog-scroll');
    assert.ok(await gap('#catalog-scroll') >= 27);
    await page.fill('#searchG', 'title 001');
    assert.ok(await gap('#catalog-scroll') >= 27);
  }
});

test('a search suggestion opens in a browser that does not focus pressed links', async t => {
  const page = await home(t, site(numbered(60)));
  // What Safari does: pressing a link takes the focus away from the search box and gives it to nothing.
  await page.evaluate(() => {
    window.clicks = 0;
    document.addEventListener('click', event => { if (event.target.closest('#search-picks a')) { window.clicks++; event.preventDefault(); } });
    document.addEventListener('mousedown', event => {
      if (event.defaultPrevented || !event.target.closest('a')) return;
      event.preventDefault();
      document.activeElement.blur();
    });
  });
  await page.focus('#searchG');
  await page.locator('#search-picks a').first().click({ delay: 80 });
  assert.equal(await page.evaluate(() => window.clicks), 1);
  await page.locator('.home-title').click();
  await page.evaluate(() => document.activeElement.blur());
  await page.waitForSelector('#search-picks', { state: 'hidden' });
});

test('logging out says so when it fails and works with Caps Lock on', async t => {
  const state = site(numbered(60));
  const page = await home(t, state);
  const press = key => page.evaluate(key => document.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey: true, shiftKey: true, bubbles: true })), key);
  await page.evaluate(() => localStorage.setItem('loggedIn', '1'));
  await page.fill('#searchG', 'title');
  for (const answer of [{ status: 502, body: '' }, 'abort']) {
    state.fail = url => url.pathname === '/api/logout' ? answer : undefined;
    await page.evaluate(() => { document.querySelector('#logout-status').textContent = ''; });
    await press('L');
    await page.waitForFunction(() => document.querySelector('#logout-status').textContent);
    assert.equal(await page.locator('#logout-status').isVisible(), true);
    assert.equal(page.url(), base + '/');
    assert.equal(await page.evaluate(() => localStorage.getItem('loggedIn')), '1');
  }
  assert.deepEqual(page.errors, []);
  state.fail = url => url.pathname === '/api/logout' ? { status: 200, body: '' } : undefined;
  await press('l');
  await page.waitForURL(base + '/login');
  assert.equal(await page.evaluate(() => localStorage.getItem('loggedIn')), null);
});

test('the display filter covers labels inside new elements and capital plurals', async t => {
  const page = await home(t, site(numbered(60)));
  const plain = await page.evaluate(() => [...document.querySelectorAll('[title], [aria-label], [alt], [placeholder]')]
    .flatMap(element => ['title', 'aria-label', 'alt', 'placeholder'].map(name => element.getAttribute(name)))
    .filter(text => /\b(games?|webgfa)\b/i.test(text ?? '')));
  assert.deepEqual(plain, []);
  assert.deepEqual(await page.evaluate(() => ['GAME', 'GAMES', 'Game', 'Games', 'games', 'WEBGFA'].map(WebGFA.filterSafe)), ['GАMЕ', 'GАMЕS', 'Gаmе', 'Gаmеs', 'gаmеs', 'WЕBGFА']);
  const [code, nested] = await page.evaluate(() => {
    const fragment = document.createRange().createContextualFragment('<div><p><b title="a game">games</b></p><code title="a game">game</code></div>');
    WebGFA.filterDisplayText(fragment);
    return [fragment.querySelector('code').outerHTML, fragment.querySelector('b').outerHTML];
  });
  assert.equal(code, '<code title="a game">game</code>');
  assert.equal(nested, '<b title="a gаmе">gаmеs</b>');
});

test('the sign-up popup closes from the backdrop only', async t => {
  const state = site(numbered(60));
  state.user = 'guest';
  const page = await home(t, state);
  const dialog = page.locator('dialog.signup-modal');
  const isOpen = () => dialog.evaluate(element => element.open);
  assert.equal(await isOpen(), true);
  await pause(400);
  const box = await dialog.boundingBox();
  await page.mouse.click(box.x + 8, box.y + box.height / 2);
  assert.equal(await isOpen(), true, 'its own edge');
  await page.fill('#signup-username', 'some-player');
  const field = await page.locator('#signup-username').boundingBox();
  await page.mouse.move(field.x + 60, field.y + field.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x - 60, field.y + field.height / 2, { steps: 4 });
  await page.mouse.up();
  assert.equal(await isOpen(), true, 'a selection that ends outside');
  await page.mouse.click(box.x - 60, box.y + 20);
  assert.equal(await isOpen(), false, 'the backdrop');
  for (const close of [() => page.keyboard.press('Escape'), () => page.click('.signup-modal__close'), () => page.click('.signup-modal__later')]) {
    await dialog.evaluate(element => element.showModal());
    await close();
    assert.equal(await isOpen(), false);
  }
});

test('a pasted sign-up code keeps all six digits', async t => {
  const state = site(numbered(60));
  state.user = 'guest';
  const codes = [];
  state.fail = (url, request) => {
    if (url.pathname === '/api/quick-signup') return { status: 200, body: '' };
    if (url.pathname !== '/api/verify-signup') return;
    codes.push(request.postDataJSON().code);
    return { status: 400, body: 'Wrong code' };
  };
  const page = await home(t, state);
  await page.fill('#signup-username', 'some-player');
  await page.fill('#signup-email', 'player@school.test');
  await page.fill('#signup-password', 'secret1');
  await page.click('.signup-modal [data-step="form"] [type="submit"]');
  await page.waitForSelector('#signup-code');
  for (const text of ['123456', ' 123456', '123 456', '1234567']) {
    await page.fill('#signup-code', '');
    const sent = codes.length;
    // insertText goes through maxlength the way a paste does.
    await page.keyboard.insertText(text);
    await page.waitForFunction(() => document.querySelector('.signup-modal [data-step="code"] .signup-modal__error').textContent && !document.querySelector('.signup-modal [data-step="code"] [type="submit"]').disabled);
    assert.equal(codes.length, sent + 1, JSON.stringify(text));
    assert.equal(codes.at(-1), '123456');
  }
});

test("the page's modules load without waiting for main.js", async t => {
  const state = site(numbered(60));
  let release;
  const held = new Promise(done => { release = done; });
  state.fail = async url => { if (url.pathname === '/main.js') await held; };
  const page = await visitor(t, state);
  await page.goto(base + '/', { waitUntil: 'commit' });
  for (let i = 0; i < 40 && !state.requests.includes('/assets/js/offline-catalog.js'); i++) await pause(50);
  assert.ok(state.requests.includes('/home-feed.js') && state.requests.includes('/assets/js/offline-catalog.js'));
  release();
  await ready(page);
  for (const name of ['/home-feed.js', '/assets/js/offline-catalog.js']) assert.equal(state.requests.filter(url => url === name).length, 1, name);
});
