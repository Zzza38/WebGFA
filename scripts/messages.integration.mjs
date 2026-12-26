// Run separately with node --import tsx --test scripts/messages.integration.mjs.
// This compiles the pinned Messages app. Only cached sources and dependencies are reused.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import cookie from '@fastify/cookie';
import serveStatic from '@fastify/static';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { chromium } from 'playwright';
import { registerChat } from '../src/chat.ts';

const repo = fileURLToPath(new URL('../', import.meta.url));
const entry = '/tools/messages/';
const button = (page, name) => page.getByRole('button', { name, exact: true });

function build(root) {
  cpSync(join(repo, 'chat'), join(root, 'chat'), { recursive: true });
  for (const part of ['upstream', 'installed-lock', 'node_modules']) {
    const cached = join(repo, '.webgfa-chat', part);
    if (existsSync(cached)) cpSync(cached, join(root, '.webgfa-chat', part), { recursive: true });
  }
  execFileSync(process.execPath, ['chat/build.mjs'], { cwd: root, stdio: 'inherit' });
}

function seedHistory(db, first, second) {
  const [low, high] = [first, second].sort();
  const now = new Date().toISOString();
  const thread = randomUUID();
  db.prepare("INSERT INTO friendships VALUES(?,?,?,'accepted',?,?)").run(low, high, first, now, now);
  db.prepare('INSERT INTO chat_threads VALUES(?,?,?,1,?,?)').run(thread, low, high, now, now);
  for (const id of [first, second]) db.prepare('INSERT INTO chat_members(thread_id,user_id) VALUES(?,?)').run(thread, id);
  db.prepare('INSERT INTO chat_messages(id,thread_id,sender_id,body,created_at,revision) VALUES(?,?,?,?,?,1)')
    .run(randomUUID(), thread, first, 'Previous conversation', now);
  db.prepare("INSERT INTO entities VALUES(?,'personal','personal',1,?,0)").run(first, JSON.stringify({
    classes: [{ id: 'class', name: 'Private timetable', room: 'Private room' }],
    assignments: {}, dateOverrides: [], cycleDayOverrides: [], customSchedule: null,
  }));
}

test('Messages works without friendships through the WebGFA proxy', async t => {
  const root = mkdtempSync(join(tmpdir(), 'webgfa-messages-'));
  const app = Fastify();
  let browser, chat, web;
  const previous = process.env.WEBGFA_DB;
  t.after(async () => {
    await browser?.close();
    await app.close();
    chat?.close();
    web?.close();
    if (previous === undefined) delete process.env.WEBGFA_DB;
    else process.env.WEBGFA_DB = previous;
    rmSync(root, { recursive: true, force: true });
  });
  build(root);
  mkdirSync(join(root, 'data/chat'), { recursive: true });
  process.env.WEBGFA_DB = join(root, 'data/webgfa.db');
  const { db, users, messages } = await import('../src/database.ts');
  web = db;
  const sessions = {};
  for (const username of ['Amber', 'River', 'Sky', 'Pending', 'guest']) {
    sessions[username] = randomUUID();
    users.create({ username, password: 'unused', email: username + '@example.org', session_id: sessions[username],
      creation_id: username === 'Pending' ? randomUUID() : null, creation_date: '2020-01-01' });
  }
  messages.create({ username: 'Sky', content: 'Archived global message', timestamp: '2021-01-01', edited: 0 });
  await app.register(cookie);
  const { renameGate, setRenameRequired } = await import('../src/account-rename.ts');
  app.addHook('onRequest', renameGate(() => false));
  app.get('/account/rename/', (_, reply) => reply.type('text/html').send('<title>Choose a username</title>'));
  registerChat(app, root, () => '');
  await app.register(serveStatic, { root: join(repo, 'static/assets'), prefix: '/assets/' });
  // Exercise the actual toolbar and unread listener, with a tiny home page instead of the game catalog.
  const toolbar = readFileSync(join(repo, 'static/toolbar.html'), 'utf8').replace('<!-- toolbar-assets -->',
    '<link rel="stylesheet" href="/assets/css/messages.css"><script defer data-autostart src="/assets/js/message-toasts.js"></script>');
  app.get('/toolbar.html', (_, reply) => reply.type('text/html').send(toolbar));
  app.get('/', (_, reply) => reply.type('text/html').send('<title>Home</title>'));
  app.get('/api/get-user', req => ({ user: users.getBySessionId(req.cookies.uid ?? '')?.username ?? 'guest' }));
  app.get('/api/getTools', () => ({ base: { Messages: entry } }));
  app.get('/api/getGames', () => ({ base: {} }));
  app.get('/api/p2p/config', () => ({}));
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const headers = name => ({ cookie: 'uid=' + sessions[name], origin, 'content-type': 'application/json' });
  const ids = {};
  async function rpc(name, route, data = {}, post = false, expected = 200) {
    const input = JSON.stringify({ accountId: ids[name], ...data });
    const res = await fetch(origin + '/api/trpc/' + route + (post ? '' : '?input=' + encodeURIComponent(input)), {
      headers: headers(name), method: post ? 'POST' : 'GET', body: post ? input : undefined,
    });
    assert.equal(res.status, expected, name + ' ' + route + ' returned ' + res.status);
    if (expected === 200) return (await res.json()).result.data;
  }
  for (const name of ['Amber', 'River', 'Sky', 'Pending', 'guest']) {
    const res = await fetch(origin + entry + 'context', { headers: headers(name) });
    if (name === 'Pending' || name === 'guest') {
      assert.equal(res.status, 401);
      await rpc(name, 'chat.inbox', { accountId: ids.Amber }, false, 401);
    } else {
      assert.equal(res.status, 200);
      const context = await res.json();
      assert.equal(context.user.displayName, name);
      ids[name] = context.user.id;
    }
  }
  chat = new Database(join(root, 'data/chat/messages.sqlite'), { fileMustExist: true });
  seedHistory(chat, ids.Sky, ids.Amber);
  chat.prepare("INSERT INTO friendships VALUES(?,?,?,'pending',?,NULL)")
    .run(...[ids.Sky, ids.River].sort(), ids.Sky, new Date().toISOString());
  const profile = await rpc('Amber', 'community.profile', { userId: ids.Sky });
  assert.equal(profile.canMessage, true);
  assert.equal(profile.shared ?? null, null);
  assert.doesNotMatch(JSON.stringify(profile), /Private timetable|Private room|@example.org|@webgfa.invalid|"schedule"|"friendState"/i);
  const members = await rpc('Amber', 'community.members', { query: '' });
  assert.deepEqual(members.members.map(m => m.displayName).sort(), ['River', 'Sky']);
  assert.doesNotMatch(JSON.stringify(members), /Private timetable|@example.org|"friendState"/i);
  const suspension = chat.prepare('UPDATE users SET suspended_at=? WHERE id=?');
  suspension.run(new Date().toISOString(), ids.Sky);
  assert.equal((await rpc('Amber', 'community.profile', { userId: ids.Sky })).canMessage, false);
  assert.deepEqual((await rpc('Amber', 'community.members', { query: 'Sky' })).members, []);
  await rpc('Amber', 'chat.thread', { userId: ids.Sky }, false, 404);
  suspension.run(null, ids.Sky);
  for (const action of ['request', 'respond', 'remove', 'friends']) {
    await rpc('Amber', 'community.' + action, { userId: ids.River }, action !== 'friends', 404);
  }
  for (const action of ['avatar.upload', 'avatar.clear', 'chat.inbox,avatar.clear']) await rpc('Amber', action, {}, true, 404);
  const thread = (a, b) => rpc(a, 'chat.thread', { userId: ids[b] });
  assert.equal((await thread('Amber', 'Sky')).messages[0].body, 'Previous conversation');
  const archive = (await rpc('River', 'global.thread')).messages[0];
  assert.equal(archive.body, 'Archived global message');
  await rpc('River', 'global.read', { seq: archive.seq }, true);
  const inbox = name => rpc(name, 'chat.inbox');
  assert.deepEqual((await inbox('River')).rows, []);
  assert.equal((await inbox('River')).unreadChats, 0);
  t.diagnostic('Guest restrictions, private profile, legacy conversations and pending requests passed');

  browser = await chromium.launch({ executablePath: process.env.CHROME || undefined,
    args: ['--no-proxy-server', '--host-resolver-rules=EXCLUDE 127.0.0.1, MAP * ~NOTFOUND'] });
  const errors = [];
  async function capture(page, name) {
    if (process.env.MESSAGES_SCREENSHOTS) await page.screenshot({
      path: join(process.env.MESSAGES_SCREENSHOTS, name + '.png'), animations: 'disabled',
    });
  }
  async function visit(name, path = entry) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 840 } });
    context.setDefaultTimeout(20000);
    await context.addCookies([{ name: 'uid', value: sessions[name], url: origin }]);
    await context.addInitScript(() => localStorage.setItem('webgfa-toolbar-tour-v1', '1'));
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin + path);
    return page;
  }
  const guest = await visit('guest');
  await guest.getByRole('link', { name: 'Sign in' }).waitFor();
  assert.equal(await guest.getByRole('textbox').count(), 0);
  const amber = await visit('Amber');
  const bar = await visit('River', '/toolbar.html');
  const trigger = bar.locator('nav.toolbar .wgf-trigger--toolbar');
  await trigger.waitFor();
  const river = bar.frameLocator('#webgfa-page');
  await trigger.click();
  await button(river, 'New message').waitFor();
  const noRequests = async page => assert.doesNotMatch(await page.locator('body').innerText(), /\bfriends?\b|request sent|accept request|private timetable/i);
  await noRequests(river);
  await capture(amber, 'inbox');
  await button(amber, 'New message').click();
  const search = amber.getByRole('searchbox', { name: 'Search by username' });
  const people = amber.getByRole('list', { name: 'People' });
  await people.getByText('Sky', { exact: true }).waitFor();
  assert.equal(await search.evaluate(field => document.activeElement === field), true);
  assert.equal(await people.getByText('Member', { exact: true }).count(), 0);
  // Hold the response so this check never depends on beating the debounce timer.
  const waiting = Promise.withResolvers();
  const route = '**/api/trpc/*community.members*';
  await amber.route(route, async req => { await waiting.promise; await req.continue(); });
  try {
    await search.fill('rIVer');
    await people.locator('button:disabled').first().waitFor();
    assert.equal(await people.locator('button:enabled').count(), 0);
  } finally { waiting.resolve(); }
  await people.getByText('River', { exact: true }).waitFor();
  await people.getByText('Sky', { exact: true }).waitFor({ state: 'hidden' });
  await amber.unroute(route);
  await noRequests(amber);
  await capture(amber, 'people');
  await people.getByText('River', { exact: true }).click();
  const profileSheet = amber.getByRole('dialog');
  await button(profileSheet, 'Message').waitFor();
  await capture(amber, 'profile');
  await button(profileSheet, 'Message').click();
  async function send(page, to, body) {
    await page.getByRole('textbox', { name: 'Message ' + to }).fill(body);
    await button(page, 'Send').click();
  }
  await send(amber, 'River', 'Ready to play?');
  const incoming = button(river, 'Open chat with Amber');
  await incoming.waitFor();
  const row = (await inbox('River')).rows.find(item => item.peer?.id === ids.Amber);
  assert.equal(row.unread, 1);
  assert.equal(row.lastMessage.preview, 'Ready to play?');
  await bar.locator('nav.toolbar .wgf-badge:not([hidden])').waitFor();
  assert.equal(await trigger.getAttribute('aria-label'), 'Messages, 1 unread chat');
  await capture(bar, 'toolbar');
  await incoming.click();
  await river.getByText('Ready to play?', { exact: true }).first().waitFor();
  await send(river, 'Amber', 'After lunch');
  await amber.getByText('After lunch', { exact: true }).first().waitFor();
  await bar.locator('nav.toolbar .wgf-badge').waitFor({ state: 'hidden' });
  await capture(amber, 'reply');
  await noRequests(amber);
  assert.deepEqual((await thread('Amber', 'River')).messages.map(m => m.body), ['Ready to play?', 'After lunch']);
  assert.equal(chat.prepare('SELECT count(*) FROM friendships').pluck().get(), 2);
  t.diagnostic('First contact, live inbox, toolbar badge and reply passed without friendship');

  await button(river, 'More options').click();
  await river.getByRole('menuitem', { name: 'Report Amber' }).click();
  const report = river.getByRole('dialog');
  await report.getByText('Spam or scam', { exact: true }).click();
  await report.locator('#chat-report-note').fill('Synthetic report');
  await button(report, 'Send report').click();
  await river.getByText(/Report sent.*blocked/).first().waitFor();
  const evidence = chat.prepare('SELECT evidence FROM reports WHERE reporter_id=? AND reported_id=?').pluck().get(ids.River, ids.Amber);
  assert.match(evidence, /Ready to play/);
  for (const [from, to] of [['Amber', 'River'], ['River', 'Amber']]) {
    const userId = ids[to];
    await rpc(from, 'chat.thread', { userId }, false, 404);
    await rpc(from, 'chat.send', { userId, clientId: randomUUID(), body: 'Should not arrive' }, true, 404);
    assert.deepEqual((await rpc(from, 'community.members', { query: to })).members, []);
    assert.doesNotMatch(JSON.stringify(await inbox(from)), /Ready to play|After lunch/);
  }
  await button(river, 'People').click();
  await button(river.getByRole('list', { name: 'Blocked people' }), 'Unblock').click();
  await button(river, 'Unblock').waitFor({ state: 'hidden' });
  assert.equal((await thread('River', 'Amber')).messages.length, 2);
  await rpc('Amber', 'group.create', { memberIds: [ids.River], name: 'Game club' }, true);
  assert.equal((await inbox('River')).groups.some(group => group.name === 'Game club'), true);
  await Promise.all([amber, bar].map(page => page.context().close()));

  // Procedures a page calls, one entry each even when several share a request.
  const watch = page => {
    const calls = [];
    page.on('request', request => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith('/api/trpc/')) calls.push(...decodeURIComponent(pathname.slice(10)).split(','));
    });
    return { reset: () => { calls.length = 0; }, count: name => calls.filter(call => call === name).length };
  };
  const say = (from, body, mentions) => rpc(from, 'global.send', { clientId: randomUUID(), body, mentions }, true);
  const typing = (from, to, on) => rpc(from, 'chat.typing', { userId: ids[to], typing: on }, true);
  const settle = () => new Promise(done => setTimeout(done, 1200));

  const list = await visit('Amber');
  const seen = watch(list);
  const toast = list.locator('.wgf-toast');
  const preview = text => list.locator('[data-chat-row="global"]').getByText(text).waitFor();
  await button(list, 'New message').waitFor();
  await settle();
  seen.reset();
  await say('Sky', 'no mention here');
  await preview('no mention here');
  await settle();
  assert.equal(seen.count('chat.inbox'), 1);
  assert.equal(await toast.count(), 0);
  seen.reset();
  await typing('River', 'Amber', true);
  await settle();
  assert.equal(seen.count('chat.inbox'), 0);
  await say('Sky', 'hey @Amber look', [ids.Amber]);
  await toast.getByText('Sky: hey @Amber look').waitFor();
  await capture(list, 'toast');
  await button(toast, 'Dismiss').click();
  await say('River', 'i like pizza');
  await preview('i like pizza');
  await settle();
  assert.equal(await toast.count(), 0);
  await Promise.all([say('Sky', '@Amber again', [ids.Amber]), say('River', 'same')]);
  await toast.getByText('Sky: @Amber again').waitFor();
  assert.equal(await toast.count(), 1);
  await button(toast, 'Dismiss').click();

  // A phone shows only the open chat, but still lists chats once per event for the toasts.
  await list.setViewportSize({ width: 390, height: 800 });
  await button(list, 'Open chat with River').click();
  await list.getByRole('textbox', { name: 'Message River' }).waitFor();
  assert.doesNotMatch(await list.locator('#main').innerText(), /verified/i);
  await capture(list, 'phone-chat');
  await settle();
  seen.reset();
  const signal = list.getByText(/River is typing|typing…/i).first();
  await typing('River', 'Amber', true);
  await signal.waitFor();
  await typing('River', 'Amber', false);
  await signal.waitFor({ state: 'hidden' });
  assert.equal(seen.count('chat.inbox'), 0);
  assert.ok(seen.count('chat.thread') >= 2);
  await rpc('Sky', 'chat.send', { userId: ids.Amber, clientId: randomUUID(), body: 'over here' }, true);
  await toast.getByText('over here').waitFor();
  assert.equal(seen.count('chat.inbox'), 1);
  await button(toast, 'Dismiss').click();

  // No event reports the viewer's own reads, sends and blocks, so the list catches up when it comes back on screen.
  const riverRow = list.locator(`[data-chat-row="${ids.River}"]`);
  await button(list, 'Back to chats').click();
  await rpc('River', 'chat.send', { userId: ids.Amber, clientId: randomUUID(), body: 'still there?' }, true);
  await riverRow.getByText('still there?').waitFor();
  assert.equal(await riverRow.locator('[id$="-unread"]').count(), 1);
  await riverRow.click();
  await send(list, 'River', 'my reply');
  await settle();
  await button(list, 'Back to chats').click();
  await riverRow.getByText('my reply').waitFor({ timeout: 2000 });
  assert.equal(await riverRow.locator('[id$="-unread"]').count(), 0);
  await button(list, 'People').click();
  await list.getByRole('searchbox', { name: 'Search by username' }).waitFor();
  await rpc('Amber', 'community.block', { userId: ids.River, blocked: true }, true);
  await list.getByRole('button', { name: /^Messages/ }).click();
  await button(list, 'Unblock River and reopen the chat').click({ timeout: 2000 });
  await list.getByRole('textbox', { name: 'Message River' }).waitFor();
  await list.setViewportSize({ width: 1280, height: 840 });
  await capture(list, 'chat');
  t.diagnostic('Mention toasts, typing signals and one chat list per event passed');

  const sending = '**/api/trpc/chat.send*';
  await list.route(sending, request => request.abort());
  await send(list, 'River', 'Sent while the connection dropped');
  await list.getByText('Not sent.').waitFor();
  await list.context().setOffline(true);
  await list.unroute(sending);
  await list.context().setOffline(false);
  await list.getByText('Not sent.').waitFor({ state: 'hidden' });
  await settle();
  assert.equal((await thread('River', 'Amber')).messages.filter(message => message.body === 'Sent while the connection dropped').length, 1);
  t.diagnostic('Unsent messages go out after reconnecting');

  await rpc('Amber', 'community.block', { userId: ids.Sky, blocked: true }, true);
  await say('Sky', 'old mention @Amber', [ids.Amber]);
  await say('River', 'something newer');
  // The site's colors are written on <html>. They must not reach the menu highlight or the toasts here.
  await list.evaluate(() => { localStorage.setItem('cus-mainColor', '#ffd400'); localStorage.setItem('cus-buttonTextColor', '#111111'); });
  await list.reload();
  await list.waitForFunction(() => document.documentElement.style.getPropertyValue('--accent') === '#ffd400');
  await button(list, 'New message').waitFor();
  await settle();
  // Unblocking Sky brings back an unread message and a mention from before Messages opened. Neither is new.
  await rpc('Amber', 'community.block', { userId: ids.Sky, blocked: false }, true);
  const relisted = list.waitForResponse(response => response.url().includes('chat.inbox'));
  await list.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await relisted;
  assert.equal((await inbox('Amber')).global.mention.preview, 'old mention @Amber');
  await settle();
  assert.deepEqual(await toast.locator('.wgf-toast__preview').allInnerTexts(), []);
  await button(list, 'More options').click();
  const item = list.getByRole('menuitem', { name: 'View profile' });
  await item.hover();
  await capture(list, 'menu-custom-color');
  assert.equal(await item.evaluate(element => getComputedStyle(element).backgroundColor), 'rgb(34, 39, 50)');
  await list.keyboard.press('Escape');
  await say('Sky', '@Amber colors', [ids.Amber]);
  const open = button(toast, 'Open chat');
  await open.waitFor();
  assert.deepEqual(await open.evaluate(element => [getComputedStyle(element).backgroundColor, getComputedStyle(element).color]), ['rgb(0, 123, 255)', 'rgb(255, 255, 255)']);

  // An admin asks for a new username while Messages is open.
  const talking = await visit('Amber', entry + '?with=' + ids.River);
  const idle = await visit('Amber');
  await talking.getByRole('textbox', { name: 'Message River' }).fill('hello?');
  await button(idle, 'New message').waitFor();
  await idle.route('**/api/trpc/**', request => request.abort());
  setRenameRequired('Amber', true, 'River');
  await button(talking, 'Send').click();
  await talking.waitForURL(origin + '/account/rename/');
  await idle.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await idle.waitForURL(origin + '/account/rename/');
  t.diagnostic('A required rename leads to its screen');
  assert.deepEqual(errors, []);
});
