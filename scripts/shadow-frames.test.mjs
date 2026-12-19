// node --import tsx --test scripts/shadow-frames.test.mjs (set CHROME to use an existing Chromium install)
// The site keeps its iframes inside open shadow roots, where a page's own queries and load listeners can't
// reach them. These tests cover WebGFA.frames in panic-key.js, which finds such frames, and the scripts that
// follow frames through it: the panic key, save sync, game activity and the debug report.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from 'playwright';

const site = 'https://frames.test';
const asset = path => readFile(new URL('../static' + path, import.meta.url));
const html = body => ({ contentType: 'text/html', body: '<!doctype html>' + body });
const panicKey = '<script src="/assets/js/panic-key.js"></script>';
const child = name => `<iframe id="${name}" src="/child-${name}.html" style="width:160px;height:60px"></iframe>`;
// The same wrapper the site's own pages use: a host that takes no part in layout, with the frame in its root.
const declared = (name, inner = child(name)) =>
  `<span id="${name}-host" data-frame-host style="display:contents!important"><template shadowrootmode="open">${inner}</template></span>`;
const made = `<script>
  for (const [name, depth] of [["made", 1], ["nested", 2]]) {
    const frame = document.createElement("iframe");
    frame.id = name;
    frame.src = "/child-" + name + ".html";
    frame.style.cssText = "width:160px;height:60px";
    let inner = frame;
    for (let i = 0; i < depth; i++) {
      const host = document.createElement("div");
      host.id = name + "-host" + (i ? i : "");
      host.dataset.frameHost = "";
      host.style.setProperty("display", "contents", "important");
      host.attachShadow({ mode: "open" }).append(inner);
      inner = host;
    }
    document.body.append(inner);
  }
</script>`;
// A frame whose own page keeps a frame in a shadow root and runs none of the site's scripts.
const frames = '<iframe id="light" src="/child-light.html" style="width:160px;height:60px"></iframe>'
  + declared('declared') + made + '<iframe id="wrapper" src="/wrapper.html" style="width:200px;height:90px"></iframe>';
// What a script does later: the host is already on the page when it gets its root, then the frame.
const addLate = mode => {
  const host = document.createElement('div');
  host.style.setProperty('display', 'contents', 'important');
  document.body.append(host);
  const frame = document.createElement('iframe');
  frame.id = mode === 'closed' ? 'closed' : 'late';
  frame.src = '/child-' + frame.id + '.html';
  frame.style.cssText = 'width:160px;height:60px';
  host.attachShadow({ mode }).append(frame);
};

async function open(t, routes = {}, setup, arg) {
  const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 900, height: 700 } });
  const posts = [];
  await context.route(site + '/**', async route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (request.method() === 'POST') posts.push({ pathname, body: request.postData() });
    if (routes[pathname]) return route.fulfill(typeof routes[pathname] === 'function' ? await routes[pathname]() : routes[pathname]);
    if (pathname.startsWith('/child-')) return route.fulfill(html('<button>Play</button>'));
    if (pathname === '/wrapper.html') return route.fulfill(html(declared('grand')));
    if (pathname === '/page.html') return route.fulfill(html(`<head>${panicKey}</head><body>${frames}</body>`));
    if (pathname === '/left') return route.fulfill(html('<p>left</p>'));
    if (pathname.startsWith('/assets/js/')) return route.fulfill({ contentType: 'text/javascript', body: await asset(pathname) });
    if (pathname === '/api/version') return route.fulfill({ json: { version: '9.9.9', commit: 'e'.repeat(40) } });
    if (pathname === '/api/getGames') return route.fulfill({ json: { base: { Demo: '/games/demo/' } } });
    if (pathname === '/api/get-user') return route.fulfill({ json: { user: null } });
    return route.fulfill({ status: 404, json: {} });
  });
  if (setup) await context.addInitScript(setup, arg);
  const page = await context.newPage();
  return { page, posts };
}
const frameOf = async (page, name) => {
  for (let i = 0; i < 80; i++) {
    const frame = page.frames().find(f => f.url() === `${site}/child-${name}.html`);
    if (frame && await frame.locator('button').count().catch(() => 0)) return frame;
    await page.waitForTimeout(50);
  }
  throw new Error(`frame ${name} never loaded`);
};

test('WebGFA.frames finds and follows frames in shadow roots', async t => {
  const { page } = await open(t);
  await page.goto(site + '/page.html');
  for (const name of ['light', 'declared', 'made', 'nested', 'grand']) await frameOf(page, name);

  // The document's own query sees one of the four; the helper sees them all.
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('iframe')].map(f => f.id).sort()), ['light', 'wrapper']);
  assert.deepEqual(await page.evaluate(() => WebGFA.frames.all(document).map(f => f.id).sort()),
    ['declared', 'light', 'made', 'nested', 'wrapper']);
  assert.deepEqual(await page.evaluate(() => WebGFA.frames.all(document, 'iframe[id^=n], button').map(f => f.id)), ['nested']);
  const wrapper = page.frames().find(f => f.url() === site + '/wrapper.html');
  assert.deepEqual(await wrapper.evaluate(() => parent.WebGFA.frames.all(document).map(f => f.id)), ['grand'], 'another document, by argument');

  // A watcher hears of every frame there now, of a root made later (open or closed), of a frame added
  // to a root it already knows, and of a frame that loads a new page.
  await page.evaluate(() => { window.seen = []; WebGFA.frames.watch(document, frame => window.seen.push(frame.id)); });
  const seen = () => page.evaluate(() => [...new Set(window.seen)].sort());
  assert.deepEqual(await seen(), ['declared', 'light', 'made', 'nested', 'wrapper']);
  await page.evaluate(addLate, 'open');
  await page.evaluate(addLate, 'closed');
  await frameOf(page, 'late');
  await frameOf(page, 'closed');
  assert.deepEqual(await seen(), ['closed', 'declared', 'late', 'light', 'made', 'nested', 'wrapper']);
  await page.evaluate(() => {
    const frame = document.createElement('iframe');
    frame.id = 'sibling';
    frame.src = '/child-sibling.html';
    document.getElementById('made-host').shadowRoot.append(frame);
  });
  await frameOf(page, 'sibling');
  await page.waitForFunction(() => window.seen.includes('sibling'));
  const before = await page.evaluate(() => window.seen.filter(id => id === 'made').length);
  await page.evaluate(() => { WebGFA.frames.all(document).find(f => f.id === 'made').src = '/child-again.html'; });
  await page.waitForFunction(count => window.seen.filter(id => id === 'made').length > count, before);

  // Focus inside a wrapped frame: the document names the host, the helper names the frame.
  await (await frameOf(page, 'nested')).locator('button').click();
  assert.equal(await page.evaluate(() => document.activeElement.id), 'nested-host1');
  assert.equal(await page.evaluate(() => WebGFA.frames.active(document).id), 'nested');
  await (await frameOf(page, 'light')).locator('button').click();
  assert.equal(await page.evaluate(() => WebGFA.frames.active(document).id), 'light');

  // A watcher that fails never reaches the page's own call.
  assert.deepEqual(await page.evaluate(() => {
    WebGFA.frames.watch(document, () => { throw new Error('a watcher that fails'); });
    const host = document.body.appendChild(document.createElement('div'));
    const root = host.attachShadow({ mode: 'open' });
    root.append(document.createElement('iframe'));
    return [root === host.shadowRoot, root.querySelectorAll('iframe').length];
  }), [true, 1]);

  // Pages still see the browser's own attachShadow: same name, length, text, result and errors.
  assert.deepEqual(await page.evaluate(() => {
    const host = document.createElement('div');
    const root = host.attachShadow({ mode: 'open' });
    let again;
    try { host.attachShadow({ mode: 'open' }); } catch (error) { again = error.name; }
    let wrong;
    try { Element.prototype.attachShadow.call({}, { mode: 'open' }); } catch (error) { wrong = error.name; }
    const fn = Element.prototype.attachShadow;
    return [fn.name, fn.length, /\[native code\]/.test(Function.prototype.toString.call(fn)), root === host.shadowRoot,
      root instanceof ShadowRoot, again, wrong, Object.keys(Element.prototype).includes('attachShadow')];
  }), ['attachShadow', 1, true, true, true, 'NotSupportedError', 'TypeError', true]);
});

for (const name of ['light', 'declared', 'made', 'nested', 'late', 'closed', 'grand']) {
  test(`the panic key works from inside the "${name}" frame`, async t => {
    const { page } = await open(t, {}, () => {
      localStorage.setItem('panicKey', JSON.stringify({ code: 'F9', key: 'F9', ctrl: false, alt: false, shift: false, meta: false }));
      localStorage.setItem('panicUrl', 'https://frames.test/left');
    });
    await page.goto(site + '/page.html');
    if (name === 'late') await page.evaluate(addLate, 'open');
    if (name === 'closed') await page.evaluate(addLate, 'closed');
    const frame = await frameOf(page, name);
    // The frame's own page has no copy of the script, so the key only works if the parent found the frame.
    assert.equal(await frame.evaluate(() => typeof window.WebGFA), 'undefined');
    await frame.locator('button').click();
    await page.keyboard.press('F9');
    await page.waitForURL(site + '/left');
  });
}

test('save sync and game activity follow a game frame kept in a shadow root', async t => {
  const game = '<canvas></canvas>' + declared('declared') + made
    + '<iframe id="wrapper" src="/wrapper.html" style="width:200px;height:90px"></iframe>'
    + '<script type="module" src="/assets/js/save-sync.js" data-save-game="Demo"></script>'
    + '<script type="module" src="/assets/js/game-activity.js" data-game="Demo" data-view="view-1"></script>';
  const { page, posts } = await open(t, {
    '/games/demo/': html(`<head>${panicKey}</head><body>${game}</body>`),
    // An offline copy can pair these scripts with a page that has no helper: frames in the document still count.
    '/games/plain/': html(`<body><canvas></canvas>${child('light')}${game.slice(game.indexOf('<script type="module"'))}</body>`),
    '/api/game-activity': { json: { ok: true } },
  });
  await page.goto(site + '/games/demo/');
  for (const name of ['declared', 'made', 'nested', 'grand']) {
    const frame = await frameOf(page, name);
    await frame.waitForFunction(() => window.__webgfaSavePatch === true, null, { timeout: 5000 })
      .catch(() => assert.fail(`save sync never reached the "${name}" frame`));
  }
  const inputs = () => posts.filter(post => post.pathname === '/api/game-activity' && JSON.parse(post.body).signal === 'input').length;
  assert.equal(inputs(), 0);
  await (await frameOf(page, 'nested')).locator('button').click();
  await page.waitForFunction(() => true);
  for (let i = 0; i < 40 && !inputs(); i++) await page.waitForTimeout(50);
  assert.equal(inputs(), 1, 'a click inside the wrapped frame counts as playing');

  await page.goto(site + '/games/plain/');
  await (await frameOf(page, 'light')).waitForFunction(() => window.__webgfaSavePatch === true, null, { timeout: 5000 });
});

test('a game in a wrapped page frame still counts as focused while focus is changing hands', async t => {
  // Like the toolbar: the game's page sits in #webgfa-page, which is in a shadow root.
  const game = '<button>Play</button><script type="module" src="/assets/js/game-activity.js" data-game="Demo" data-view="view-1"></script>';
  const { page, posts } = await open(t, {
    '/toolbar.html': html(`<head>${panicKey}</head><body><input id="search">${declared('webgfa-page', '<iframe id="webgfa-page" src="/games/demo/"></iframe>')}</body>`),
    '/games/demo/': html(`<head>${panicKey}</head><body>${game}</body>`),
    '/api/game-activity': { json: { ok: true } },
  });
  await page.goto(site + '/toolbar.html');
  const frame = page.frames().find(f => f.url() === site + '/games/demo/') ?? await page.waitForEvent('framenavigated', f => f.url() === site + '/games/demo/');
  await frame.locator('button').click();
  const signals = () => posts.filter(post => post.pathname === '/api/game-activity').map(post => JSON.parse(post.body).signal);
  for (let i = 0; i < 40 && !signals().includes('start'); i++) await page.waitForTimeout(50);
  assert.ok(signals().includes('start'));
  // The moment between frames: the game's own document says it has no focus, the toolbar's says the game's frame has it.
  assert.equal(await frame.evaluate(() => {
    const own = Document.prototype.hasFocus;
    document.hasFocus = () => false;
    const shell = window.parent.document, frameElement = window.frameElement;
    const held = shell.hasFocus() && frameElement.getRootNode().activeElement === frameElement;
    document.hasFocus = own;
    return [held, shell.activeElement.id];
  }).then(String), 'true,webgfa-page-host');
});

test('the ad shield still sees an ad frame parsed into a shadow root', async t => {
  // Built the way the server builds a game page: the shield inline after <head>, then the panic key script
  // put in front of it.
  const { shieldGamePage } = await import('../src/ad-shield.ts');
  const body = '<head></head><body><div id="host"></div><div id="light"></div></body>';
  const served = '<!doctype html>' + shieldGamePage(body).replace(/<head\b[^>]*>/i, opening => opening + panicKey);
  assert.ok(served.indexOf('panic-key.js') < served.indexOf('__webgfaAdShield'), 'the panic key script comes first');
  const { page } = await open(t, { '/game.html': { contentType: 'text/html', body: served } });
  await page.goto(site + '/game.html');
  const ad = '<iframe src="https://googleads.g.doubleclick.net/pagead/ads"></iframe>';
  assert.deepEqual(await page.evaluate(async ad => {
    document.getElementById('light').innerHTML = ad;
    const root = document.getElementById('host').attachShadow({ mode: 'open' });
    root.innerHTML = ad;
    await new Promise(resolve => setTimeout(resolve, 50));
    return [document.querySelector('#light iframe').getAttribute('src'), root.querySelector('iframe').getAttribute('src')];
  }, ad), ['about:blank', 'about:blank']);
});

test('the debug report lists frames kept in shadow roots', async t => {
  const { page } = await open(t);
  await page.goto(site + '/page.html');
  for (const name of ['light', 'declared', 'made', 'nested', 'grand']) await frameOf(page, name);
  const report = await page.evaluate(async () => (await import('/assets/js/frame-debug.js')).collectDebug());
  for (const name of ['light', 'declared', 'made', 'nested', 'grand']) {
    assert.match(report, new RegExp(`PAGE ${site}/child-${name}\\.html`), `the "${name}" frame is in the report`);
  }
});

// The gate for frames that can't be wrapped: none before the page is idle and five animation frames have
// been drawn, and no wait at all once that moment has passed.
const gatePage = html(`<head>${panicKey}<script>
  window.early = WebGFA.frames.isIdle();
  WebGFA.frames.whenIdle(() => { window.gate = { drawn: window.drawn, state: document.readyState, at: performance.now() }; });
  WebGFA.frames.idle().then(() => { window.resolved = performance.now(); });
</script></head><body><img src="/slow.png"><p>page</p></body>`);
// Slower than the gate can ever be: 200 ms, then five frames or the stand-in timer's second and a quarter.
const slow = () => new Promise(resolve => setTimeout(() => resolve({ status: 404, body: '' }), 5000));
const countFrames = () => {
  window.drawn = 0;
  const request = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = callback => {
    window.firstRequest ??= performance.now(); // The gate's first frame request: the moment it counted the page idle.
    return request(time => { window.drawn++; callback(time); });
  };
};

test('the frame gate opens once, at idle plus five animation frames', async t => {
  const { page } = await open(t, { '/gate.html': gatePage, '/slow.png': slow }, countFrames);
  await page.goto(site + '/gate.html', { waitUntil: 'commit' });
  await page.waitForFunction(() => window.gate, null, { polling: 50 }); // The default polls on animation frames, which this test counts.
  const { early, gate, ready, idle } = await page.evaluate(() => ({ early: window.early, gate: window.gate, idle: window.firstRequest,
    ready: performance.getEntriesByType('navigation')[0].domContentLoadedEventStart }));
  assert.equal(early, false, 'shut while the page is still loading');
  // Five frames, or on a machine too busy to draw them, the stand-in timer's second and a quarter.
  assert.ok(gate.drawn >= 5 || gate.at - idle >= 1249, `five frames were drawn first (saw ${gate.drawn} in ${Math.round(gate.at - idle)} ms)`);
  assert.equal(gate.state, 'interactive', 'it did not wait for the slow image');
  assert.ok(idle >= ready + 199, `idle is 200 ms after the DOM was ready (${Math.round(idle - ready)} ms)`);
  // Afterwards a caller is run on the spot, not on a later tick.
  assert.deepEqual(await page.evaluate(() => {
    let ran = false;
    WebGFA.frames.whenIdle(() => { ran = true; });
    return [WebGFA.frames.isIdle(), ran];
  }), [true, true]);
  await page.waitForFunction(() => window.resolved);
  assert.equal(await page.evaluate(() => WebGFA.frames.idle().then(() => 'open')), 'open');

  // A page that had already loaded when the script arrived still waits for its five frames.
  await page.goto(site + '/child-plain.html');
  await page.waitForLoadState('load');
  const late = await page.evaluate(async () => {
    const script = document.createElement('script');
    script.src = '/assets/js/panic-key.js';
    const loaded = new Promise(resolve => { script.onload = resolve; });
    document.head.append(script);
    await loaded;
    const shut = WebGFA.frames.isIdle();
    const from = window.drawn, start = performance.now();
    await WebGFA.frames.idle();
    return [shut, window.drawn - from >= 5 || performance.now() - start >= 1249];
  });
  assert.deepEqual(late, [false, true]);
});

test('the frame gate waits for the DOM when the script is deferred, and one failing caller does not stop the rest', async t => {
  // toolbar.html loads the script deferred: it runs once the page is parsed, but before DOMContentLoaded,
  // which a slow deferred script after it holds back.
  const errors = [];
  const { page } = await open(t, {
    '/deferred.html': html(`<head><script defer src="/assets/js/panic-key.js"></script><script defer src="/slow.js"></script></head><body><p>page</p></body>`),
    '/slow.js': () => new Promise(resolve => setTimeout(() => resolve({ contentType: 'text/javascript', body: `
      window.whenSlowRan = WebGFA.frames.isIdle();
      WebGFA.frames.whenIdle(() => { window.order = ['first']; throw new Error('a caller that fails'); });
      WebGFA.frames.whenIdle(() => { window.order.push('second'); window.gateAt = performance.now(); });` }), 1200)),
  });
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(site + '/deferred.html');
  await page.waitForFunction(() => window.gateAt, null, { polling: 50 });
  const { shut, order, waited } = await page.evaluate(() => ({ shut: window.whenSlowRan, order: window.order,
    waited: window.gateAt - performance.getEntriesByType('navigation')[0].domContentLoadedEventStart }));
  assert.equal(shut, false, 'still shut 1.2 s in, because the DOM was not ready');
  assert.ok(waited > 0, `opened ${Math.round(waited)} ms after the DOM was ready, not before`);
  assert.deepEqual(order, ['first', 'second']);
  await page.waitForTimeout(50);
  assert.deepEqual(errors, ['a caller that fails'], 'the failure is still reported');
});

for (const hidden of [true, false]) {
  test(`the frame gate still opens when no frames are drawn (${hidden ? 'background tab' : 'a frame that is never shown'})`, async t => {
    const { page } = await open(t, { '/gate.html': gatePage, '/slow.png': { status: 404, body: '' } }, hidden => {
      // Nothing is ever drawn here, as in a tab nobody is looking at.
      window.requestAnimationFrame = () => 0;
      if (hidden) Object.defineProperty(Document.prototype, 'hidden', { get: () => true, configurable: true });
    }, hidden);
    await page.goto(site + '/gate.html');
    await page.waitForFunction(() => window.gate, null, { timeout: 5000, polling: 50 }); // The default polls on animation frames.
    const waited = await page.evaluate(() => window.gate.at - performance.getEntriesByType('navigation')[0].domContentLoadedEventStart);
    // A background tab is not kept waiting; a showing tab gives the frames a second to turn up.
    if (hidden) assert.ok(waited < 900, `opened after ${Math.round(waited)} ms`);
    else assert.ok(waited >= 900 && waited < 2500, `opened after ${Math.round(waited)} ms`);
  });
}
