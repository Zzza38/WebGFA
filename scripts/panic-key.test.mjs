// node --test scripts/panic-key.test.mjs (set CHROME to use an existing Chromium install)
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test, before, after } from 'node:test';
import { chromium } from 'playwright';

const site = 'https://panic.test';
const asset = path => readFile(new URL('../static' + path, import.meta.url), 'utf8');
const script = '<!doctype html><script src="/assets/js/panic-key.js"></script>';
let browser;
before(async () => { browser = await chromium.launch({ executablePath: process.env.CHROME || undefined }); });
after(() => browser?.close());

async function open(t, body) {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    t.after(() => page.close());
    page.setDefaultTimeout(5000);
    await page.addInitScript(url => {
        localStorage.setItem('panicKey', JSON.stringify({ code: 'F9' }));
        localStorage.setItem('panicUrl', url);
    }, site + '/left');
    await page.route('**/*', async route => {
        const { pathname } = new URL(route.request().url());
        if (pathname.startsWith('/assets/js/')) return route.fulfill({ contentType: 'text/javascript', body: await asset(pathname) });
        return route.fulfill({ contentType: 'text/html', body: pathname === '/left' ? 'Left' : script + body });
    });
    await page.goto(site + '/');
    return page;
}

const textual = ['text', 'search', 'password', 'number', 'date', 'time', 'email', 'url', 'tel'];
const controls = ['button', 'checkbox', 'color', 'file', 'image', 'radio', 'range', 'reset', 'submit'];

test('a bare panic key stays quiet in anything that is typed in', async t => {
    const page = await open(t, textual.map(type => `<input type="${type}">`).join('') + '<input><textarea></textarea><select><option>One</select><div contenteditable="true">Text</div>');
    const fields = page.locator('input, textarea, select, [contenteditable]');
    for (let i = 0; i < await fields.count(); i++) {
        await fields.nth(i).focus();
        await page.keyboard.press('F9');
    }
    await page.waitForTimeout(200);
    assert.equal(page.url(), site + '/');
});

for (const type of controls) {
    test(`a bare panic key works while a ${type} input has focus`, async t => {
        const page = await open(t, `<input type="${type}" alt="x">`);
        await page.locator('input').focus();
        await page.keyboard.press('F9');
        await page.waitForURL(site + '/left');
    });
}

for (const when of ['while the page loads', 'after the page loaded']) {
    test('the panic key works in a frame filled with document.open() ' + when, async t => {
        const fill = `const frame = document.body.appendChild(document.createElement('iframe'));
            const doc = frame.contentDocument; doc.open(); doc.write('<button>Play</button>'); doc.close();`;
        const page = await open(t, `<body><script>${when.startsWith('while') ? fill : `onload = () => setTimeout(() => { ${fill} }, 50)`}</script>`);
        await page.frameLocator('iframe').getByText('Play').click();
        await page.waitForTimeout(100);
        await page.keyboard.press('F9');
        await page.waitForURL(site + '/left');
    });
}

test('logging a large object is quick, and small ones print as they did', async t => {
    const page = await open(t, '');
    const logged = make => page.evaluate(make => {
        const value = new Function('return ' + make)();
        const start = performance.now();
        console.warn(value);
        return { ms: performance.now() - start, message: WebGFA.debug.events.at(-1).message };
    }, make);
    for (const [make, expected] of [
        ['{ level: 3, tiles: [1, null, undefined, { a: "b" }], on: true, skip: undefined, run() {} }', '{"level":3,"tiles":[1,null,null,{"a":"b"}],"on":true}'],
        ['{ at: new Date(0), link: new URL("https://a.test/x"), map: new Map([[1, 2]]) }', '{"at":"1970-01-01T00:00:00.000Z","link":"https://a.test/x","map":{}}'],
        ['[]', '[]'], ['new TypeError("Nope")', 'TypeError: Nope'], ['new Event("ping")', 'ping event'],
        ['{ token: "abc123", user: "x" }', '{"token":[redacted],"user":"x"}'],
        ['{ position: new Float32Array(30000) }', '{"position":"Float32Array(30000)"}'],
    ]) assert.equal((await logged(make)).message, expected);
    const long = Array.from({ length: 500 }, (_, i) => i);
    assert.equal((await logged(JSON.stringify(long))).message, JSON.stringify(long).slice(0, 300));
    for (const make of [
        'new Uint8Array(20_000_000)', '({ meshes: Array.from({ length: 50 }, () => new Float32Array(30_000)) })',
        'Array.from({ length: 200_000 }, (_, id) => ({ id, x: 1 }))', '(() => { const a = {}; a.self = a; return a; })()',
        '({ size: 1, toJSON() { const end = performance.now() + 500; while (performance.now() < end); return {}; } })',
    ]) {
        const { ms } = await logged(make);
        assert.ok(ms < 100, `${make} took ${ms} ms`);
    }
});
