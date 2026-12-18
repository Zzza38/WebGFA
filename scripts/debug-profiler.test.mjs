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
