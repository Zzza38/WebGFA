import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test, before, after } from 'node:test';
import { chromium } from 'playwright';
import { readFile } from 'node:fs/promises';

let browser;
before(async () => { browser = await chromium.launch({ executablePath: process.env.CHROME || undefined }); });
after(() => browser?.close());
const origin = 'https://webgfa.test';
const asset = path => readFile(new URL('../static' + path, import.meta.url), 'utf8');

test('Instagram distinguishes a failed account check from logout and offers a direct link', async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    let failure = true;
    await page.context().route('**/*', async route => {
        const url = new URL(route.request().url());
        const path = url.pathname;
        if (url.href === 'https://www.instagram.com/') return route.fulfill({ contentType: 'text/html', body: 'Official tab' });
        if (url.origin !== origin) return route.abort();
        if (path === '/api/spotify-web/me') return failure ? route.fulfill({ status: 503 }) : route.fulfill({ json: { user: null } });
        if (path === '/tools/instagram/') return route.fulfill({ contentType: 'text/html', body: await asset(path + 'index.html') });
        if (['/assets/js/scramjet-app.js', '/tools/instagram/main.js'].includes(path)) {
            return route.fulfill({ contentType: 'text/javascript', body: await asset(path) });
        }
        if (path.endsWith('.css')) return route.fulfill({ contentType: 'text/css', body: await asset(path) });
        return route.abort();
    });
    await page.goto(origin + '/tools/instagram/');
    await page.getByText(/Couldn't check your WebGFA account.*503/).waitFor();
    assert.equal(await page.locator('#gate').isVisible(), false);
    failure = false;
    await page.getByRole('button', { name: 'Try again' }).click();
    await page.locator('#gate').waitFor();
    await page.evaluate(() => {
        document.body.classList.add('scramjet-open');
        document.body.appendChild(document.createElement('iframe')).id = 'instagram-frame';
    });
    const link = page.getByRole('link', { name: /Open instagram.com/ });
    const [tab] = await Promise.all([page.waitForEvent('popup'), link.click()]);
    await tab.waitForLoadState();
    assert.equal(tab.url(), 'https://www.instagram.com/');
    assert.equal(await tab.evaluate(() => window.opener === null && document.referrer === ''), true);
    await tab.close();
});

test('Space Waves resumes a local midgame request once and leaves other requests alone', async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.route('**/*', async route => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/') return route.fulfill({ contentType: 'text/html', body:
            '<script src="/assets/js/space-waves.js"></script><script src="/space-waves/cg-sdk.js"></script>' });
        const body = path.endsWith('/cg-sdk.js') ? `window.CrazyGames = { SDK: { environment: 'local', init: async () => {},
          ad: { renderFakeAd() {}, requestAd(type) { return type; } } } };` : await asset(path);
        return route.fulfill({ contentType: 'text/javascript', body });
    });
    await page.goto(origin);
    assert.deepEqual(await page.evaluate(async () => {
        const sdk = window.CrazyGames.SDK;
        await sdk.init();
        const events = [];
        await sdk.ad.requestAd('MidGame', { adStarted: () => events.push('paused'), adFinished: () => events.push('resume') });
        events.push(await sdk.ad.requestAd('rewarded'));
        return events;
    }), ['resume', 'rewarded']);
});

test('GeForce NOW offers a separate official tab and retry during a stall, but lets a slow frame finish', async t => {
    const page = await browser.newPage({ viewport: { width: 1043, height: 530 } });
    t.after(() => page.close());
    page.setDefaultTimeout(5000);
    await page.clock.install();
    await page.addInitScript(() => {
        Object.defineProperty(navigator, 'serviceWorker', { value: Object.assign(new EventTarget(), {
            register: async () => ({ active: {} }),
        }) });
        window.$scramjetLoadController = () => ({
            ScramjetController: class {
                async init() {}
                createFrame() {
                    const frame = document.createElement('iframe');
                    return Object.assign(new EventTarget(), { frame, go() { frame.src = '/viewer'; } });
                }
            },
        });
        window.BareMux = {
            BareMuxConnection: class {
                async setTransport() {
                    if (location.search === '?stalled') await new Promise(() => {});
                }
            },
            BareClient: class { async fetch() { return new Response(''); } },
        };
    });
    const slow = Promise.withResolvers();
    let attempts = 0;
    await page.context().route('**/*', async route => {
        const url = new URL(route.request().url());
        const path = url.pathname;
        if (url.href === 'https://play.geforcenow.com/mall/') {
            return route.fulfill({ contentType: 'text/html', body: 'Direct NVIDIA tab' });
        }
        if (url.origin !== origin) return route.abort();
        if (path === '/viewer') {
            attempts++;
            if (attempts === 1) await slow.promise;
            return route.fulfill({ contentType: 'text/html', body: 'Terms screen' });
        }
        if (path === '/api/spotify-web/me') return route.fulfill({ json: { user: 'sample' } });
        if (path === '/tools/geforce-now/') return route.fulfill({ contentType: 'text/html', body: await asset(path + 'index.html') });
        if (['/assets/js/scramjet-app.js', '/tools/geforce-now/main.js'].includes(path)) {
            return route.fulfill({ contentType: 'text/javascript', body: await asset(path) });
        }
        if (path.endsWith('.css')) return route.fulfill({ contentType: 'text/css', body: await asset(path) });
        return route.abort();
    });
    await page.goto(origin + '/tools/geforce-now/?to=private', { waitUntil: 'domcontentloaded' });
    await page.locator('#geforce-now-frame').waitFor();
    await page.clock.fastForward(21000);
    await page.getByText(/Still waiting after 20 seconds.*loading the GeForce NOW page/).waitFor();
    await page.locator('#gfn-retry').waitFor();
    const [tab] = await Promise.all([page.waitForEvent('popup'), page.getByRole('link', { name: /Open on NVIDIA/ }).click()]);
    await tab.waitForLoadState();
    assert.equal(tab.url(), 'https://play.geforcenow.com/mall/');
    assert.equal(await tab.evaluate(() => window.opener === null && document.referrer === ''), true);
    await tab.close();
    slow.resolve();
    await page.frameLocator('#geforce-now-frame').getByText('Terms screen').waitFor();
    await page.locator('#gfn-retry').waitFor({ state: 'hidden' });
    // The app's frame is in a shadow root with its own styles. It fills the window under the help bar, and a
    // style added to the tab can't hide it.
    await page.addStyleTag({ content: 'iframe { display: none !important; }' });
    const appFrame = page.locator('#geforce-now-frame');
    assert.equal(await appFrame.isVisible(), true);
    assert.deepEqual(await appFrame.evaluate(el => {
        const box = el.getBoundingClientRect();
        return [el.getRootNode() instanceof ShadowRoot, getComputedStyle(el).borderTopWidth, Math.round(box.width) === innerWidth,
            Math.round(box.bottom) === innerHeight, box.height > innerHeight / 2];
    }), [true, '0px', true, true, true]);
    await page.clock.fastForward(60000);
    assert.equal(attempts, 1);
    assert.equal(await page.evaluate(() => window.WebGFA.scramjetDebugStatus().stage), 'frame loaded');
    assert.equal(await page.locator('#gfn-delay').isVisible(), false);

    await page.goto(origin + '/tools/geforce-now/?stalled');
    await page.waitForFunction(() => window.WebGFA?.scramjetDebugStatus().stage === 'setting transport');
    await page.clock.fastForward(21000);
    await page.getByText(/Still waiting after 20 seconds.*connecting to WebGFA/).waitFor();
    await page.locator('#gfn-retry').click();
    await page.waitForURL(origin + '/tools/geforce-now/');
    await page.frameLocator('#geforce-now-frame').getByText('Terms screen').waitFor();
    assert.equal(attempts, 2);
});

test("an app doesn't open on a sign-in another WebGFA account may have left on the device", async t => {
    const context = await browser.newContext();
    t.after(() => context.close());
    await context.addInitScript(() => {
        // An older worker that can't clear cookies.
        const active = { postMessage: (message, [port]) => port.postMessage({ ok: false, error: 'Unknown request.' }) };
        Object.defineProperty(navigator, 'serviceWorker', { value: Object.assign(new EventTarget(), { register: async () => ({ active }) }) });
        window.$scramjetLoadController = () => ({ ScramjetController: class {
            async init() {}
            createFrame() {
                const frame = document.createElement('iframe');
                return Object.assign(new EventTarget(), { frame, go() { frame.src = '/viewer'; } });
            }
        } });
        window.BareMux = {
            BareMuxConnection: class { async setTransport() {} },
            BareClient: class { async fetch() { return new Response(''); } },
        };
    });
    let script = true;
    await context.route('**/*', async route => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/viewer') return route.fulfill({ contentType: 'text/html', body: 'The app' });
        if (path === '/api/spotify-web/me') return route.fulfill({ json: { user: 'Sample' } });
        if (path === '/api/app-logins') return route.fulfill({ json: { apps: {}, owner: 'sample-id' } });
        if (path === '/tools/instagram/') return route.fulfill({ contentType: 'text/html', body: await asset(path + 'index.html') });
        if (['/assets/js/scramjet-app.js', '/tools/instagram/main.js'].includes(path) || (script && path === '/assets/js/app-logins.js')) {
            return route.fulfill({ contentType: 'text/javascript', body: await asset(path) });
        }
        if (path.endsWith('.css')) return route.fulfill({ contentType: 'text/css', body: await asset(path) });
        return route.abort();
    });
    const visit = async owner => {
        const page = await context.newPage();
        page.setDefaultTimeout(5000);
        await page.addInitScript(owner => {
            if (location.pathname !== '/tools/instagram/') return;
            localStorage.setItem('webgfa-app-sync.owner.instagram', owner);
            localStorage.setItem('webgfa-app-sync.snooze.sample', String(Date.now()));
        }, owner);
        await page.goto(origin + '/tools/instagram/', { waitUntil: 'domcontentloaded' });
        return page;
    };
    let page = await visit('someone');
    await page.getByText(/Instagram didn't start: WebGFA couldn't clear another account's Instagram sign-in/).waitFor();
    assert.equal(await page.locator('#instagram-frame').count(), 0);
    await page.close();
    page = await visit('sample');
    await page.frameLocator('#instagram-frame').getByText('The app').waitFor();
    await page.close();
    // The sync script itself didn't load.
    script = false;
    page = await visit('someone');
    await page.getByText(/Instagram didn't start: WebGFA couldn't check whose Instagram sign-in/).waitFor();
    assert.equal(await page.locator('#instagram-frame').count(), 0);
    await page.close();
    // The name is right, but only the script can check the id beside it. Names get reused.
    page = await visit('sample');
    await page.getByText(/Instagram didn't start: WebGFA couldn't check whose Instagram sign-in/).waitFor();
    await page.close();
    await context.addInitScript(() => localStorage.removeItem('webgfa-app-sync.owner-id.instagram'));
    page = await visit('sample');
    await page.frameLocator('#instagram-frame').getByText('The app').waitFor();
});

test("repairing Scramjet's database leaves the site's own worker alone", async t => {
    // Playwright can't answer the request for a worker's script.
    const server = createServer((request, response) => {
        const script = request.url.endsWith('.js');
        response.writeHead(200, { 'content-type': script ? 'text/javascript' : 'text/html' })
            .end(script ? 'addEventListener("activate", event => event.waitUntil(clients.claim()));' : 'Tool');
    });
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    const context = await browser.newContext();
    t.after(async () => { await context.close(); server.close(); });
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/tools/x/`);
    const source = await asset('/assets/js/scramjet-app.js');
    const start = source.indexOf('const SCRAMJET_STORES');
    const code = source.slice(start, source.indexOf('\n    }\n', source.indexOf('async function repairScramjetDatabase')) + 7);
    for (const own of [false, true]) {
        const result = await page.evaluate(async ([code, own]) => {
            const workers = navigator.serviceWorker;
            await workers.register('/sw.js', { scope: '/' });
            await workers.ready;
            if (own) await workers.register('/scramjet/sw.js', { scope: '/scramjet/' });
            await new Promise(done => { const open = indexedDB.open('$scramjet'); open.onsuccess = () => { open.result.close(); done(); }; });
            await new Function(code + '; return repairScramjetDatabase;')()();
            return [(await workers.getRegistrations()).map(registration => new URL(registration.scope).pathname),
                (await indexedDB.databases()).some(entry => entry.name === '$scramjet')];
        }, [code, own]);
        assert.deepEqual(result, [['/'], false]);
    }
});
