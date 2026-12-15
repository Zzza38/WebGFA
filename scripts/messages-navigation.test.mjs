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
    assert.equal(userChecks, checksBeforeHome);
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
