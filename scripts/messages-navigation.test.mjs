// Test the site and toolbar against an isolated inbox without opening a real chat.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright';

const base = 'https://inbox.test';
const asset = path => readFile(new URL('../static' + path, import.meta.url), 'utf8');
const messages = '<link rel="stylesheet" href="/assets/css/messages.css"><script src="/assets/js/message-toasts.js" defer data-autostart></script>';

test('Messages opens the inbox directly and keeps the toolbar badge in sync across users', async t => {
    const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
    t.after(() => browser.close());
    const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1043, height: 530 } });
    page.setDefaultTimeout(10000);
    await page.addInitScript(() => {
        window.EventSource = undefined; // Cover the polling fallback.
        localStorage.setItem('webgfa-toolbar-tour-v1', '1');
    });

    let username = 'student';
    let userChecks = 0;
    let messageLoads = 0;
    let revoked = false;
    const inbox = { unreadChats: 2, unreadAt: '2026-01-01T00:00:00Z', rows: [] };
    const api = new Set();
    await page.route('**/*', async route => {
        const { pathname, origin } = new URL(route.request().url());
        if (origin !== base) return route.abort();
        const html = body => route.fulfill({ contentType: 'text/html', body });
        if (pathname === '/toolbar.html') return html((await asset(pathname)).replace('<!-- toolbar-assets -->', messages));
        if (pathname === '/') {
            const home = (await asset('/index.html')).split('<main')[0];
            return html(home.replace('<head>', `<head><meta name="webgfa-user" content="${username}">` + messages));
        }
        if (pathname === '/tools/messages/') {
            messageLoads++;
            return html('<h1>Inbox</h1><textarea aria-label="Draft"></textarea>');
        }
        if (pathname === '/api/get-user') {
            userChecks++;
            return route.fulfill({ json: { user: username } });
        }
        if (pathname.startsWith('/api/trpc/')) {
            api.add(pathname);
            if (revoked) return route.fulfill({ status: 401 });
            const data = pathname === '/api/trpc/session' ? { user: { id: username } } : inbox;
            return route.fulfill({ json: { result: { data } } });
        }
        if (pathname.endsWith('.css')) return route.fulfill({ contentType: 'text/css', body: await asset(pathname) });
        if (pathname.endsWith('.js')) {
            const real = ['message-toasts.js', 'about-blank-navigation.js', 'site.js', 'offline-catalog.js'].includes(pathname.split('/').pop());
            return route.fulfill({ contentType: 'text/javascript', body: real ? await asset(pathname) : '' });
        }
        return route.fulfill({ json: { base: {} } });
    });

    const button = page.getByRole('button', { name: 'Messages, 2 unread chats' });
    await page.goto(base);
    await button.click();
    await page.waitForURL(base + '/tools/messages/');
    await page.goto(base + '/toolbar.html');
    await button.waitFor();
    const toolbar = page.locator('nav.toolbar');
    assert.equal(await toolbar.getByRole('button', { name: 'Friends' }).count(), 0);
    assert.equal(await page.frameLocator('#webgfa-page').locator('.wgf-trigger').count(), 0);
    assert.match(await toolbar.locator('#page-states path').getAttribute('d'), /^M5 3h11l5 5/);
    await button.click();
    await page.frameLocator('#webgfa-page').getByText('Inbox').waitFor();
    await toolbar.locator('.wgf-trigger[aria-current="page"]').waitFor();
    const notify = (id, count, at) => page.evaluate(detail => {
        window.dispatchEvent(new CustomEvent('webgfa:chat-unread', { detail }));
    }, { id, count, at });
    await notify(username, 0, '2026-01-01T00:00:05Z');
    await notify(username, 1, inbox.unreadAt);
    await notify('other', 1, '2026-01-01T00:00:06Z');
    assert.equal(await toolbar.locator('.wgf-badge').isVisible(), false);

    const checksBeforeHome = userChecks;
    username = 'guest';
    await toolbar.locator('#page-home').click();
    await toolbar.locator('.wgf-trigger').waitFor({ state: 'hidden' });
    assert.equal(await toolbar.locator('.wgf-trigger').getAttribute('aria-current'), null);
    username = 'other';
    await toolbar.locator('#page-reload').click();
    await button.waitFor();
    // The save engine asks once per account change. The page names its user, so an ordinary load asks nothing.
    for (let i = 0; i < 100 && userChecks < checksBeforeHome + 2; i++) await page.waitForTimeout(20);
    const loaded = page.evaluate(() => new Promise(resolve => {
        document.getElementById('webgfa-page').addEventListener('load', () => setTimeout(resolve, 200), { once: true });
    }));
    await toolbar.locator('#page-reload').click();
    await loaded;
    assert.equal(userChecks, checksBeforeHome + 2);
    inbox.rows.push({
        state: 'open', peer: { id: 'sender', displayName: 'Sender' }, unread: 1,
        lastMessage: { createdAt: new Date().toISOString(), preview: 'New message' },
    });
    await page.evaluate(() => window.WebGFA.messageToasts.check());
    await page.getByRole('button', { name: 'Open chat' }).click();
    await page.frameLocator('#webgfa-page').getByText('Inbox').waitFor();
    assert.equal(await page.locator('#webgfa-page').getAttribute('src'), base + '/tools/messages/?with=sender');
    const draft = page.frameLocator('#webgfa-page').getByLabel('Draft');
    await draft.fill('Not sent yet');
    const before = messageLoads;
    await toolbar.locator('.wgf-trigger[aria-current="page"]').click();
    assert.equal(await draft.inputValue(), 'Not sent yet');
    assert.equal(messageLoads, before);
    revoked = true;
    await page.evaluate(() => window.WebGFA.messageToasts.check());
    await toolbar.locator('.wgf-trigger').waitFor({ state: 'hidden' });
    assert.deepEqual([...api].sort(), ['/api/trpc/chat.inbox', '/api/trpc/session']);
});

// A site page signed in as student, whose chat list holds only Global chat.
const serveInbox = (page, globalChat) => page.route('**/*', async route => {
    const { pathname, origin } = new URL(route.request().url());
    if (origin !== base) return route.abort();
    if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<meta name="webgfa-user" content="student"><nav class="wg-nav"></nav>' + messages });
    if (pathname === '/api/trpc/session') return route.fulfill({ json: { result: { data: { user: { id: 'student' } } } } });
    if (pathname === '/api/trpc/chat.inbox') {
        return route.fulfill({ json: { result: { data: { unreadChats: 1, unreadAt: '2026-01-01T00:00:00Z', rows: [], groups: [], global: globalChat() } } } });
    }
    if (/\.(css|js)$/.test(pathname)) return route.fulfill({ contentType: pathname.endsWith('.css') ? 'text/css' : 'text/javascript', body: await asset(pathname) });
    return route.fulfill({ json: {} });
});

test('Site toasts show the Global message that mentions you, and typing never refetches the list', async t => {
    const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
    t.after(() => browser.close());
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(10000);
    await page.clock.install();
    await page.addInitScript(() => {
        window.EventSource = class extends EventTarget {
            constructor() { super(); window.chatStream = this; setTimeout(() => this.onopen?.(), 0); }
            close() {}
        };
    });
    let lists = 0;
    let global = { unread: 0, muted: false, mentioned: false, mention: null, lastMessage: null };
    await serveInbox(page, () => {
        lists++;
        return global;
    });
    const event = data => page.evaluate(detail => {
        window.chatStream.dispatchEvent(new MessageEvent('chat', { data: JSON.stringify(detail) }));
    }, data);
    // Global changes are checked at most every 15 seconds.
    const post = async (body, mentions) => {
        const now = new Date(await page.evaluate(() => Date.now())).toISOString();
        const message = { senderName: body.split(':')[0], preview: body.split(': ')[1], createdAt: now };
        global = { ...global, unread: global.unread + 1, lastMessage: { ...message, fromMe: false, deletedBy: null } };
        if (mentions) global = { ...global, mentioned: true, mention: message };
        const listed = page.waitForResponse('**/api/trpc/chat.inbox*');
        await event({ kind: 'global', key: 'global' });
        await page.clock.runFor(16_000);
        await (await listed).finished();
    };
    const toast = page.locator('.wgf-toast--message');
    const first = page.waitForResponse('**/api/trpc/chat.inbox*');
    await page.goto(base);
    await page.clock.runFor(2000);
    await first;

    await post('Sky: morning');
    assert.equal(await toast.count(), 0);
    await post('Sky: hey @student', true);
    await toast.getByText('Sky: hey @student').waitFor();
    await toast.getByRole('button', { name: 'Dismiss' }).click();
    await page.clock.runFor(1000);
    await toast.waitFor({ state: 'detached' });
    await post('River: i like pizza');
    assert.equal(await toast.count(), 0);
    const later = global;
    await post('Sky: @student again', true);
    await toast.getByText('Sky: @student again').waitFor();
    await toast.getByRole('button', { name: 'Dismiss' }).click();
    await page.clock.runFor(1000);
    // A server from before this field existed sends none.
    global = { ...later, mention: undefined };
    await post('River: old server');
    assert.equal(await toast.count(), 0);

    const before = lists;
    await event({ kind: 'peer', key: 'sky', typing: true });
    await event({ kind: 'group', key: 'club', typing: true });
    await page.clock.runFor(3000);
    assert.equal(lists, before);
    const listed = page.waitForResponse('**/api/trpc/chat.inbox*');
    await event({ kind: 'peer', key: 'sky' });
    await page.clock.runFor(1000);
    await listed;
    assert.equal(lists, before + 1);
});

// A stand-in event stream: 'silent' never answers, 'open' opens, and 'hung' opens and then loses its connection.
const streamOf = kind => {
    window.EventSource = class extends EventTarget {
        static CONNECTING = 0;
        static OPEN = 1;
        static CLOSED = 2;
        OPEN = 1;
        readyState = 0;
        constructor() {
            super();
            window.chatStream = this;
            if (kind !== 'silent') setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 0);
        }
        close() { this.readyState = 2; }
    };
};

for (const [kind, polls] of [['silent', true], ['open', false], ['hung', true]]) {
    test(`The chat list is ${polls ? 'checked once a minute' : 'not polled'} with a stream that is ${kind}`, async t => {
        const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
        t.after(() => browser.close());
        const page = await browser.newPage({ serviceWorkers: 'block' });
        page.setDefaultTimeout(10000);
        await page.clock.install();
        await page.addInitScript(streamOf, kind);
        let lists = 0;
        await serveInbox(page, () => { lists++; return null; });
        await page.goto(base);
        await page.waitForFunction(() => window.chatStream);
        const minutes = async count => {
            for (let i = 0; i < count * 4; i++) {
                await page.clock.runFor(15_000);
                await page.evaluate(() => fetch('/settle')); // Lets a list that was just asked for arrive.
            }
        };
        await page.clock.runFor(3000);
        await page.evaluate(() => fetch('/settle'));
        if (kind === 'hung') await page.evaluate(() => { window.chatStream.readyState = 0; window.chatStream.onerror(); });
        const before = lists;
        assert.ok(before >= 1);
        // The browser reports each failed reconnection, which must not keep putting the next check off.
        for (let i = 0; i < 5; i++) {
            await minutes(1);
            if (kind === 'hung') await page.evaluate(() => window.chatStream.onerror());
        }
        const more = lists - before;
        assert.ok(polls ? more >= 4 && more <= 6 : more === 0, `${more} more checks in five minutes`);
        // Once it opens, the polling ends.
        await page.evaluate(() => { window.chatStream.readyState = 1; window.chatStream.onopen(); });
        await minutes(1);
        const settled = lists;
        await minutes(2);
        assert.equal(lists, settled);
    });
}

test('A message that arrives in full screen toasts once full screen ends', async t => {
    const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
    t.after(() => browser.close());
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(10000);
    await page.addInitScript(streamOf, 'open');
    const sent = preview => ({ senderName: 'Sky', preview, createdAt: new Date().toISOString() });
    const room = message => ({ unread: 1, muted: false, mentioned: true, mention: message, lastMessage: { ...message, fromMe: false, deletedBy: null } });
    let global = null;
    await serveInbox(page, () => global);
    const listed = page.waitForResponse('**/api/trpc/chat.inbox*');
    await page.goto(base);
    await listed;
    await page.evaluate(() => { document.body.append(Object.assign(document.createElement('main'), { textContent: 'Page' })); });
    await page.evaluate(() => document.querySelector('main').requestFullscreen());
    await page.waitForFunction(() => document.fullscreenElement);
    global = room(sent('hey @student'));
    await page.evaluate(() => window.chatStream.dispatchEvent(new MessageEvent('chat', { data: JSON.stringify({ kind: 'peer', key: 'sky' }) })));
    await page.waitForTimeout(1000);
    const toast = page.locator('.wgf-toast--message');
    assert.equal(await toast.count(), 0);
    await page.evaluate(() => document.exitFullscreen());
    await toast.getByText('Sky: hey @student').waitFor();
});

test('A first Global mention still toasts on a page opened minutes after it was sent', async t => {
    const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
    t.after(() => browser.close());
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(10000);
    await page.addInitScript(() => { window.EventSource = undefined; });
    const sent = (senderName, preview, secondsAgo) => ({ senderName, preview, createdAt: new Date(Date.now() - secondsAgo * 1000).toISOString() });
    const room = (lastMessage, mention) => ({ unread: 1, muted: false, mentioned: !!mention, mention, lastMessage: { ...lastMessage, fromMe: false, deletedBy: null } });
    let global = room(sent('River', 'morning', 600), null);
    await serveInbox(page, () => global);
    const toast = page.locator('.wgf-toast--message');
    const visit = async () => {
        const listed = page.waitForResponse('**/api/trpc/chat.inbox*');
        await page.goto(base);
        await (await listed).finished();
        await page.evaluate(() => window.WebGFA.messageToasts.check());
    };
    await visit();
    assert.equal(await toast.count(), 0);
    const mention = sent('Sky', 'hey @student', 300);
    global = room(sent('River', 'i like pizza', 200), mention);
    await visit();
    await toast.getByText('Sky: hey @student').waitFor();
    // It was shown once, so the next page stays quiet.
    await visit();
    assert.equal(await toast.count(), 0);
});
