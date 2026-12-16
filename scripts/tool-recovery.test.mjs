import assert from 'node:assert/strict';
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
