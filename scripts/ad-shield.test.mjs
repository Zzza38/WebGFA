// node --import tsx --test scripts/ad-shield.test.mjs (set CHROME to use an existing Chromium install)
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { chromium } from 'playwright';
import { shieldGamePage } from '../src/ad-shield.ts';

let browser;
before(async () => { browser = await chromium.launch({ executablePath: process.env.CHROME || undefined }); });
after(() => browser?.close());

async function open(t, body) {
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.route('**/*', route => new URL(route.request().url()).origin === 'https://game.test'
        ? route.fulfill({ contentType: 'text/html', body: shieldGamePage('<!doctype html><head></head><body>' + body + '</body>') })
        : route.abort());
    await page.goto('https://game.test/');
    return page;
}

test('ad frames inside inserted markup are blanked, and other content is left alone', async t => {
    const page = await open(t, '<div id="a"></div><div id="b"></div>');
    const ad = '<iframe src="https://googleads.g.doubleclick.net/pagead/ads"></iframe>';
    assert.deepEqual(await page.evaluate(async ad => {
        document.getElementById('a').innerHTML = ad;
        document.getElementById('b').innerHTML = `<div><p>Text</p><div>${ad}</div><iframe src="/level"></iframe></div>`;
        await new Promise(resolve => setTimeout(resolve, 50));
        return [...document.querySelectorAll('iframe')].map(frame => frame.getAttribute('src'));
    }, ad), ['about:blank', 'about:blank', '/level']);
});

// The snippet from Google's H5 ads documentation: the page defines adBreak and adConfig itself.
const snippet = `window.adsbygoogle = window.adsbygoogle || [];
    var adBreak = adConfig = function(o) { adsbygoogle.push(o); };`;
const library = '<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-1"></script>';
const reward = `window.calls = [];
    adConfig({ preloadAdBreaks: 'on', onReady: () => calls.push('ready') });
    adBreak({ type: 'reward', name: 'coins', beforeReward: show => { calls.push('beforeReward'); show(); },
        adViewed: () => calls.push('adViewed'), adDismissed: () => calls.push('adDismissed'), adBreakDone: () => calls.push('done') });`;
for (const [name, body] of [
    ['after the library', `${library}<script>${snippet}${reward}</script>`],
    ['before the library, so the request is queued', `<script>${snippet}${reward}</script>${library}`],
    ['without the snippet', `${library}<script>${reward}</script>`],
]) {
    test('Google H5 ad requests are answered ' + name, async t => {
        const page = await open(t, body);
        await page.waitForFunction(() => window.calls.includes('done'), null, { timeout: 3000 });
        assert.deepEqual(await page.evaluate(() => calls), ['ready', 'beforeReward', 'adViewed', 'done']);
        assert.equal(await page.evaluate(() => adsbygoogle.push({})), 0);
    });
}

test('a Poki game hears that the ad starts before it hears that the ad is over', async t => {
    const page = await open(t, '<script src="https://game-cdn.poki.com/scripts/v2/poki-sdk.js"></script>');
    assert.deepEqual(await page.evaluate(async () => {
        const log = [];
        const mute = () => log.push('mute');
        log.push(await PokiSDK.commercialBreak(mute), await PokiSDK.rewardedBreak(mute), await PokiSDK.rewardedBreak({ onStart: mute }));
        log.push(await PokiSDK.commercialBreak(() => { throw new Error('a game callback that fails'); }));
        log.push(await PokiSDK.commercialBreak(), await PokiSDK.rewardedBreak());
        return log.map(String);
    }), ['mute', 'mute', 'mute', 'undefined', 'true', 'true', 'undefined', 'undefined', 'true']);
});
