// node --import tsx --test scripts/debug-profiler.test.mjs (set CHROME to use an existing Chromium install)
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import Fastify from 'fastify';
import { chromium } from 'playwright';

const asset = path => readFile(new URL('../static' + path, import.meta.url), 'utf8');

test('the launcher lets its worker see Document-Policy, so served pages can be profiled', async t => {
  const launcher = 'https://launcher.example';
  process.env.WEBGFA_LAUNCHER_ORIGIN = launcher;
  const { registerLauncher } = await import('../src/launcher.ts');
  const app = Fastify();
  registerLauncher(app);
  app.get('/page', (_, reply) => reply.header('Document-Policy', 'js-profiling').type('text/html').send('<p>page</p>'));
  t.after(() => app.close());
  const response = await app.inject({ method: 'GET', url: '/page', headers: { origin: launcher } });
  assert.equal(response.headers['document-policy'], 'js-profiling');
  assert.ok(response.headers['access-control-expose-headers'].split(/,\s*/).includes('Document-Policy'));
});

// The about:blank cloak: an about:blank tab whose only content is a frame with the game. The cloak document
// itself can never profile; the game frame can when its page allows it, and the menu says why when it can't.
for (const allowed of [true, false]) {
  test(`profiler in the about:blank cloak ${allowed ? 'samples the game frame' : 'explains why it can\'t sample'}`, async t => {
    const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
    t.after(() => browser.close());
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
    const policy = allowed ? { 'Document-Policy': 'js-profiling' } : {};
    await context.route('https://cloak.test/**', async route => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/') return route.fulfill({ contentType: 'text/html', headers: policy, body: '<p>opener</p>' });
      if (pathname === '/game.html') {
        return route.fulfill({ contentType: 'text/html', headers: policy, body: '<script src="/assets/js/panic-key.js"></script><canvas></canvas><button>Play</button>' });
      }
      if (pathname === '/busy.js') {
        return route.fulfill({ contentType: 'text/javascript', body: 'function gameStepForTheProfiler(ms) { const end = performance.now() + ms; let x = 0; while (performance.now() < end) x += Math.sqrt(x + 1); return x; }\nfor (let i = 0; i < 8; i++) setTimeout(() => gameStepForTheProfiler(200), i * 250);' });
      }
      if (pathname.startsWith('/assets/js/')) return route.fulfill({ contentType: 'text/javascript', body: await asset(pathname) });
      if (pathname === '/api/version') return route.fulfill({ json: { version: '9.9.9', commit: 'a'.repeat(40) } });
      return route.fulfill({ status: 404, body: '' });
    });
    const opener = await context.newPage();
    await opener.goto('https://cloak.test/');
    const [cloak] = await Promise.all([
      context.waitForEvent('page'),
      opener.evaluate(() => {
        const tab = window.open('about:blank', '_blank');
        const frame = tab.document.createElement('iframe');
        frame.src = location.origin + '/game.html';
        frame.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0';
        tab.document.body.append(frame);
      }),
    ]);
    const game = await (async () => {
      for (let i = 0; i < 40; i++) {
        const frame = cloak.frames().find(f => f.url().endsWith('/game.html'));
        if (frame && await frame.evaluate(() => Boolean(window.WebGFA?.debug)).catch(() => false)) return frame;
        await cloak.waitForTimeout(100);
      }
      throw new Error('game frame never loaded');
    })();
    await game.locator('button').click();
    await cloak.keyboard.press('Control+Alt+Shift+D');
    const menu = cloak.locator('#webgfa-debug-overlay');
    await menu.waitFor();
    assert.equal(cloak.url(), 'about:blank');
    await menu.locator('[data-tab=profile]').click();
    await menu.locator('[data-profile-toggle]').click();
    const status = await menu.locator('[data-profile-status]').innerText();
    await game.evaluate(() => { const script = document.createElement('script'); script.src = '/busy.js'; document.body.append(script); });
    await cloak.waitForTimeout(2300);
    // Live numbers while recording, not an empty panel.
    assert.match(await menu.locator('[data-stat=elapsed]').innerText(), /^\d+\.\d s$/);
    assert.match(await menu.locator('[data-stat=fps]').innerText(), /^\d+ fps$/);
    assert.match(await menu.locator('[data-busy-now]').innerText(), /^\d+%$/);
    assert.notEqual(await menu.locator('[data-stat=long]').innerText(), '0');
    // The status wraps instead of being cut off.
    assert.equal(await menu.locator('[data-profile-status]').evaluate(element => getComputedStyle(element).whiteSpace), 'normal');
    await menu.locator('[data-profile-toggle]').click();
    await cloak.waitForFunction(() => document.querySelector('#webgfa-debug-overlay [data-profile-summary]')?.textContent.includes('CPU profile'));
    const summary = await menu.locator('[data-profile-summary]').innerText();
    if (allowed) {
      assert.match(status, /^Recording JS stack samples/);
      assert.match(summary, /CPU profile \(js-self-profiling/);
      assert.match(summary, /top functions in \/game\.html[^\n]*\n\s+[\d.]+% gameStepForTheProfiler/);
      assert.equal(await menu.locator('[data-flame]').isVisible(), true);
      assert.equal(await menu.locator('[data-flame-reason]').isVisible(), false);
      // Hover shows the function, its file and its share; click zooms in, Zoom out goes back.
      const canvas = menu.locator('[data-flame-canvas]');
      const box = await canvas.boundingBox();
      await cloak.mouse.move(box.x + 8, box.y + box.height - 30);
      const tip = await menu.locator('.debug-flame-tip').innerText();
      assert.match(tip, /\/busy\.js/);
      assert.match(tip, /% of JS samples/);
      await cloak.mouse.click(box.x + 8, box.y + box.height - 30);
      assert.match(await menu.locator('[data-flame-crumb]').innerText(), /^Zoomed into /);
      await menu.locator('[data-flame-out]').click();
      assert.equal(await menu.locator('[data-flame-out]').isDisabled(), true);
    } else {
      assert.match(status, /^Can't sample JS stacks: the page wasn't served with permission for it \(Document-Policy: js-profiling\)\. Recording/);
      assert.match(summary, /CPU profile \(sampler/);
      assert.equal(await menu.locator('[data-flame]').isVisible(), false);
      assert.match(await menu.locator('[data-flame-reason]').innerText(), /^No flame graph: the page wasn't served with permission/);
    }
    assert.match(summary, /main thread busy per second \(%\): \d+/);
  });
}

// A recording outlives the menu: close it, keep playing (even across a game page change), reopen, stop.
test('profiler keeps recording with the menu closed, shows a marker, and stops itself at the limit', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
  const policy = { 'Document-Policy': 'js-profiling' };
  const busy = name => `function ${name}(ms) { const end = performance.now() + ms; let x = 0; while (performance.now() < end) x += Math.sqrt(x + 1); return x; }\nfor (let i = 0; i < 6; i++) setTimeout(() => ${name}(150), i * 250);`;
  await context.route('https://cloak.test/**', async route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/') return route.fulfill({ contentType: 'text/html', headers: policy, body: '<p>opener</p>' });
    // Like the toolbar: a WebGFA page whose frame holds the game.
    if (pathname === '/host.html') return route.fulfill({ contentType: 'text/html', headers: policy, body: '<script src="/assets/js/panic-key.js"></script><iframe id="webgfa-page" src="/game.html" style="width:600px;height:400px"></iframe>' });
    if (/^\/game\d?\.html$/.test(pathname)) return route.fulfill({ contentType: 'text/html', headers: policy, body: '<script src="/assets/js/panic-key.js"></script><button>Play</button>' });
    if (pathname === '/first.js') return route.fulfill({ contentType: 'text/javascript', body: busy('firstGameLoop') });
    if (pathname === '/second.js') return route.fulfill({ contentType: 'text/javascript', body: busy('secondGameLoop') });
    if (pathname.startsWith('/assets/js/')) return route.fulfill({ contentType: 'text/javascript', body: await asset(pathname) });
    if (pathname === '/api/version') return route.fulfill({ json: { version: '9.9.9', commit: 'c'.repeat(40) } });
    return route.fulfill({ status: 404, body: '' });
  });
  const opener = await context.newPage();
  await opener.goto('https://cloak.test/');
  const [cloak] = await Promise.all([
    context.waitForEvent('page'),
    opener.evaluate(() => {
      const tab = window.open('about:blank', '_blank');
      const frame = tab.document.createElement('iframe');
      frame.src = location.origin + '/host.html';
      frame.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0';
      tab.document.body.append(frame);
    }),
  ]);
  const frameAt = async path => {
    for (let i = 0; i < 60; i++) {
      const frame = cloak.frames().find(f => f.url().endsWith(path));
      if (frame && await frame.evaluate(() => Boolean(window.WebGFA?.debug)).catch(() => false)) return frame;
      await cloak.waitForTimeout(100);
    }
    throw new Error(path + ' never loaded');
  };
  const host = await frameAt('/host.html');
  let game = await frameAt('/game.html');
  const menu = cloak.locator('#webgfa-debug-overlay');
  const marker = host.locator('#webgfa-debug-recording');
  const run = (frame, script) => frame.evaluate(src => { const s = document.createElement('script'); s.src = src; document.body.append(s); }, script);

  await game.locator('button').click();
  await cloak.keyboard.press('Control+Alt+Shift+D');
  await menu.waitFor();
  await menu.locator('[data-tab=profile]').click();
  await menu.locator('input[type=text]').fill('lag after the second level');
  await menu.locator('[data-profile-toggle]').click();
  assert.equal(await marker.count(), 0, 'no marker while the menu is open');
  await menu.locator('[data-debug-close]').click();
  await menu.waitFor({ state: 'detached' });

  // Closed: the marker shows, without taking focus, and recording goes on across a game page change.
  await marker.waitFor();
  assert.match(await marker.innerText(), /Profiling \d+:\d\d/);
  assert.notEqual(await host.evaluate(() => document.activeElement?.id), 'webgfa-debug-recording');
  await run(game, '/first.js');
  // Past the first 5-second chunk: what a frame handed in before it went away is kept.
  await cloak.waitForTimeout(6200);
  await host.evaluate(() => { document.getElementById('webgfa-page').src = '/game2.html'; });
  game = await frameAt('/game2.html');
  await cloak.waitForTimeout(1200); // the recording picks up the new frame within a second
  await run(game, '/second.js');
  await cloak.waitForTimeout(2200);

  // Reopen from the marker: same session, same tab and note, the whole history.
  await marker.click();
  await menu.waitFor();
  assert.equal(await marker.count(), 0, 'the marker goes away while the menu is open');
  assert.equal(await menu.locator('[data-tab=profile]').getAttribute('aria-selected'), 'true');
  assert.equal(await menu.locator('input[type=text]').inputValue(), 'lag after the second level');
  assert.equal(await menu.locator('[data-profile-toggle]').innerText(), 'Stop profiling');
  const elapsed = Number((await menu.locator('[data-stat=elapsed]').innerText()).replace(' s', ''));
  assert.ok(elapsed >= 9, `elapsed ${elapsed} covers the time the menu was closed`);
  await menu.locator('[data-profile-toggle]').click();
  await cloak.waitForFunction(() => document.querySelector('#webgfa-debug-overlay [data-profile-summary]')?.textContent.includes('CPU profile'));
  const summary = await menu.locator('[data-profile-summary]').innerText();
  assert.match(summary, /firstGameLoop/, 'samples from the game page that went away are kept');
  assert.match(summary, /secondGameLoop/, 'the new game page was sampled too');
  const busySeconds = summary.match(/main thread busy per second \(%\): ([\d ]+)/)[1].trim().split(' ').length;
  assert.ok(busySeconds >= 9, `busy graph covers ${busySeconds} seconds`);
  assert.equal(await menu.locator('[data-flame]').isVisible(), true);
  await menu.locator('[data-debug-close]').click();
  assert.equal(await marker.count(), 0, 'no marker once stopped');

  // The finished result survives closing and reopening until a new recording starts.
  await game.locator('button').click();
  await cloak.keyboard.press('Control+Alt+Shift+D');
  await menu.waitFor();
  assert.match(await menu.locator('[data-profile-summary]').innerText(), /secondGameLoop/);

  // At the limit the recording stops by itself and keeps its result for the next time the menu opens.
  await host.evaluate(() => { window.__webgfaProfilerLimitMs = 3000; });
  await menu.locator('[data-profile-toggle]').click();
  await menu.locator('[data-debug-close]').click();
  await marker.waitFor();
  await cloak.waitForTimeout(4500);
  assert.equal(await marker.count(), 0, 'the marker goes away when the recording stops itself');
  await game.locator('button').click();
  await cloak.keyboard.press('Control+Alt+Shift+D');
  await menu.waitFor();
  assert.match(await menu.locator('[data-profile-status]').innerText(), /^Stopped by itself at the 3-second limit\. Stopped\./);
  assert.equal(await menu.locator('[data-profile-toggle]').innerText(), 'Start profiling');
  assert.match(await menu.locator('[data-profile-summary]').innerText(), /CPU profile \(js-self-profiling, 3(\.0)? s\)/);
  // The graphs are drawn at the size they show at, though the menu fills them in before this tab opens.
  for (const canvas of ['[data-cpu]', '[data-flame-canvas]']) {
    if (canvas === '[data-flame-canvas]' && !await menu.locator('[data-flame]').isVisible()) continue;
    const [drawn, shown] = await menu.locator(canvas).evaluate(element => [element.width, Math.round(element.clientWidth * devicePixelRatio)]);
    assert.ok(shown > 100 && drawn === shown, `${canvas} is drawn ${drawn} px wide and shows at ${shown}`);
  }
});

// One page that runs the profiler by itself.
async function openPage(t) {
  const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('**/*', async route => {
    const { pathname } = new URL(route.request().url());
    if (pathname.startsWith('/assets/js/')) return route.fulfill({ contentType: 'text/javascript', body: await asset(pathname) });
    if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><script src="/assets/js/panic-key.js"></script><button>Play</button>' });
    return route.fulfill({ json: {} });
  });
  await page.goto('https://profiler.test/');
  return page;
}

test('a freeze of several seconds is busy in every second it covers', async t => {
  const page = await openPage(t);
  const summary = await page.evaluate(async () => {
    const debug = await import('/assets/js/frame-debug.js');
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    debug.startProfiler();
    await wait(1500);
    const end = performance.now() + 3200;
    while (performance.now() < end);
    await wait(1500);
    return (await debug.stopProfiler()).summary;
  });
  const busy = summary.mainThreadBusyPerSecond;
  assert.ok(busy[2] >= 95 && busy[3] >= 95, busy.join());
  assert.ok(busy[1] >= 30 && busy[1] <= 75, `the freeze began half way through the second second: ${busy.join()}`);
  assert.ok(busy[5] <= 40, `idle again afterwards: ${busy.join()}`);
  assert.ok(summary.eventLoopLag.max >= 3000);
});

test('a tab in the background is not reported as busy', async t => {
  const page = await openPage(t);
  const summary = await page.evaluate(async () => {
    const debug = await import('/assets/js/frame-debug.js');
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    // What a browser does to a hidden tab: timers run about once a second and no frames are drawn.
    let hidden = false;
    Object.defineProperty(document, 'hidden', { get: () => hidden });
    const every = window.setInterval;
    window.setInterval = (run, ms) => {
      let last = performance.now();
      return every(() => {
        if (hidden && performance.now() - last < 1000) return;
        last = performance.now();
        run();
      }, ms);
    };
    const frame = window.requestAnimationFrame;
    window.requestAnimationFrame = run => frame(function draw(now) { if (hidden) frame(draw); else run(now); });
    const set = value => { hidden = value; document.dispatchEvent(new Event('visibilitychange')); };
    debug.startProfiler();
    await wait(1100);
    set(true);
    await wait(3500);
    set(false);
    await wait(1500);
    return (await debug.stopProfiler()).summary;
  });
  assert.ok(summary.mainThreadBusyPerSecond.every(value => value <= 40), summary.mainThreadBusyPerSecond.join());
  assert.ok(summary.eventLoopLag.max < 500, `lag ${summary.eventLoopLag.max}`);
  assert.ok(summary.frameTimes.max < 1000, `longest frame ${summary.frameTimes.max}`);
});

for (const [tab, kept] of [['profile', true], ['info', false]]) {
  test(`the sample after a game report ${kept ? 'becomes a recording when the profiler is opened' : 'still ends by itself when only the menu is opened'}`, async t => {
    const page = await openPage(t);
    // What sendWithGameReport does after a report.
    await page.evaluate(async () => {
      const debug = await import('/assets/js/frame-debug.js');
      debug.startProfiler({ quiet: true });
    });
    await page.keyboard.press('Control+Alt+Shift+D');
    const menu = page.locator('#webgfa-debug-overlay');
    await menu.locator(`[data-tab=${tab}]`).click();
    if (kept) assert.equal(await menu.locator('[data-profile-toggle]').innerText(), 'Stop profiling');
    await menu.locator('[data-debug-close]').click();
    await menu.waitFor({ state: 'detached' });
    assert.equal(await page.locator('#webgfa-debug-recording').count(), kept ? 1 : 0);
    // sendWithGameReport stops the recording only when it is still the quiet one, which shows as no marker.
    assert.equal(await page.evaluate(async () => (await import('/assets/js/frame-debug.js')).isProfiling()), true);
  });
}

test('pressing Start while the sample after a game report runs keeps the recording', async t => {
  const page = await openPage(t);
  await page.keyboard.press('Control+Alt+Shift+D');
  const menu = page.locator('#webgfa-debug-overlay');
  await menu.locator('[data-tab=profile]').click();
  await page.evaluate(async () => { (await import('/assets/js/frame-debug.js')).startProfiler({ quiet: true }); });
  await menu.getByRole('button', { name: 'Start profiling' }).click();
  await menu.locator('[data-debug-close]').click();
  await page.locator('#webgfa-debug-recording').waitFor();
});
