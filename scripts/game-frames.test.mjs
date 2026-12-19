// node --import tsx --test scripts/game-frames.test.mjs (set CHROME to use an existing Chromium install)
// Game pages that show their game in an iframe keep that frame in a shadow root, so a style added to the page
// from outside (a school filter extension hiding every iframe, say) can't hide or resize the game.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test, before, after } from 'node:test';
import { chromium } from 'playwright';

import { readGameFile } from './games.mjs';

const site = 'https://games.test';
// Game files aren't in Git: a local edit in static/games is read first, then the published copy.
const file = path => path.startsWith('/games/') ? readGameFile(path.slice('/games/'.length), null)
  : readFile(new URL('../static' + path, import.meta.url));
const hostile = 'iframe, frame { display: none !important; width: 10px !important; height: 10px !important; border: 5px solid red !important; }';
let browser;
before(async () => { browser = await chromium.launch({ executablePath: process.env.CHROME || undefined }); });
after(() => browser?.close());

// Serves the page itself and its stylesheets from the checkout. Everything else is a blank page or an empty file.
async function open(t, path, extra = {}) {
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
  t.after(() => page.close());
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== site) return route.abort();
    if (extra[url.pathname]) return route.fulfill(extra[url.pathname]);
    if (url.pathname === new URL(site + path).pathname) return route.fulfill({ contentType: 'text/html', body: await file(decodeURIComponent(url.pathname)) });
    if (url.pathname.endsWith('.css')) return route.fulfill({ contentType: 'text/css', body: await file(url.pathname).catch(() => '') });
    if (url.pathname.endsWith('.js')) return route.fulfill({ contentType: 'text/javascript', body: '' });
    if (url.pathname.startsWith('/api/')) return route.fulfill({ json: {} });
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>game</title><button>Play</button>' });
  });
  await page.goto(site + path);
  return page;
}
// The frame's place on the page, its border, and whether the page's own query can see it.
const measure = frame => frame.evaluate(el => {
  const { x, y, width, height } = el.getBoundingClientRect();
  return { box: [x, y, width, height].map(Math.round), border: getComputedStyle(el).borderTopWidth,
    shadow: el.getRootNode() instanceof ShadowRoot, seen: document.querySelectorAll('iframe').length };
});
async function check(page, expected, selector = 'iframe') {
  const frame = page.locator(selector);
  assert.equal(await frame.count(), 1);
  assert.deepEqual(await measure(frame), { ...expected, shadow: true, seen: 0 });
  await page.addStyleTag({ content: hostile });
  assert.equal(await frame.isVisible(), true, 'a rule that hides every iframe does not hide it');
  assert.deepEqual(await measure(frame), { ...expected, shadow: true, seen: 0 }, 'nor resize it');
}

const whole = { box: [0, 0, 1000, 700], border: '0px' };
for (const [path, expected, child] of [
  ['/games/cluster-rush/index.html', whole, '/games/cluster-rush/game.html'],
  ['/games/krillion/index.html', whole, '/games/krillion/play/'],
  ['/games/unkrillion/index.html', whole, '/games/unkrillion/play/'],
  ['/games/paperminecraft/index.html', whole],
  ['/games/smash-karts/index.html', whole],
  ['/games/two-ball-3d/index.html', whole, '/games/two-ball-3d/files/games/other/TwoBall3D/index.html'],
  ['/starter code/iframe.html', whole],
  // These three keep what they had: the browser's default inset border, and the body's margin around them.
  ['/games/vex8/frame.html', { box: [8, 8, 988, 688], border: '2px' }, '/games/vex8/index.html'],
  ['/games/WheelieBike/frame.html', { box: [8, 8, 988, 688], border: '2px' }, '/games/WheelieBike/index.html'],
  ['/games/tunnelrush/2/frame.html', { box: [8, 8, 984, 720], border: '0px' }, '/games/tunnelrush/2/index.html'],
]) {
  test(`${path} keeps its game frame in a shadow root`, async t => {
    const page = await open(t, path, { '/games/smash-karts/index.html': {
      // The page greets with an alert, which would hold up the test.
      contentType: 'text/html', body: String(await file('/games/smash-karts/index.html')).replace(/<script>\s*alert\([^<]*<\/script>/, ''),
    } });
    await check(page, expected);
    if (child) await page.waitForFunction(url => [...document.querySelectorAll('*')].some(el => el.shadowRoot?.querySelector('iframe')?.contentWindow.location.href === url), site + child);
  });
}

test('the 99v game loader sends the chosen game to its wrapped frame', async t => {
  const games = [{ id: 187, name: 'Emulated', url: 'c', sys: 'nes', g: 'rom', mame: 0 }, { id: 9, name: 'Unity', url: 'u', g: 'build' }];
  for (const [id, title, address] of [[187, 'Emulated', '/games/99v-games/emu/c.html?sys=nes&g=rom&id=187&mc=0'], [9, 'Unity', '/games/99v-games/unity/u.html?g=build']]) {
    const page = await open(t, '/games/99v-games/go.html?id=' + id, { '/games/99v-games/json/gs.json': { json: games } });
    await page.waitForFunction(title => document.title === title, title);
    const frame = page.locator('#frame');
    await page.waitForFunction(url => document.getElementById('frame-host').shadowRoot.getElementById('frame').contentWindow.location.href === url, site + address);
    await page.frameLocator('#frame').getByText('Play').waitFor();
    await check(page, whole, '#frame');
    assert.equal(await frame.getAttribute('src'), address.slice('/games/99v-games/'.length));
  }
});

test('the Roblox proxy test opens in its wrapped frame', async t => {
  const page = await open(t, '/games/roblox/index.html', {
    '/api/get-user': { json: { user: 'Admin' } },
    '/api/admin-get-user-details': { json: { permissions: 'admin' } },
  });
  await page.getByRole('button', { name: /Play through WebGFA/ }).click();
  await page.frameLocator('#roblox-proxy-frame').getByText('Play').waitFor();
  assert.equal(new URL(page.frames().at(-1).url()).pathname, '/games/roblox/play/www.roblox.com/');
  const frame = page.locator('#roblox-proxy-frame');
  const panel = await page.locator('#roblox-proxy').evaluate(el => Math.round(el.getBoundingClientRect().width));
  const before = await measure(frame);
  // Full width of its panel with the border inside it, and at least 72% of the window tall.
  assert.deepEqual([before.box[2], before.border, before.shadow, before.seen], [panel, '1px', true, 0]);
  assert.ok(before.box[3] >= 504, `tall enough (${before.box[3]}px)`);
  await page.addStyleTag({ content: hostile });
  assert.equal(await frame.isVisible(), true);
  const after = await measure(frame);
  // The page is still scrolling the panel into view, so only the size is compared.
  assert.deepEqual([after.box.slice(2), after.border], [before.box.slice(2), before.border]);
});

test('the Yohoho promo frame is wrapped and the game still finds it', async t => {
  const page = await open(t, '/games/yohoho/index.html');
  const frame = page.locator('#cp-iframe');
  assert.equal(await frame.count(), 1);
  assert.deepEqual(await frame.evaluate(el => [el.getRootNode() instanceof ShadowRoot, getComputedStyle(el).borderTopWidth,
    getComputedStyle(el).borderTopLeftRadius, el.width, el.height, document.getElementById('cp-iframe')]), [true, '0px', '16px', '267', '120', null]);
  // The two places the game's script reaches for the frame: adding to its address, and swapping in a fresh copy.
  const script = String(await file('/games/yohoho/yohoho.js'));
  // The lookup also accepts a copy of the page from before the frame was wrapped.
  const lookup = '((document.getElementById("cp-iframe-host")||{}).shadowRoot||document).getElementById("cp-iframe")';
  assert.equal(script.split(lookup).length - 1, 2);
  assert.equal(script.split('getElementById("cp-iframe")').length - 1, 2, 'no lookup is left that only asks the document');
  assert.deepEqual(await page.evaluate(lookup => {
    const find = new Function('return ' + lookup);
    find().src += '&cg=1';
    const e = find();
    e.parentNode.replaceChild(e.cloneNode(), e);
    const fresh = document.getElementById('cp-iframe-host').shadowRoot.querySelectorAll('iframe');
    return [fresh.length, fresh[0] !== e, fresh[0].getAttribute('src').endsWith('&cg=1')];
  }, lookup), [1, true, true]);
});

// Frames that can't go in a shadow root (they belong to code saved along with the game) may not appear before
// the page has settled: WebGFA.frames.whenIdle and hold in panic-key.js.
const heldSnippet = '<script>/* This frame can\'t go in a shadow root, so it waits in the template until the page has settled, or until a script asks for it by id (WebGFA.frames.hold in panic-key.js). */(function (held) { var frames = window.WebGFA && WebGFA.frames; if (frames && frames.hold) frames.hold(held); else held.parentNode.replaceChild(held.content, held); document.currentScript.remove(); })(document.currentScript.previousElementSibling);</script>';
for (const [path, frames, held] of [
  ['/games/dadish/index.html', 1, 0],
  ['/games/recovered-gn/manual-597/index.html', 1, 0],
  ['/games/standalone/suika-game/index.html', 3, 3],
  ['/games/downloaded/517/index.html', 1, 1],
  ['/games/downloaded/692/index.html', 1, 1],
  ['/games/downloaded/813/index.html', 1, 1],
  ['/games/recovered-lfg/646/index.html', 1, 1],
  ['/games/recovered-lfg/648/index.html', 1, 1],
  ['/games/recovered-lfg/835/index.html', 1, 1],
]) {
  test(`${path} makes its leftover frames only after the page has settled`, async t => {
    const source = String(await file(path));
    assert.equal(source.split(heldSnippet).length - 1, held, 'each held frame is followed by the release script');
    assert.equal(source.split('<template data-held-frame><iframe').length - 1, held);
    // The page as the server sends it: the panic key script, which holds the gate, first in <head>.
    const served = source.replace(/<head\b[^>]*>/i, opening => opening + '<script src="/assets/js/panic-key.js"></script>');
    assert.notEqual(served, source);
    const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    t.after(() => page.close());
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== site) return route.abort();
      if (url.pathname === new URL(site + path).pathname) return route.fulfill({ contentType: 'text/html', body: served });
      if (url.pathname === '/assets/js/panic-key.js') return route.fulfill({ contentType: 'text/javascript', body: await readFile(new URL('../static/assets/js/panic-key.js', import.meta.url)) });
      if (url.pathname.endsWith('.js')) return route.fulfill({ contentType: 'text/javascript', body: '' });
      if (url.pathname.endsWith('.css')) return route.fulfill({ contentType: 'text/css', body: '' });
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>frame</title>' });
    });
    // Every iframe the page gets, and whether the gate was open when it arrived.
    await page.addInitScript(() => {
      window.arrivals = [];
      new MutationObserver(records => {
        for (const record of records) for (const node of record.addedNodes) {
          if (node.nodeType !== 1) continue;
          for (const frame of node.localName === 'iframe' ? [node] : node.querySelectorAll('iframe')) {
            window.arrivals.push(Boolean(window.WebGFA?.frames?.isIdle()));
          }
        }
      }).observe(document, { childList: true, subtree: true });
    });
    await page.goto(site + path, { waitUntil: 'commit' });
    await page.waitForFunction(() => window.WebGFA?.frames?.isIdle(), null, { polling: 50 });
    await page.waitForFunction(count => window.arrivals.length >= count, frames, { polling: 50 });
    const { arrivals, templates, own } = await page.evaluate(() => ({ arrivals: window.arrivals,
      templates: document.querySelectorAll('template[data-held-frame]').length, own: Object.hasOwn(document, 'getElementById') }));
    assert.deepEqual(arrivals, Array(frames).fill(true), 'no frame arrived before the gate opened');
    assert.equal(templates, 0, 'every held frame was put in place');
    assert.equal(own, false, 'the document has its own lookup back');
  });
}

test('Dadish 3D\'s ad kit starts its scripts only after the page has settled', async t => {
  // The kit's one script loader. The scripts it loads (the ad SDKs) are what make frames in the game's page.
  const core = String(await file('/games/bundle-files/aa9a5834ff760ae323ec/games/dadish3d/scripts/baeb385ae52d1fe15574a1f68cfa8d3a444a190a/poki-sdk-core-.js'));
  const [, loader] = core.match(/const b = (function\(e, t\) \{[\s\S]*?\n {8}\});/);
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route('**/*', async route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/assets/js/panic-key.js') return route.fulfill({ contentType: 'text/javascript', body: await readFile(new URL('../static/assets/js/panic-key.js', import.meta.url)) });
    if (pathname.endsWith('.js')) return route.fulfill({ contentType: 'text/javascript', body: 'window.adScriptRan = true;' });
    return route.fulfill({ contentType: 'text/html', body: `<!doctype html><head><script src="/assets/js/panic-key.js"></script><script>
      const load = ${loader};
      window.early = load('/ad.js').then(() => window.firstLoadedAt = [WebGFA.frames.isIdle(), window.adScriptRan]);
      window.asked = document.querySelectorAll('script[src="/ad.js"]').length;
    </script></head><body></body>` });
  });
  await page.goto(site + '/kit.html');
  assert.equal(await page.evaluate(() => window.asked), 0, 'nothing is added to the page while it is still loading');
  await page.waitForFunction(() => window.firstLoadedAt, null, { polling: 50 });
  assert.deepEqual(await page.evaluate(() => window.firstLoadedAt), [true, true], 'the script ran, after the gate opened');
  // Once the page has settled a script starts on the spot.
  assert.equal(await page.evaluate(() => { load('/later.js'); return document.querySelectorAll('script[src="/later.js"]').length; }), 1);
});

test('a held frame is handed over at once to a script that asks for it by id, and without the gate it is not held', async t => {
  const body = gate => `<!doctype html><head>${gate ? '<script src="/assets/js/panic-key.js"></script>' : ''}</head><body>
    <template data-held-frame><iframe id="config" src="/a.html"></iframe></template>${heldSnippet}
    <p>between</p>
    <template data-held-frame><iframe id="other" src="/b.html"></iframe></template>${heldSnippet}
    <script>
      window.before = [document.querySelectorAll('iframe').length, Boolean(window.WebGFA && WebGFA.frames.isIdle())];
      var asked = document.getElementById('config');
      window.after = [asked && asked.localName, asked && asked.previousElementSibling === null && asked.nextElementSibling.localName,
        document.querySelectorAll('iframe').length, document.getElementById('nothing')];
    </script></body>`;
  const page = await browser.newPage();
  t.after(() => page.close());
  const loads = [];
  await page.route('**/*', async route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/held.html' || pathname === '/plain.html') return route.fulfill({ contentType: 'text/html', body: body(pathname === '/held.html') });
    if (pathname === '/assets/js/panic-key.js') return route.fulfill({ contentType: 'text/javascript', body: await readFile(new URL('../static/assets/js/panic-key.js', import.meta.url)) });
    if (pathname === '/a.html' || pathname === '/b.html') loads.push(pathname);
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>frame</title>' });
  });
  await page.goto(site + '/held.html');
  // Asked for by id before the gate: that frame is in its place at once, the other one still waits.
  assert.deepEqual(await page.evaluate(() => [window.before, window.after]), [[0, false], ['iframe', 'p', 1, null]]);
  await page.waitForFunction(() => document.querySelectorAll('iframe').length === 2, null, { polling: 50 });
  assert.equal(await page.evaluate(() => WebGFA.frames.isIdle() && !Object.hasOwn(document, 'getElementById')), true);
  await page.waitForLoadState('networkidle');
  assert.deepEqual(loads.sort(), ['/a.html', '/b.html'], 'each frame loaded once');
  // A page that never got the gate script (an old cached copy) puts the frames in place as it is parsed.
  await page.goto(site + '/plain.html');
  assert.deepEqual(await page.evaluate(() => [window.before, window.after.slice(0, 3)]), [[2, false], ['iframe', 'p', 2]]);
});

test('a browser that leaves the template alone still gets the frame in a shadow root', async t => {
  const page = await open(t, '/games/cluster-rush/index.html');
  const html = String(await file('/games/cluster-rush/index.html'));
  const [, wrapper, script] = html.match(/(<span data-frame-host[\s\S]*?<\/span>)<script>([\s\S]*?)<\/script>/);
  // Markup set through innerHTML is not given a shadow root, which is what such a browser's parser does.
  assert.deepEqual(await page.evaluate(({ wrapper, script }) => {
    const holder = document.body.appendChild(document.createElement('div'));
    holder.innerHTML = wrapper;
    const host = holder.firstElementChild;
    const before = [host.shadowRoot, host.firstElementChild.localName];
    new Function('host', script.replace('document.currentScript.previousElementSibling', 'host'))(host);
    return [...before, host.shadowRoot.querySelectorAll('iframe').length, host.shadowRoot.querySelectorAll('style').length, holder.querySelectorAll('iframe').length];
  }, { wrapper, script }), [null, 'template', 1, 1, 0]);
});
