// node --test scripts/toolbar.test.mjs (set CHROME to use an existing Chromium install)
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test, before, after } from 'node:test';
import { chromium } from 'playwright';

const base = 'https://toolbar.test';
const asset = path => readFile(new URL('../static' + path, import.meta.url), 'utf8');
const panic = '<script src="/assets/js/panic-key.js"></script>';
const toolbar = (await asset('/toolbar.html')).replace('<head>', '<head>' + panic.replace('<script', '<script defer'));
const navigation = '/assets/js/about-blank-navigation.js';
let browser;
before(async () => { browser = await chromium.launch({ executablePath: process.env.CHROME || undefined }); });
after(() => browser?.close());

async function open(t, { fail, wait, nested, font, blockStorage } = {}) {
    const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 900, height: 430 } });
    t.after(() => page.close());
    page.setDefaultTimeout(10000);
    if (wait) await page.clock.install();
    if (blockStorage) await page.addInitScript(() => {
        for (const name of ['localStorage', 'sessionStorage']) Object.defineProperty(window, name, { get() { throw new DOMException('Access is denied', 'SecurityError'); } });
    });
    else await page.addInitScript(url => {
        localStorage.setItem('webgfa-toolbar-tour-v1', '1');
        localStorage.setItem('panicKey', JSON.stringify({ code: 'Backquote' }));
        localStorage.setItem('panicUrl', url);
    }, base + '/left');
    await page.route('**/*', async route => {
        const { pathname, origin } = new URL(route.request().url());
        if (origin !== base) return font ? font(route) : route.abort();
        const html = body => route.fulfill({ body: '<!doctype html>' + body, contentType: 'text/html' });
        if (pathname === '/shell') return html('<iframe id="site-frame" src="/toolbar.html" style="width:100%;height:380px"></iframe>');
        if (pathname === '/toolbar.html') return route.fulfill({ body: toolbar, contentType: 'text/html' });
        if (pathname === '/') return html(panic + '<button>Play</button>');
        if (pathname === '/left') return html('Left');
        if (pathname === fail) return route.abort();
        if (pathname === navigation && wait) await wait;
        if (pathname === navigation && fail === 'runtime') {
            return route.fulfill({ contentType: 'text/javascript', body: 'throw Error("private-message token=hunter2 for someone@example.com")' });
        }
        if (pathname === '/assets/css/about-blank.css') {
            return route.fulfill({ contentType: 'text/css', body: await asset(pathname) });
        }
        if ([navigation, '/assets/js/offline-catalog.js', '/assets/js/panic-key.js', '/assets/js/frame-debug.js'].includes(pathname)) {
            return route.fulfill({ contentType: 'text/javascript', body: await asset(pathname) });
        }
        if (pathname.endsWith('.js')) return route.fulfill({ contentType: 'text/javascript', body: '' });
        return route.fulfill({ json: { base: {} } });
    });
    await page.goto(base + (nested ? '/shell' : '/toolbar.html'), { waitUntil: 'commit' });
    return page;
}

test('the toolbar keeps its normal leave prompt but the panic key exits the entire nested tab without it', async t => {
    const page = await open(t, { nested: true });
    const shell = page.frameLocator('#site-frame');
    await shell.locator('html[data-toolbar-ready=true] nav.toolbar').waitFor();
    await shell.frameLocator('#webgfa-page').getByText('Play').click();
    const dialogs = [];
    page.on('dialog', async dialog => { dialogs.push(dialog.type()); await dialog.dismiss(); });
    await page.evaluate(() => location.replace('/left'));
    assert.deepEqual(dialogs, ['beforeunload']);
    await shell.frameLocator('#webgfa-page').getByText('Play').click();
    await page.keyboard.press('Backquote');
    await page.waitForURL(base + '/left');
    assert.deepEqual(dialogs, ['beforeunload']);
});

// The tab that about-blank.js opens: an about:blank page whose only content is the toolbar's frame.
async function openCloak(t) {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    t.after(() => context.close());
    context.setDefaultTimeout(10000);
    await context.addInitScript(url => {
        try {
            localStorage.setItem('webgfa-toolbar-tour-v1', '1');
            localStorage.setItem('panicKey', JSON.stringify({ code: 'Backquote' }));
            localStorage.setItem('panicUrl', url);
        } catch { /* The page the opener leaves for. */ }
    }, base + '/left');
    await context.route('**/*', async route => {
        const { pathname, origin } = new URL(route.request().url());
        const html = body => route.fulfill({ body: '<!doctype html>' + body, contentType: 'text/html' });
        if (origin !== base) return route.abort();
        if (pathname === '/cloak') return html('<script type="module" src="/assets/js/about-blank.js"></script>');
        if (pathname === '/toolbar.html') return route.fulfill({ body: toolbar, contentType: 'text/html' });
        if (/\.(?:js|css)$/.test(pathname)) return route.fulfill({ contentType: pathname.endsWith('.js') ? 'text/javascript' : 'text/css', body: await asset(pathname) });
        if (pathname.startsWith('/api/')) return route.fulfill({ json: {} });
        return html(pathname === '/left' ? 'Left' : panic + '<button>Play</button>');
    });
    const opener = await context.newPage();
    const popup = opener.waitForEvent('popup');
    await opener.goto(base + '/cloak', { waitUntil: 'commit' });
    const tab = await popup;
    await tab.frameLocator('#site-frame').locator('html[data-toolbar-ready=true] nav.toolbar').waitFor();
    assert.equal(tab.url(), 'about:blank');
    assert.equal(await tab.evaluate(() => document.activeElement === document.body), true, 'nobody has clicked in the page yet');
    return tab;
}

test('the panic key works in a new cloak tab before anyone clicks in it', async t => {
    const tab = await openCloak(t);
    const dialogs = [];
    tab.on('dialog', async dialog => { dialogs.push(dialog.type()); await dialog.accept(); });
    await tab.keyboard.press('Backquote');
    await tab.waitForURL(base + '/left');
    assert.deepEqual(dialogs, []);
});

test('the debug shortcut opens and closes the menu in a new cloak tab, also after the toolbar reloads', async t => {
    const tab = await openCloak(t);
    const menu = tab.locator('#webgfa-debug-overlay');
    for (const reload of [false, true]) {
        if (reload) {
            const toolbar = tab.frames().find(frame => frame.url().includes('/toolbar.html'));
            await toolbar.evaluate(() => { window.onbeforeunload = null; document.documentElement.dataset.toolbarReady = 'old'; location.reload(); });
            await tab.frameLocator('#site-frame').locator('html[data-toolbar-ready=true] nav.toolbar').waitFor();
            await tab.evaluate(() => document.activeElement.blur());
        }
        await tab.keyboard.press('Control+Alt+Shift+D');
        await menu.waitFor();
        await tab.keyboard.press('Control+Alt+Shift+D');
        await menu.waitFor({ state: 'detached' });
    }
    await tab.keyboard.press('Backquote');
    await tab.waitForURL(base + '/left');
});

test('the panic key works in a launcher page around the toolbar before anyone clicks', async t => {
    const page = await open(t, { nested: true });
    await page.frameLocator('#site-frame').locator('html[data-toolbar-ready=true] nav.toolbar').waitFor();
    await page.keyboard.press('Backquote');
    await page.waitForURL(base + '/left');
});

test('a bare panic key leaves from the report form, but not while typing its note', async t => {
    const page = await open(t);
    await page.locator('html[data-toolbar-ready=true] nav.toolbar').waitFor();
    await page.frameLocator('#webgfa-page').getByText('Play').waitFor();
    await page.locator('#page-report').click();
    await page.locator('#report-note').click();
    await page.keyboard.press('Backquote');
    assert.equal(await page.locator('#report-note').inputValue(), '`');
    await page.locator('#report-panel .report-close').click();
    await page.locator('#page-report').click();
    assert.equal(await page.evaluate(() => document.activeElement.type), 'radio');
    await page.keyboard.press('Backquote');
    await page.waitForURL(base + '/left');
});

for (const [fail, reason] of [
    [navigation, 'about-blank-navigation.js'],
    ['/assets/css/about-blank.css', 'about-blank.css'],
    ['runtime', 'Startup failed at line'],
]) {
    test('toolbar diagnostics and usable page after failure of ' + fail, async t => {
        const page = await open(t, { fail });
        const bar = page.locator('#toolbar-error');
        await bar.waitFor();
        assert.ok((await bar.innerText()).includes(reason));
        await page.frameLocator('#webgfa-page').getByText('Play').click();
        await bar.getByText('Debug info').click();
        await page.waitForFunction(() => document.querySelector('#webgfa-debug-overlay textarea')?.value.includes('Toolbar:'));
        const report = await page.locator('#webgfa-debug-overlay textarea').inputValue();
        assert.ok(report.includes(reason));
        // Error text is kept so reports are useful, but secrets in it are redacted.
        if (fail === 'runtime') assert.ok(report.includes('private-message token=[redacted]'));
        assert.ok(!/hunter2|someone@example\.com/.test(report));
    });
}

test('a blocked external font does not trigger the fallback, even after the startup deadline', async t => {
    const page = await open(t, { wait: Promise.resolve() });
    await page.locator('html[data-toolbar-ready=true] nav.toolbar').waitFor();
    await page.clock.fastForward(16000);
    assert.equal(await page.locator('#toolbar-error').isVisible(), false);
    assert.equal(await page.locator('nav.toolbar').isVisible(), true);
});

test('a font host that never answers does not hold back the toolbar', async t => {
    const asked = [];
    const page = await open(t, { font: route => { asked.push(route.request().url()); } });
    await page.locator('html[data-toolbar-ready=true] nav.toolbar').waitFor();
    assert.equal(asked.length, 1, 'the font is still requested');
    assert.match(asked[0], /^https:\/\/fonts\.googleapis\.com\/css2\?family=Bricolage\+Grotesque.*Martian\+Mono/);
});

test('the font stylesheet applies once it loads', async t => {
    const page = await open(t, { font: route => route.fulfill({ contentType: 'text/css', body: ':root { --font-loaded: yes }' }) });
    await page.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue('--font-loaded').trim() === 'yes');
});

test('the toolbar starts when the browser blocks site storage', async t => {
    const page = await open(t, { blockStorage: true });
    await page.locator('html[data-toolbar-ready=true] nav.toolbar').waitFor();
    assert.equal(await page.locator('#toolbar-error').isVisible(), false);
    await page.frameLocator('#webgfa-page').getByText('Play').click();
});

test('the cloak tab gets its page when the browser blocks site storage', async t => {
    const page = await open(t, { blockStorage: true });
    await page.route(base + '/cloak', route => route.fulfill({ contentType: 'text/html', body: '<script type="module" src="/assets/js/about-blank.js"></script>' }));
    for (const name of ['about-blank', 'taste-visit']) {
        await page.route(`${base}/assets/js/${name}.js`, async route => route.fulfill({ contentType: 'text/javascript', body: await asset(`/assets/js/${name}.js`) }));
    }
    const popup = page.waitForEvent('popup');
    await page.goto(base + '/cloak', { waitUntil: 'commit' });
    const tab = await popup;
    t.after(() => tab.close());
    await tab.locator('#site-frame').waitFor({ state: 'attached' });
});

test('a delayed toolbar replaces the timeout notice without reloading the page', async t => {
    const gate = Promise.withResolvers();
    const page = await open(t, { wait: gate.promise });
    const game = page.frameLocator('#webgfa-page').getByText('Play');
    await game.evaluate(button => { button.dataset.active = 'yes'; });
    await page.locator('#toolbar-script').waitFor({ state: 'attached' });
    await page.clock.fastForward(16000);
    await page.getByText(/Still waiting for about-blank-navigation.js/).waitFor();
    gate.resolve();
    await page.locator('nav.toolbar').waitFor();
    assert.equal(await page.locator('#toolbar-error').isVisible(), false);
    assert.equal(await game.getAttribute('data-active'), 'yes');
});

test('the trophy opens scores without unloading a supported game and disappears on navigation', async t => {
    const page = await open(t);
    await page.route(base + '/game', route => route.fulfill({ contentType: 'text/html',
        body: '<script data-save-game="Space%20Waves"></script><input value="active">' }));
    await page.route(base + '/api/leaderboards/public/resolve?game=Space+Waves', route =>
        route.fulfill({ json: { title: 'Space Waves', url: '/leaderboards/space-waves/' } }));
    await page.route(base + '/leaderboards/space-waves/', route => route.fulfill({ contentType: 'text/html', body: 'Scores' }));
    await page.locator('html[data-toolbar-ready=true] nav.toolbar').waitFor();
    const frame = page.locator('#webgfa-page');
    await frame.evaluate(el => el.src = '/game');
    const input = page.frameLocator('#webgfa-page').locator('input');
    await input.fill('still playing');
    const button = page.getByRole('button', { name: 'Space Waves leaderboard' });
    await button.press('Enter');
    const scores = page.frameLocator('#leaderboard-panel iframe');
    await scores.getByText('Scores').waitFor();
    // The scores frame is in a shadow root like the page frame: a style added to the tab can't hide or shrink it.
    await page.addStyleTag({ content: 'iframe { display: none !important; width: 10px !important; }' });
    const board = page.locator('#leaderboard-panel iframe');
    assert.equal(await board.count(), 1);
    const boardBox = await board.boundingBox();
    assert.ok(boardBox.width > 600 && boardBox.height > 250, `the scores fill their panel (${boardBox.width}x${boardBox.height})`);
    assert.equal(await board.evaluate(frame => getComputedStyle(frame).borderTopWidth), '0px');
    await scores.getByText('Scores').click();
    await page.keyboard.press('Escape');
    await page.locator('#leaderboard-panel').waitFor({ state: 'hidden' });
    // The dialog hides before its close event removes the scores frame.
    await board.waitFor({ state: 'detached' });
    assert.equal(await input.inputValue(), 'still playing');
    await page.setViewportSize({ width: 320, height: 620 });
    await button.click();
    await scores.getByText('Scores').waitFor();
    assert.equal(await board.count(), 1, 'reopening makes one frame, not a second');
    await page.getByRole('button', { name: 'Close leaderboard' }).click();
    await board.waitFor({ state: 'detached' });
    await frame.evaluate(el => el.src = '/');
    await button.waitFor({ state: 'hidden' });
});

test('the page frame sits in a shadow root that styles added to the tab cannot reach', async t => {
    const page = await open(t);
    await page.route(base + '/plain', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><button>Plain</button>' }));
    await page.locator('html[data-toolbar-ready=true] nav.toolbar').waitFor();
    const frame = page.locator('#webgfa-page');
    const box = async () => { const { width, height } = await frame.boundingBox(); return [Math.round(width), Math.round(height)]; };
    const navHeight = Math.round((await page.locator('nav.toolbar').boundingBox()).height);
    assert.deepEqual(await box(), [900, 430 - navHeight], 'the frame fills the window under the toolbar');
    // What a school filter extension does: a rule that hides or shrinks every iframe on the page.
    await page.addStyleTag({ content: 'iframe { display: none !important; width: 10px !important; height: 10px !important; }' });
    assert.equal(await frame.isVisible(), true);
    assert.deepEqual(await box(), [900, 430 - navHeight]);
    assert.deepEqual(await frame.evaluate(el => [getComputedStyle(el).borderTopWidth, el.getRootNode() instanceof ShadowRoot,
        el.getRootNode().host.id, document.querySelectorAll('iframe').length]), ['0px', true, 'webgfa-page-host', 0]);
    // The toolbar still sits above the frame's place in the page, not inside the frame's root.
    assert.equal(await page.evaluate(() => document.querySelector('nav.toolbar').nextElementSibling.id), 'webgfa-page-host');

    // A script error long after startup is not a startup failure.
    await page.evaluate(() => { setTimeout(() => { throw new Error('later'); }); });
    await page.waitForTimeout(200);
    assert.equal(await page.locator('#toolbar-error').isVisible(), false);
    assert.equal(await page.locator('nav.toolbar').isVisible(), true);

    // A page with no copy of the panic key script still has it, through the toolbar's copy.
    await frame.evaluate(el => { el.src = '/plain'; });
    await page.frameLocator('#webgfa-page').getByText('Plain').click();
    assert.equal(await page.frameLocator('#webgfa-page').locator('body').evaluate(() => typeof window.WebGFA), 'undefined');
    await page.keyboard.press('Backquote');
    await page.waitForURL(base + '/left');
});
