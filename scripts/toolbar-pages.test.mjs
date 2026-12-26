// node --test scripts/toolbar-pages.test.mjs (set CHROME to use an existing Chromium install)
// What the toolbar does with the page in its frame: history, search, reports, save states, scores, colors, the
// account's cloak and the site-wide reload. Every site script is the real one; the server's answers are made up.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test, before, after } from 'node:test';
import { chromium } from 'playwright';

const base = 'https://toolbar.test';
const outside = 'https://outside.test';
const asset = path => readFile(new URL('../static' + path, import.meta.url), 'utf8');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
let browser;
before(async () => { browser = await chromium.launch({ executablePath: process.env.CHROME || undefined }); });
after(() => browser?.close());

// `pages` maps a path (or a full address on another site) to HTML, a JSON object, or a function that gets the route.
async function open(t, { pages = {}, head = '', assets = '', storage = {}, tour = false, clock = false, viewport = { width: 1000, height: 600 } } = {}) {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    if (clock) await page.clock.install();
    await page.addInitScript(({ values, tour }) => {
        if (sessionStorage.getItem('prepared')) return;
        sessionStorage.setItem('prepared', '1');
        if (!tour) localStorage.setItem('webgfa-toolbar-tour-v1', '1');
        for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value);
    }, { values: storage, tour });
    const toolbar = (await asset('/toolbar.html')).replace('<head>', '<head><script src="/assets/js/panic-key.js" defer></script>' + head)
        .replace('<!-- toolbar-assets -->', assets);
    const requests = [];
    await context.route('**/*', async route => {
        const url = new URL(route.request().url());
        requests.push({ method: route.request().method(), path: url.pathname, search: url.search, body: route.request().postData() });
        const answer = pages[url.origin === base ? url.pathname : url.origin + url.pathname];
        if (typeof answer === 'function') return answer(route);
        if (typeof answer === 'string') return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' + answer });
        if (answer) return route.fulfill({ json: answer });
        if (url.origin !== base) return route.abort();
        if (url.pathname === '/toolbar.html') return route.fulfill({ contentType: 'text/html', body: toolbar });
        if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Home</title><h1>Home</h1>' });
        if (/^\/assets\/.*\.(?:js|css)$/.test(url.pathname)) {
            return route.fulfill({ contentType: url.pathname.endsWith('.js') ? 'text/javascript' : 'text/css', body: await asset(url.pathname) });
        }
        if (url.pathname === '/api/getGames') return route.fulfill({ json: { base: { Slope: '/games/slope/', 'Space Waves': '/games/space/' } } });
        if (url.pathname === '/api/getTools') return route.fulfill({ json: { base: { Outside: outside + '/tool' } } });
        if (url.pathname === '/api/get-user') return route.fulfill({ json: { user: 'guest' } });
        return route.fulfill({ status: 404, json: {} });
    });
    await page.goto(base + '/toolbar.html');
    await page.locator('html[data-toolbar-ready=true] nav.toolbar').waitFor();
    const frame = page.frameLocator('#webgfa-page');
    const address = () => page.frames().find(each => each.parentFrame() === page.mainFrame())?.url();
    const at = async url => {
        for (let i = 0; i < 100 && address() !== url; i++) await wait(50);
        assert.equal(address(), url);
    };
    const go = async path => {
        // Opening a page in a frame that is still loading replaces the one there, in the browser's own history as well.
        await page.waitForFunction(() => {
            const page = document.getElementById('webgfa-page').contentDocument;
            return !page || page.readyState === 'complete';
        });
        await page.evaluate(path => { document.getElementById('webgfa-page').src = path; }, path);
        await at(new URL(path, base).href);
    };
    return { page, frame, requests, at, go, back: page.locator('#page-back') };
}

/* ---------- Back and Forward ---------- */

test('Back leaves a page that rewrites its own address after it loads', async t => {
    const { page, at, go, back } = await open(t, { pages: {
        '/board/': '<script>onload = () => setTimeout(() => history.replaceState(null, "", "/board/?cat=Hard"), 80)</script>Board',
    } });
    await at(base + '/');
    await go('/board/');
    await at(base + '/board/?cat=Hard');
    await wait(100);
    await back.click();
    await at(base + '/');
    await wait(300);
    await at(base + '/');
    assert.equal(await back.isDisabled(), true);
    // Forward goes to the address the page settled on.
    await page.locator('#page-forward').click();
    await at(base + '/board/?cat=Hard');
});

test('Back steps through pages a page adds itself, and through the pages of a proxied app', async t => {
    const { page, frame, at, go, back } = await open(t, { pages: {
        '/pushes/': '<button onclick="history.pushState(null, \'\', \'/pushes/?n=1\')">Next</button>',
        '/app/': '<button onclick="history.replaceState(null, \'\', \'/app/?to=\' + (location.search ? \'b\' : \'a\'))">Open</button>',
    } });
    await at(base + '/');
    await go('/pushes/');
    await frame.getByText('Next').click();
    await at(base + '/pushes/?n=1');
    await back.click();
    await at(base + '/pushes/');
    await go('/app/');
    await frame.getByText('Open').click();
    await at(base + '/app/?to=a');
    await frame.getByText('Open').click();
    await at(base + '/app/?to=b');
    await back.click();
    await at(base + '/app/?to=a');
    await frame.getByText('Open').waitFor();
    await back.click();
    await at(base + '/pushes/');
    assert.equal(await page.locator('#page-forward').isDisabled(), false);
});

test('leaving a page before it finishes loading keeps it in the list', async t => {
    let slow = false;
    const { page, frame, at, go, back } = await open(t, { pages: {
        '/first/': '<a href="/second/">On</a><img src="/slow.png">', '/second/': 'Second',
        '/slow.png': async route => { if (slow) await wait(3000); await route.fulfill({ status: 404 }).catch(() => {}); },
    } });
    await at(base + '/');
    await go('/first/');
    await page.waitForFunction(() => !document.getElementById('page-back').disabled);
    await go('/second/');
    await frame.getByText('Second').waitFor();
    await page.waitForFunction(() => document.getElementById('webgfa-page').contentDocument.readyState === 'complete');
    slow = true;
    await back.click();
    await at(base + '/first/');
    await frame.getByText('On').click();
    await at(base + '/second/');
    await page.waitForFunction(() => document.getElementById('webgfa-page').contentDocument.readyState === 'complete');
    await back.click();
    await at(base + '/first/');
});

test('Back returns to the page whose link opened another site', async t => {
    const form = outside + '/form';
    const { page, frame, at, go, back } = await open(t, { pages: {
        '/': `<a href="${form}">Request a game</a>`, [form]: 'Form', '/settings/': 'Settings',
        // An outside tool that the toolbar opens itself, and that moves on to another page by script.
        [outside + '/tool']: '<script>setTimeout(() => location.replace("/tool-2"), 50)</script>', [outside + '/tool-2']: 'Tool',
    } });
    await at(base + '/');
    await frame.getByText('Request a game').click();
    await frame.getByText('Form').waitFor();
    await page.waitForFunction(() => !document.getElementById('page-back').disabled);
    await back.click();
    await at(base + '/');
    await go('/settings/');
    await page.locator('#page-home').click();
    await at(base + '/');
    await frame.getByText('Request a game').click();
    await at(form);
    await frame.getByText('Form').waitFor();
    await back.click();
    await at(base + '/');
    await frame.getByText('Request a game').waitFor();
    await back.click();
    await at(base + '/settings/');
    await page.locator('#page-forward').click();
    await at(base + '/');
    await page.locator('#catalog-search').fill('outside');
    await page.keyboard.press('Enter');
    await at(outside + '/tool-2');
    await frame.getByText('Tool').waitFor();
    await back.click();
    await at(base + '/');
});

test('Back still steps through an app after its leave prompt kept it open', async t => {
    const { page, frame, at, go, back } = await open(t, { pages: {
        '/app/': `<button onclick="const n = Number(new URLSearchParams(location.search).get('to')) + 1; history.replaceState(null, '', '/app/?to=' + n)">Open</button>
            <a href="/settings/">Settings</a><script>onbeforeunload = event => { if (!window.leave) event.preventDefault(); }</script>`,
        '/settings/': 'Settings page',
    } });
    let prompts = 0;
    page.on('dialog', async dialog => { prompts++; await dialog.dismiss(); });
    await at(base + '/');
    await go('/app/?to=1');
    const next = async n => {
        await frame.getByText('Open').click();
        await at(base + '/app/?to=' + n);
    };
    await next(2);
    await page.locator('#page-home').click();
    await next(3);
    await next(4);
    await back.click(); // Stays open again.
    await next(5);
    assert.equal(prompts, 2);
    await frame.getByText('Open').evaluate(() => { window.leave = true; });
    await back.click();
    await at(base + '/app/?to=4');
    await frame.getByText('Open').waitFor();
    // A canceled Back must not put the next page in its place in the list either.
    await back.click();
    for (let i = 0; i < 100 && prompts < 3; i++) await wait(20);
    assert.equal(prompts, 3);
    await frame.getByText('Open').evaluate(() => { window.leave = true; });
    await frame.getByText('Settings').click();
    await at(base + '/settings/');
    await frame.getByText('Settings page').waitFor();
    await back.click();
    await at(base + '/app/?to=4');
});

/* ---------- Search ---------- */

test('a suggested game opens without waiting for the click to be logged', async t => {
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const { page, at, requests } = await open(t, { pages: {
        '/games/slope/': 'Slope',
        '/api/recommendations': { search: [{ name: 'Slope', url: '/games/slope/', kind: 'Game', group: 'favorite', lane: 'x' }] },
        '/api/recommendation-event': async route => { await held; await route.fulfill({ json: {} }).catch(() => {}); },
    } });
    t.after(release);
    await at(base + '/');
    await page.locator('#catalog-search').click();
    await page.getByRole('option', { name: 'Slope' }).click();
    await wait(300);
    assert.equal(await page.locator('#webgfa-page').getAttribute('src'), base + '/games/slope/');
    const sent = requests.filter(request => request.path === '/api/recommendation-event');
    assert.deepEqual(sent.map(request => JSON.parse(request.body).name), ['Slope']);
});

test('the toolbar takes its game and tool lists from the addresses the server names', async t => {
    const { page, requests } = await open(t, {
        head: '<meta name="webgfa-catalog" data-games="/api/getGames?v=g1" data-tools="/api/getTools?v=t1">',
    });
    await page.locator('#catalog-search').fill('slope');
    await page.getByRole('option', { name: 'Slope' }).waitFor();
    const lists = requests.filter(request => /^\/api\/get(?:Games|Tools)$/.test(request.path)).map(request => request.path + request.search);
    assert.ok(lists.includes('/api/getGames?v=g1') && lists.includes('/api/getTools?v=t1'), lists.join());
});

test('the first-visit tour waits until a new player is done typing in search', async t => {
    const { page, at } = await open(t, { tour: true, pages: { '/games/slope/': 'Slope' } });
    await page.locator('#catalog-search').click();
    await page.keyboard.type('slo');
    await wait(1500);
    assert.equal(await page.locator('.tour').count(), 0);
    await page.keyboard.type('pe');
    assert.equal(await page.locator('#catalog-search').inputValue(), 'slope');
    await page.keyboard.press('Enter');
    await at(base + '/games/slope/');
    await page.locator('.tour').waitFor();
    await at(base + '/games/slope/');
});

test('search results stay inside a narrow window', async t => {
    const { page } = await open(t);
    // Stand-ins for the buttons that signed-in players and Quasar users have.
    await page.evaluate(() => {
        for (const id of ['page-quasar', 'page-leaderboard']) document.getElementById(id).hidden = false;
        const messages = Object.assign(document.createElement('button'), { className: 'wgf-trigger--toolbar' });
        document.querySelector('nav.toolbar').append(messages);
    });
    for (const quasar of [true, false]) for (const width of [320, 480, 500, 560, 640, 660, 1000]) {
        await page.evaluate(show => { document.getElementById('page-quasar').hidden = !show; }, quasar);
        await page.setViewportSize({ width, height: 500 });
        await page.locator('#catalog-search').fill('s');
        const box = await page.locator('.search-panel').boundingBox();
        assert.ok(box.x >= 0 && box.x + box.width <= width, `${width} px: ${box.x} to ${box.x + box.width}`);
        const input = await page.locator('#catalog-search').boundingBox();
        assert.ok(box.y >= input.y + input.height, `${width} px: the results are under the search box`);
        if (process.env.TOOLBAR_SCREENSHOTS) await page.screenshot({ path: `${process.env.TOOLBAR_SCREENSHOTS}/search-${width}${quasar ? '-quasar' : ''}.png` });
    }
});

/* ---------- Reports ---------- */

test('a finished report leaves a second one alone', async t => {
    const answers = [];
    const { page, at, go } = await open(t, { pages: {
        '/games/slope/': '<title>Slope</title>',
        '/api/report-game': route => new Promise(resolve => answers.push(async status => {
            await route.fulfill({ status, json: status === 200 ? {} : { error: 'Too many reports.' } });
            resolve();
        })),
    } });
    await at(base + '/');
    await go('/games/slope/');
    const panel = page.locator('#report-panel');
    const status = panel.locator('.report-status');
    const note = panel.locator('#report-note');
    const send = async () => {
        const count = answers.length;
        await page.locator('.report-send').click();
        while (answers.length === count) await wait(20);
    };
    const reopen = async text => {
        await panel.locator('.report-close').click();
        await page.locator('#page-report').click();
        await note.fill(text);
    };
    await page.locator('#page-report').click();
    await send();
    // Answered after the panel was closed and opened again.
    await reopen('The second problem');
    await answers[0](200);
    await wait(2000);
    assert.equal(await panel.isVisible(), true);
    assert.deepEqual([await note.inputValue(), await status.textContent()], ['The second problem', '']);
    await send();
    await reopen('The third problem');
    await answers[1](429);
    await wait(300);
    assert.equal(await status.textContent(), '');
    // Answered first, then closed and opened again before the thanks went away.
    await send();
    await answers[2](200);
    await status.getByText("Thanks! We'll take a look.").waitFor();
    await reopen('The fourth problem');
    await wait(2000);
    assert.deepEqual([await panel.isVisible(), await note.inputValue()], [true, 'The fourth problem']);
    // The last one still closes by itself.
    await send();
    await answers[3](200);
    await panel.waitFor({ state: 'hidden' });
});

/* ---------- Save states ---------- */

const game = (user = 'guest', extra = '') => `<head><meta name="webgfa-user" content="${user}"><title>Slope</title></head>
    <button>Play</button><script data-save-game="Slope"></script><script>localStorage.setItem("slope-best", "7");${extra}</script>`;

async function saveState({ page }) {
    await page.locator('#page-states').click();
    await page.locator('.states-save').click();
    await page.locator('.states-status.is-done').waitFor();
}

test('loading a save state leaves nothing in the browser history', async t => {
    const site = await open(t, { pages: { '/games/slope/': game() } });
    const { page, frame, at, go } = site;
    await at(base + '/');
    await go('/games/slope/');
    await saveState(site);
    const length = () => page.evaluate(() => history.length);
    const before = await length();
    await page.locator('.states-load').click();
    await page.locator('.states-load').click();
    await page.locator('.states-status').getByText(/^Loaded/).waitFor();
    await frame.getByText('Play').waitFor();
    assert.equal(await length(), before);
    await page.evaluate(() => history.back());
    await at(base + '/');
});

test('a game that keeps its leave prompt open does not lock the Save states panel', async t => {
    const site = await open(t, { pages: { '/games/slope/': game('guest', 'onbeforeunload = event => event.preventDefault();') } });
    const { page, frame, at, go } = site;
    await at(base + '/');
    await go('/games/slope/');
    await frame.getByText('Play').click();
    await saveState(site);
    let accept = false;
    let prompts = 0;
    page.on('dialog', async dialog => {
        prompts++;
        // Longer than the limit, which must not count the time the prompt is up.
        if (accept) await wait(3500);
        await (accept ? dialog.accept() : dialog.dismiss());
    });
    await frame.getByText('Play').evaluate(button => { button.dataset.running = 'yes'; });
    await page.getByRole('button', { name: 'Load', exact: true }).click();
    await page.getByRole('button', { name: 'Load it' }).click();
    await page.locator('.states-status.is-error').getByText(/is still open, so nothing was loaded/).waitFor();
    assert.equal(await frame.getByText('Play').getAttribute('data-running'), 'yes');
    accept = true;
    await page.getByRole('button', { name: 'Load it' }).click();
    await page.locator('.states-status.is-done').getByText(/^Loaded/).waitFor();
    assert.equal(prompts, 2);
    await frame.getByText('Play').waitFor();
    await at(base + '/games/slope/');
    assert.equal(await frame.getByText('Play').getAttribute('data-running'), null);
    await page.locator('.states-close').click();
    await page.locator('#states-panel').waitFor({ state: 'hidden' });
});

test('Save states follows sign-ins and sign-outs made in the page frame', async t => {
    let user = 'guest';
    const { page, at, go, requests } = await open(t, {
        head: '<meta name="webgfa-user" content="guest">',
        storage: { 'webgfa.saves': JSON.stringify({ v: 1, baselineAt: 1, synced: { alice: { Slope: 'h1' } } }) },
        pages: {
            '/games/slope/': route => route.fulfill({ contentType: 'text/html', body: game(user) }),
            '/api/get-user': route => route.fulfill({ json: { user } }),
        },
    });
    await at(base + '/');
    await go('/games/slope/');
    const heading = page.locator('.states-game');
    const show = async () => {
        await page.locator('#page-states').click();
        await heading.getByText(/^Slope/).waitFor();
        const text = await heading.textContent();
        await page.locator('.states-close').click();
        return text;
    };
    assert.match(await show(), /saved in this browser only/);
    user = 'alice';
    await go('/');
    await go('/games/slope/');
    assert.equal(await show(), 'Slope');
    await page.locator('#page-states').click();
    await page.locator('.states-save').click();
    for (let i = 0; i < 60 && !requests.some(request => request.path === '/api/saves/states'); i++) await wait(50);
    const sent = requests.find(request => request.method === 'POST' && request.path === '/api/saves/states');
    assert.ok(sent, 'the state goes to the account');
    await page.locator('.states-status.is-error').waitFor(); // The stand-in server has nowhere to put it.
    await page.locator('.states-close').click();
    user = 'guest';
    await go('/');
    await go('/games/slope/');
    assert.match(await show(), /saved in this browser only/);
});

test('Save states stops when another account signed in after the page opened', async t => {
    const { page, at, go } = await open(t, {
        head: '<meta name="webgfa-user" content="guest">',
        pages: { '/games/slope/': game('alice'), '/api/get-user': { user: 'bob' } },
    });
    await at(base + '/');
    await go('/games/slope/');
    await page.locator('#page-states').click();
    await page.getByText('A different account is signed in now. Reload the page and try again.').waitFor();
    assert.equal(await page.locator('.states-form').isVisible(), false);
    assert.equal(await page.evaluate(() => localStorage.getItem('webgfa.saves')), null);
});

test("Save states shows nothing of another account that signed in elsewhere", async t => {
    const { page, at, go } = await open(t, {
        head: '<meta name="webgfa-user" content="alice">',
        pages: { '/games/slope/': game('alice'), '/api/get-user': { user: 'bob' },
            '/api/saves': { user: 'bob', games: [], states: [{ game: 'Slope', id: 15, name: "Bob's state", createdAt: 1 }] } },
    });
    await at(base + '/');
    await go('/games/slope/');
    await page.locator('#page-states').click();
    await page.getByText('A different account is signed in now. Reload the page and try again.').waitFor();
    assert.equal(await page.getByText("Bob's state").count(), 0);
});

test('Save states says so when its module fails to load', async t => {
    const { page, at, go } = await open(t, { pages: { '/games/slope/': game(), '/assets/js/save-engine.js': route => route.abort() } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await at(base + '/');
    await go('/games/slope/');
    await page.locator('#page-states').click();
    await page.getByText("Couldn't load save states. Reload this tab and try again.").waitFor();
    await page.locator('.states-close').click();
    await page.locator('#states-panel').waitFor({ state: 'hidden' });
    assert.deepEqual(errors, []);
});

/* ---------- Scores ---------- */

test('links in the scores open in the page frame, and Play never starts a second copy', async t => {
    let loads = 0;
    const playing = route => { loads++; return route.fulfill({ contentType: 'text/html', body: game() }); };
    const { page, frame, at, go } = await open(t, { pages: {
        '/games/slope/': playing, '/games/slope-mirror/': playing, '/settings/': 'Settings',
        '/api/leaderboards/public/resolve': { title: 'Slope', url: '/leaderboards/slope/' },
        '/leaderboards/slope/': '<a href="/leaderboards/">All</a> <a href="/games/slope/">Play</a> <a href="/settings/">Settings</a>',
        '/leaderboards/': '<p>Every board</p><a href="/leaderboards/slope/">Slope</a>',
    } });
    await at(base + '/');
    await go('/games/slope-mirror/'); // The same game at another address than the board's link.
    const panel = page.locator('#leaderboard-panel');
    const scores = page.frameLocator('#leaderboard-panel iframe');
    const trophy = page.locator('#page-leaderboard');
    await frame.getByText('Play').evaluate(button => { button.dataset.running = 'yes'; });
    await trophy.click();
    // Other boards stay in the panel, and their links work too.
    await scores.getByText('All').click();
    await scores.getByText('Every board').waitFor();
    await scores.getByText('Slope').click();
    await scores.getByText('Play').click();
    await panel.waitFor({ state: 'hidden' });
    await wait(300);
    assert.equal(loads, 1);
    assert.equal(await frame.getByText('Play').getAttribute('data-running'), 'yes');
    await trophy.click();
    await scores.getByText('Settings').click();
    await panel.waitFor({ state: 'hidden' });
    await at(base + '/settings/');
    await page.locator('#leaderboard-panel iframe').waitFor({ state: 'detached' });
});

/* ---------- Settings that reach the toolbar ---------- */

test('colors picked in Settings reach the toolbar at once', async t => {
    const { page, at } = await open(t);
    await at(base + '/');
    const inFrame = page.frames().find(each => each.parentFrame());
    const accent = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim());
    const original = await accent();
    await inFrame.evaluate(() => { localStorage.setItem('cus-mainColor', '#ff0000'); localStorage.setItem('cus-bgColor', '#112233'); });
    await page.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() === '#ff0000');
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()), '#112233');
    await inFrame.evaluate(() => localStorage.clear());
    await page.waitForFunction(original => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() === original, original);
});

for (const [name, marker, uploads] of [['its own', 'ann', 1], ["someone else's", 'bob', 0], ['an unmarked', null, 0]]) {
    test(`the account ${uploads ? 'gets' : 'does not get'} ${name} newer cloak from this browser`, async t => {
        const posts = [];
        const { page } = await open(t, {
            head: '<meta name="webgfa-user" content="ann">',
            storage: { nameAB: 'Google', icoAB: '/google.ico', 'webgfa-cloak-at': '2000', ...(marker && { 'webgfa-cloak-pending': marker }) },
            pages: { '/api/cloak': route => {
                if (route.request().method() === 'GET') return route.fulfill({ json: { signedIn: true, cloak: { title: 'Clever | Portal', icon: '/clever.ico', updatedAt: 1000 } } });
                posts.push(JSON.parse(route.request().postData()));
                return route.fulfill({ json: { cloak: { updatedAt: 3000 } } });
            } },
        });
        await wait(500);
        assert.deepEqual(posts, uploads ? [{ title: 'Google', icon: '/google.ico' }] : []);
        assert.deepEqual(await page.evaluate(() => [localStorage.getItem('webgfa-cloak-pending'), localStorage.getItem('webgfa-cloak-at'), localStorage.getItem('nameAB')]),
            [uploads ? null : marker, uploads ? '3000' : '2000', 'Google']);
    });
}

for (const [name, owner, cloak, expected] of [
    ['an older cloak of its own', 'amy', { title: 'Edpuzzle', icon: '/edpuzzle.ico', updatedAt: 1000 }, { posts: 0, shown: 'Edpuzzle', at: '1000', owner: 'ann' }],
    ['no cloak', 'amy', null, { posts: 0, shown: 'Google', at: '2000', owner: 'amy' }],
    ['no cloak, and one a guest picked,', '', null, { posts: 1, shown: 'Google', at: '3000', owner: 'ann' }],
    ['no cloak, and one from before owners were saved,', null, null, { posts: 0, shown: 'Google', at: '2000', owner: null }],
    ['the same cloak from before owners were saved', null, { title: 'Google', icon: '/google.ico', updatedAt: 2000 }, { posts: 0, shown: 'Google', at: '2000', owner: 'ann' }],
]) {
    test(`an account with ${name} on a browser with ${owner ? "someone else's" : "nobody's"} cloak`, async t => {
        let posts = 0;
        const { page } = await open(t, {
            head: '<meta name="webgfa-user" content="ann">',
            storage: { nameAB: 'Google', icoAB: '/google.ico', 'webgfa-cloak-at': '2000', ...(owner !== null && { 'webgfa-cloak-owner': owner }) },
            pages: { '/api/cloak': route => {
                if (route.request().method() === 'GET') return route.fulfill({ json: { signedIn: true, cloak } });
                posts++;
                return route.fulfill({ json: { cloak: { updatedAt: 3000 } } });
            } },
        });
        await wait(500);
        const [shown, at, now] = await page.evaluate(() => ['nameAB', 'webgfa-cloak-at', 'webgfa-cloak-owner'].map(key => localStorage.getItem(key)));
        assert.deepEqual({ posts, shown, at, owner: now }, expected);
    });
}

// The saved copy of the toolbar, shown when the server is slow or down, has no webgfa-user tag.
for (const [name, owner, cloak] of [
    ['a newer cloak that still has to be uploaded', 'ann', { title: 'Clever | Portal', icon: '/clever.ico', updatedAt: 1000 }],
    ["someone else's cloak and an account without one", 'amy', null],
]) {
    test(`a toolbar that does not know who is signed in leaves ${name} alone`, async t => {
        let asked = 0, posts = 0;
        const { page } = await open(t, {
            storage: { nameAB: 'Google', icoAB: '/google.ico', 'webgfa-cloak-at': '2000', 'webgfa-cloak-owner': owner, 'webgfa-cloak-pending': owner },
            pages: { '/api/cloak': route => {
                if (route.request().method() === 'GET') { asked++; return route.fulfill({ json: { signedIn: true, cloak } }); }
                posts++;
                return route.fulfill({ json: { cloak: { updatedAt: 3000 } } });
            } },
        });
        await wait(500);
        assert.deepEqual([asked, posts], [1, 0]);
        assert.deepEqual(await page.evaluate(() => ['nameAB', 'icoAB', 'webgfa-cloak-at', 'webgfa-cloak-owner', 'webgfa-cloak-pending'].map(key => localStorage.getItem(key))),
            ['Google', '/google.ico', '2000', owner, owner]);
    });
}

test('reloading every open page keeps a toolbar player on their page, without a prompt from the toolbar', async t => {
    let at = 1;
    const { page, frame, at: arrive, go } = await open(t, { clock: true,
        pages: { '/games/slope/': '<button>Play</button>', '/api/reload-signal': route => route.fulfill({ json: { at } }) } });
    await arrive(base + '/');
    await go('/games/slope/');
    await frame.getByText('Play').click();
    const dialogs = [];
    page.on('dialog', async dialog => { dialogs.push(dialog.type()); await dialog.accept(); });
    await page.evaluate(() => { window.oldToolbar = true; });
    at = 2;
    const reloaded = page.waitForEvent('domcontentloaded');
    await page.clock.fastForward(61_000);
    await reloaded;
    await page.locator('html[data-toolbar-ready=true] nav.toolbar').waitFor();
    assert.equal(await page.evaluate(() => window.oldToolbar), undefined);
    await arrive(base + '/games/slope/');
    assert.deepEqual(dialogs, []);
    // A game that asks and is told to stay keeps the toolbar's own prompt for later.
    await frame.getByText('Play').evaluate(() => { window.onbeforeunload = event => event.preventDefault(); });
    await frame.getByText('Play').click();
    page.removeAllListeners('dialog');
    page.on('dialog', async dialog => { dialogs.push(dialog.type()); await dialog.dismiss(); });
    at = 3;
    await page.clock.fastForward(61_000);
    for (let i = 0; i < 60 && !dialogs.length; i++) await wait(50);
    assert.deepEqual(dialogs, ['beforeunload']);
    await page.clock.fastForward(4000);
    assert.equal(await page.evaluate(() => typeof window.onbeforeunload), 'function');
});
