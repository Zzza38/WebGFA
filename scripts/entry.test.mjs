// Run with node --import tsx --test scripts/entry.test.mjs after pnpm exec playwright install chromium.
// CHROME can point to an existing Chromium executable.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import { chromium } from 'playwright';

const source = path => readFile(new URL('../' + path, import.meta.url), 'utf8');
const loopback = { host: '127.0.0.1', port: 0 };

async function origins(t) {
  // Only the launcher and its worker exist in the bucket. A missing proxy must fail, not fall
  // through to a local copy of the site. *.localhost is a secure context for service workers.
  const bucket = Fastify();
  const site = Fastify();
  t.after(() => Promise.all([bucket.close(), site.close()]));
  const localize = async file => (await source(file))
    .replaceAll('https://webgfa.ziona.dev', upstream)
    .replaceAll('https://hwps.schoology.com', upstream + '/departed');
  bucket.get('/index.html', async (_, reply) => reply.type('text/html').send(await localize('s3/index.html')));
  bucket.get('/sw.js', async (_, reply) => reply.type('text/javascript').send(await localize('s3/sw.js')));
  const launcher = (await bucket.listen(loopback)).replace('127.0.0.1', 'bucket.s3.localhost');

  // Use the same CORS and preflight hooks as production, without booting the account database.
  const previous = process.env.WEBGFA_LAUNCHER_ORIGIN;
  t.after(() => {
    if (previous === undefined) delete process.env.WEBGFA_LAUNCHER_ORIGIN;
    else process.env.WEBGFA_LAUNCHER_ORIGIN = previous;
  });
  process.env.WEBGFA_LAUNCHER_ORIGIN = launcher;
  const { registerLauncher } = await import('../src/launcher.ts');
  registerLauncher(site);
  await site.register(fastifyStatic, { root: fileURLToPath(new URL('../static/', import.meta.url)) });
  site.get('/departed', () => 'opener redirected');
  for (const path of ['/assets/sw/launcher.js', '/assets/js/about-blank.js']) {
    site.get(path, async (_, reply) => reply.type('text/javascript').send(await localize('static' + path)));
  }
  // The normal server injects this module into the homepage. Keep the real HTML, modules,
  // worker and toolbar, with a tiny deterministic catalog and no external services.
  const home = (await source('static/index.html')).replace('<body>',
    '<body><script type="module" src="/assets/js/about-blank.js"></script>');
  for (const path of ['/', '/browse']) site.get(path, (_, reply) => reply.type('text/html').send(home));
  site.get('/api/getTools', () => ({ base: { 'Local tool': '/tools/local/' } }));
  site.get('/api/getGames', () => ({ base: {} }));
  site.get('/api/getPopGames', () => ({}));
  site.get('/api/artwork', () => ({ game: {}, tool: {} }));
  site.get('/api/recommendations', () => ({ favorites: [], discoveries: [], grid: [], search: [] }));
  site.get('/api/p2p/config', () => ({}));
  const upstream = await site.listen(loopback);
  return { upstream, launcher };
}

async function checkHome(page, origin, framed = true) {
  if (framed) await page.locator('html[data-toolbar-ready="true"] nav.toolbar #catalog-search').waitFor();
  const home = framed ? page.frameLocator('#webgfa-page') : page;
  await home.locator('.home-title.art-ready').waitFor();
  assert.equal(await home.locator('body').evaluate(() => location.origin), origin);
  await home.locator('[data-browse="tools"]').click();
  await home.locator('#tools-panel a[href="/tools/local/"]').waitFor();
}

async function openPopup(context, url) {
  const opener = await context.newPage();
  const [popup] = await Promise.all([
    context.waitForEvent('page'),
    opener.goto(url, { waitUntil: 'commit' }),
  ]);
  assert.equal(await popup.evaluate(() => location.href), 'about:blank');
  return popup;
}

test('WebGFA browser entry paths', async t => {
  const { upstream, launcher } = await origins(t);
  const browser = await chromium.launch({
    executablePath: process.env.CHROME || undefined,
    // Also block external DNS for service-worker requests, which page routing can miss.
    args: ['--no-proxy-server', '--host-resolver-rules=MAP bucket.s3.localhost 127.0.0.1, EXCLUDE 127.0.0.1, MAP * ~NOTFOUND'],
  });
  t.after(() => browser.close());

  async function visit(name, run) {
    await t.test(name, async sub => {
      const context = await browser.newContext();
      sub.after(() => context.close());
      context.setDefaultTimeout(12000);
      // A blocked font import must not hide the toolbar or interrupt the catalog.
      await context.route('**/*', route => [upstream, launcher].includes(new URL(route.request().url()).origin)
        ? route.continue() : route.abort());
      await context.addInitScript(() => location.protocol === 'http:' && localStorage.setItem('webgfa-toolbar-tour-v1', '1'));
      const errors = [];
      context.on('weberror', error => errors.push(error.error().message));
      try {
        await run(context);
      } catch (error) {
        for (const frame of context.pages().flatMap(page => page.frames())) {
          const status = await frame.evaluate(() => document.documentElement.dataset.startupError ||
            document.body?.dataset.startup || document.readyState).catch(() => 'inaccessible');
          sub.diagnostic(frame.url() + ' ' + status);
        }
        for (const message of errors) sub.diagnostic(message);
        throw error;
      }
      assert.deepEqual(errors, []);
    });
  }

  await visit('direct visit stays usable when popups are blocked', async context => {
    const page = await context.newPage();
    await page.addInitScript(() => { window.open = () => null; });
    await page.goto(upstream);
    await checkHome(page, upstream, false);
    assert.equal(context.pages().length, 1);
  });

  await visit('site popup preserves the requested URL inside the toolbar', async context => {
    const popup = await openPopup(context, upstream + '/?entry=cloak');
    await popup.addStyleTag({ content: 'iframe { display: none !important; }' });
    await popup.locator('#site-frame').waitFor({ state: 'visible' });
    const toolbar = popup.frameLocator('#site-frame');
    await checkHome(toolbar, upstream);
    assert.equal(await toolbar.frameLocator('#webgfa-page').locator('body').evaluate(() => location.search), '?entry=cloak');
  });

  async function startLauncher(context) {
    const popup = await openPopup(context, launcher + '/index.html');
    // Styles added to the tab must not reach the frame, which sits in a shadow root.
    await popup.addStyleTag({ content: 'iframe { display: none !important; }' });
    await popup.locator('body[data-startup="page ready"]').waitFor();
    await popup.locator('#site-frame').waitFor({ state: 'visible' });
    const toolbar = popup.frameLocator('#site-frame');
    await popup.waitForFunction(() => document.title === 'Education');
    assert.equal(await toolbar.locator('body').evaluate(() => navigator.serviceWorker.controller?.state), 'activated');
    // A launcher page saved before the toolbar put its page frame in a shadow root asks the toolbar's document
    // for the frame by id, and pins a "still loading" bar over the site if it gets nothing.
    assert.deepEqual(await toolbar.locator('body').evaluate(() => [document.getElementById('webgfa-page')?.localName,
      document.querySelector('#webgfa-page'), document.getElementById('toolbar-error')?.id]), ['iframe', null, 'toolbar-error']);
    return toolbar;
  }

  await visit('fresh launcher opens a controlled toolbar and catalog in the popup', async context => {
    await checkHome(await startLauncher(context), launcher);
  });

  await visit('direct bucket visit with a worker and blocked popup opens the toolbar in place', async context => {
    await startLauncher(context);
    const page = await context.newPage();
    await page.addInitScript(() => { window.open = () => null; });
    await page.goto(launcher + '/browse?entry=bucket', { waitUntil: 'commit' });
    await page.waitForURL(launcher + '/toolbar.html#page=' + launcher + '/browse?entry=bucket');
    await checkHome(page, launcher);
  });

  await visit('bucket address without /index.html redirects to the launcher', async context => {
    await startLauncher(context);
    const opener = await context.newPage();
    const [popup] = await Promise.all([
      context.waitForEvent('page'),
      opener.goto(launcher + '/?entry=bucket', { waitUntil: 'commit' }),
    ]);
    assert.equal(opener.url(), launcher + '/index.html');
    assert.equal(await popup.evaluate(() => location.href), 'about:blank');
    // The home page inside the launcher's frame is still the site, not another redirect.
    await checkHome(popup.frameLocator('#site-frame'), launcher);
  });
});
