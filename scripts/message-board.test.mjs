// Run with node --import tsx --test scripts/message-board.test.mjs.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import sharp from 'sharp';
import serveStatic from '@fastify/static';
import { chromium } from 'playwright';

const dir = mkdtempSync(join(tmpdir(), 'webgfa-board-'));
process.env.WEBGFA_DB = join(dir, 'test.db');
process.env.WEBGFA_CHAT_DB = join(dir, 'no-chat.db');
const { db, users } = await import('../src/database.ts');
const { registerMessageBoard } = await import('../src/message-board.ts');
const { checkNewUsername, renameAccount } = await import('../src/account-rename.ts');
const site = Fastify();
await site.register(cookie);
await site.register(multipart, { limits: { fileSize: 5242880, files: 10 } });
await site.register(serveStatic, { root: resolve(import.meta.dirname, '../static') });
registerMessageBoard(site);
const origin = await site.listen({ host: '127.0.0.1', port: 0 });
test.after(async () => {
  await site.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
for (const [username, permissions] of [['Robin', ''], ['Jay', 'nonadmin'], ['Mod', 'test, admin']]) {
  users.create({ username, permissions, password: 'fixture', session_id: username });
}
test.beforeEach(() => db.exec('DELETE FROM board_posts'));
const guest = 'GUEST-ACCOUNT-test';
const get = (uid, suffix = '') => site.inject({ url: '/api/board' + suffix, cookies: { uid } });
const send = (uid, payload) => site.inject({ method: 'POST', url: '/api/board', cookies: { uid }, payload });

test('guests are read-only, authors control disclosure, and only admins see private details or review', async () => {
  const draft = { action: 'post', message: 'Is it true?', author: 'Mod', status: 'Confirmed', note: 'fake' };
  for (const uid of [guest, 'expired']) assert.equal((await send(uid, draft)).statusCode, 401);
  assert.equal((await send('Robin', { ...draft, showAs: 'Jay' })).statusCode, 409);
  const { id } = (await send('Robin', draft)).json();
  const check = '/review?id=' + id;
  const decision = { action: 'review', id, status: 'Confirmed', note: 'I checked.' };
  for (const uid of [guest, 'Jay', 'Mod']) {
    const response = await get(uid);
    assert.match(response.headers['cache-control'], /private, no-store/);
    assert.doesNotMatch(response.body, /Robin/);
    const [post] = response.json().posts;
    assert.deepEqual([post.name, post.mine, post.status, post.note], [null, 0, 'Unreviewed', '']);
  }
  for (const uid of [guest, 'Jay', 'Robin']) {
    assert.equal((await get(uid, check)).statusCode, 403);
    assert.equal((await send(uid, decision)).statusCode, uid === guest ? 401 : 403);
  }
  assert.equal((await send('Jay', { action: 'delete', id })).statusCode, 404);
  assert.equal((await send('Mod', { ...decision, status: 'bogus' })).statusCode, 400);
  assert.equal((await send('Mod', { ...decision, note: 'a'.repeat(501) })).statusCode, 400);
  for (const status of ['Confirmed', 'Denied', 'Unsupported', 'Questioning', 'Unreviewed']) {
    assert.equal((await send('Mod', { ...decision, status })).statusCode, 200);
    const response = await get(guest, '?status=' + status);
    assert.doesNotMatch(response.body, /Robin|Mod/);
    const [post] = response.json().posts;
    assert.equal(post.status, status);
    assert.equal(post.note, status === 'Unreviewed' ? '' : decision.note);
  }
  const details = await get('Mod', check);
  assert.match(details.headers['cache-control'], /private, no-store/);
  assert.equal(details.json().author, 'Robin');
  assert.equal(details.json().reviewer, 'Mod');
  assert.equal((await send('Robin', { action: 'delete', id })).statusCode, 200);
  assert.equal((await get('Mod', check)).statusCode, 404);
});

test('post limits, paging and account deletion', async () => {
  const post = message => send('Robin', { action: 'post', message, showAs: 'Robin' });
  for (const value of ['', '  ', null, 'a'.repeat(2001)]) assert.equal((await post(value)).statusCode, 400);
  for (let i = 0; i < 5; i++) assert.equal((await post('a'.repeat(2000))).statusCode, 201);
  assert.equal((await post('too many')).statusCode, 429);
  const add = db.prepare("INSERT INTO board_posts(author, message, created_at) VALUES ('Jay', ?, 1)");
  for (let i = 0; i < 30; i++) add.run(String(i));
  const first = (await get(guest)).json();
  assert.equal(first.more, true);
  assert.equal(first.posts.length, 30);
  const second = (await get(guest, '?before=' + first.posts.at(-1).id)).json();
  assert.equal(second.more, false);
  assert.equal(second.posts.length, 5);
  assert.ok(second.posts.every(post => post.name === 'Robin'));
  users.delete('Jay');
  users.create({ username: 'Jay', password: 'new', session_id: 'new' });
  assert.equal((await send('new', { action: 'delete', id: first.posts[0].id })).statusCode, 404);
});

const upload = (uid, files, fields = {}, header = true) => {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  for (const [name, bytes] of files) body.append('file', new Blob([bytes]), name);
  const headers = { cookie: 'uid=' + uid };
  if (header) headers['X-WebGFA-Board'] = '1';
  return fetch(origin + '/api/board', { method: 'POST', body, headers });
};

test('a custom name stays private, exclusive and bound to the same account through renames and deletion', async () => {
  users.create({ username: 'Finch', password: 'fixture', session_id: 'finch-session' });
  const publish = (alias, account = 'Finch', uid = 'finch-session', extra = {}) =>
    send(uid, { action: 'post', message: 'News', alias, account, ...extra });
  assert.equal((await publish('Echo', 'Finch', guest)).statusCode, 401);
  assert.equal((await publish('Echo', 'Robin')).statusCode, 409);
  for (const name of ['Anonymous', 'ADMIN', 'rObIN', 'Finch', 'guest']) {
    assert.equal((await publish(name)).statusCode, 409);
  }
  for (const name of ['', 'a b', 'abc\u200d', 'fuuuck_this', 'a'.repeat(31)]) {
    assert.equal((await publish(name)).statusCode, 400);
  }
  assert.equal((await publish('Echo', 'Finch', 'finch-session', { showAs: 'Finch' })).statusCode, 400);
  assert.equal((await publish('Echo', 'Finch', 'finch-session', { message: '' })).statusCode, 400);
  assert.equal((await get('finch-session')).json().alias, null);
  const first = await publish('Echo');
  assert.equal(first.statusCode, 201);
  const { id } = first.json();
  assert.equal((await get('finch-session')).json().alias, 'Echo');
  for (const uid of [guest, 'Robin', 'Mod']) {
    const response = await get(uid);
    assert.doesNotMatch(response.body, /Finch/);
    assert.equal(response.json().alias, null);
    assert.equal(response.json().posts[0].name, 'Echo');
  }
  assert.equal((await get('Mod', '/review?id=' + id)).json().author, 'Finch');
  assert.equal((await publish('SecondName')).statusCode, 409);
  assert.equal((await publish('eCHO', 'Robin', 'Robin')).statusCode, 409);
  assert.equal((await send('Robin', { action: 'post', message: 'Hi', showAs: 'Echo' })).statusCode, 409);
  assert.equal(checkNewUsername('ecHo').status, 409);
  assert.equal(renameAccount('Robin', 'ECHO', { by: 'Mod' }).status, 409);
  assert.equal(renameAccount('Finch', 'Swift', { by: 'Mod' }).ok, true);
  assert.equal((await get('finch-session')).json().alias, 'Echo');
  assert.equal((await get('Mod', '/review?id=' + id)).json().author, 'Swift');
  assert.equal((await upload('finch-session', [['notes.txt', 'Notes']], { account: 'Swift', alias: 'Echo' })).status, 201);
  assert.equal((await upload('Robin', [['notes.txt', 'Notes']], { account: 'Robin', alias: 'echo' })).status, 409);
  assert.equal((await send('finch-session', { action: 'post', message: 'Hidden' })).statusCode, 201);
  assert.equal((await send('finch-session', { action: 'post', message: 'Public', showAs: 'Swift' })).statusCode, 201);
  assert.deepEqual((await get(guest)).json().posts.map(p => p.name), ['Swift', null, 'Echo', 'Echo']);
  users.delete('Swift');
  users.create({ username: 'Swift', password: 'fixture', session_id: 'new-swift' });
  assert.equal((await get('new-swift')).json().alias, null);
  assert.equal((await publish('Echo', 'Swift', 'new-swift')).statusCode, 409);
  assert.equal((await get(guest)).json().posts.at(-1).name, 'Echo');
  assert.equal((await get('Mod', '/review?id=' + id)).json().author, null);
});

test('attachments are anonymous, compressed or download-only, and deleted with their post', async () => {
  const photo = await sharp({ create: { width: 2800, height: 280, channels: 3, background: 'teal' } })
    .withExif({ IFD0: { Artist: 'Robin' } }).png().toBuffer();
  const html = '<h1>Sample file</h1>';
  const files = [['Robin.png', photo], ['Robin.html', html]];
  assert.equal((await upload(guest, files)).status, 401);
  assert.equal((await upload('Robin', files, {}, false)).status, 403);
  assert.equal((await upload('Robin', files, { showAs: 'Mod' })).status, 409);
  const response = await upload('Robin', files);
  assert.equal(response.status, 201);
  const { id } = await response.json();
  const listing = await get(guest);
  assert.doesNotMatch(listing.body, /Robin/);
  const [post] = listing.json().posts;
  assert.equal(post.message, '');
  assert.deepEqual(post.attachments.map(a => a.extension), ['webp', 'html']);
  const path = '/files/' + id + '/';
  const image = await get(guest, path + 0);
  assert.equal(image.headers['content-type'], 'image/webp');
  const info = await sharp(image.rawPayload).metadata();
  assert.equal(info.width, 2560);
  assert.equal(info.exif, undefined);
  assert.equal(image.rawPayload.length, post.attachments[0].size);
  const file = await get(guest, path + 1);
  assert.equal(file.body, html);
  assert.equal(file.headers['content-type'], 'application/octet-stream');
  assert.match(file.headers['content-disposition'], /^attachment; filename="attachment-\d+-2.html"$/);
  assert.equal(file.headers['x-content-type-options'], 'nosniff');
  assert.match(file.headers['content-security-policy'], /sandbox/);
  assert.equal((await get('Mod', '/review?id=' + id)).json().author, 'Robin');
  assert.equal((await send('Mod', { action: 'delete', id })).statusCode, 200);
  assert.equal((await get(guest, path + 0)).statusCode, 404);
  assert.equal((await get(guest, path + 1)).statusCode, 404);
});

test('GIF uploads become animated WebP with the same frames, delays and loop count', async () => {
  const frame = background => sharp({ create: { width: 64, height: 48, channels: 3, background } }).png().toBuffer();
  const frames = await Promise.all([frame('red'), frame('blue')]);
  const gif = await sharp(frames, { join: { animated: true } }).gif({ delay: [100, 270], loop: 3 }).toBuffer();
  const result = await upload('Robin', [['demo.gif', gif]]);
  assert.equal(result.status, 201);
  const { id } = await result.json();
  const image = await get(guest, '/files/' + id + '/0');
  const info = await sharp(image.rawPayload, { animated: true }).metadata();
  assert.equal(info.format, 'webp');
  assert.equal(info.pages, 2);
  assert.equal(info.pageHeight, 48);
  assert.deepEqual(info.delay, [100, 270]);
  assert.equal(info.loop, 3);
});

test('the 10 MB limit is per file and failures never leave partial posts', async () => {
  const file = ['report.pdf', '%PDF-1.5'];
  assert.equal((await upload('Robin', Array(5).fill(file))).status, 413);
  assert.equal((await upload('Robin', [file, ['big.zip', Buffer.alloc(10_000_000)]])).status, 413);
  assert.equal((await get(guest)).json().posts.length, 0);
  const result = await upload('Robin', [file, ['data.bin', Buffer.alloc(9_999_999)]], { message: 'Files', showAs: 'Robin' });
  assert.equal(result.status, 201);
  const [post] = (await get(guest)).json().posts;
  assert.equal(post.name, 'Robin');
  assert.equal(post.message, 'Files');
  assert.equal(post.attachments.length, 2);
  assert.equal(post.attachments[1].size, 9_999_999);
});

test('post, review, filter and remove through the board on desktop and mobile', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
  t.after(() => browser.close());
  const errors = [];
  async function siteFonts(page) {
    if (!process.env.BOARD_SCREENSHOTS) return;
    const url = readFileSync('src/server.ts', 'utf8').match(/const GOOGLE_FONTS_URL = "([^"]+)"/)[1];
    await page.addStyleTag({ url }).catch(() => {});
    await page.evaluate(() => document.fonts.ready);
  }
  async function open(uid, width) {
    const page = await browser.newPage({ viewport: { width, height: 920 }, reducedMotion: 'reduce' });
    page.setDefaultTimeout(6000);
    page.on('pageerror', e => errors.push(e.message));
    await page.context().addCookies([{ url: origin, name: 'uid', value: uid }]);
    await page.goto(origin + '/board/');
    await page.locator(uid === guest ? '#guest' : '#new-post').waitFor();
    await siteFonts(page);
    return page;
  }
  const player = await open('Robin', 375);
  await player.click('#new-post');
  await player.fill('#message', 'Unfinished');
  await player.click('#reveal');
  await player.keyboard.press('Escape');
  await player.click('#new-post');
  assert.equal(await player.inputValue('#message'), 'Unfinished');
  assert.equal(await player.locator('#anonymous').getAttribute('aria-pressed'), 'true');
  await player.click('#write .wg-close');
  const post = async (text, named) => {
    await player.click('#new-post');
    await player.fill('#message', text);
    if (named) await player.click('#reveal');
    assert.equal(await player.locator('#publish').innerText(), 'Post');
    await player.click('#publish');
    await player.locator('article .message').filter({ hasText: text }).waitFor();
    assert.equal(await player.isVisible('#write'), false);
  };
  await post('Anyone up for a Slope tournament?', true);
  await post('Can we still play games offline?');
  await post('<b>Friday</b> or Saturday?');
  assert.equal(await player.locator('article b').count(), 0);
  assert.equal(await player.locator('article button').first().innerText(), 'Delete');
  const mod = await open('Mod', 1300);
  const card = mod.locator('article').nth(1);
  await card.getByRole('button', { name: 'Review' }).click();
  await mod.getByText('Posted by @Robin').waitFor();
  await mod.selectOption('#status', 'Confirmed');
  await mod.fill('#note', 'Yes. Download them before you go offline.');
  const shot = async (page, name) => {
    if (!process.env.BOARD_SCREENSHOTS) return;
    await page.screenshot({ path: join(process.env.BOARD_SCREENSHOTS, name + '.png'), fullPage: true, animations: 'disabled' });
  };
  await shot(mod, 'review');
  await mod.click('#review button[type=submit]');
  await card.getByText('Confirmed').waitFor();
  await shot(mod, 'desktop');
  const visitor = await open(guest, 360);
  assert.deepEqual(await visitor.locator('.byline').allTextContents(), ['Anonymous', 'Anonymous', '@Robin']);
  assert.equal(await visitor.isVisible('#new-post'), false);
  assert.equal(await visitor.locator('article button:visible').count(), 0);
  assert.match(await visitor.locator('.note:visible').innerText(), /Download them/);
  await visitor.selectOption('#compact-filter', 'Confirmed');
  await visitor.waitForFunction(() => document.querySelectorAll('article').length === 1);
  await shot(visitor, 'guest');
  await player.click('#refresh');
  await player.locator('.note:visible').waitFor();
  await shot(player, 'mobile');
  for (const page of [player, visitor, mod]) {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  }
  await card.getByRole('button', { name: 'Review' }).click();
  await mod.click('#remove');
  await mod.click('#delete');
  await mod.waitForFunction(() => document.querySelectorAll('article').length === 2);
  await player.locator('article button').first().click();
  await player.click('#delete');
  await player.locator('#manage').waitFor({ state: 'hidden' });
  assert.equal((await get(guest)).json().posts.length, 1);
  await player.click('#new-post');
  const png = await sharp('static/assets/media/images/game-artwork/infinite-wordle-local-gameplay.webp').png().toBuffer();
  await player.setInputFiles('#files', { name: 'Robin.png', mimeType: 'image/png', buffer: png });
  await player.evaluate(() => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File(['draft'], 'old.txt'));
    document.querySelector('#message').dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true }));
  });
  await player.getByRole('button', { name: 'Remove old.txt' }).click();
  await player.evaluate(() => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['One guess left'], 'clue.txt'));
    document.querySelector('#message').dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true }));
  });
  await player.keyboard.press('Escape');
  await player.click('#new-post');
  assert.equal(await player.locator('#previews > div').count(), 2);
  await player.fill('#message', 'Anyone know the last word?');
  await player.locator('#previews img').evaluate(img => img.decode());
  await shot(player, 'phone-attachments');
  await player.setViewportSize({ width: 1300, height: 880 });
  await player.getByRole('button', { name: 'Attach', exact: true }).hover();
  await shot(player, 'composer');
  if (process.env.BOARD_SCREENSHOTS) await player.locator('#write').screenshot({ path: join(process.env.BOARD_SCREENSHOTS, 'form.png') });
  await player.click('#publish');
  await player.locator('article .attachments img').waitFor();
  await player.reload();
  await siteFonts(player);
  await player.locator('article .attachments img').evaluate(img => img.decode());
  await shot(player, 'attachments');
  await player.click('article .attachments img');
  await player.locator('#photo img').evaluate(img => img.decode());
  await player.keyboard.press('Escape');
  const download = player.waitForEvent('download');
  await player.click('article a[download]');
  const file = await download;
  assert.match(file.suggestedFilename(), /^attachment-\d+-2.txt$/);
  assert.equal(readFileSync(await file.path(), 'utf8'), 'One guess left');
  await player.click('#new-post');
  assert.equal(await player.locator('#previews > div').count(), 0);
  await player.setInputFiles('#files', { name: 'images.gif', mimeType: 'image/gif', buffer: png });
  await player.click('#publish');
  await player.waitForFunction(() => document.querySelectorAll('article .attachments img').length === 2);
  await mod.reload();
  await mod.locator('article').first().getByRole('button', { name: 'Review', exact: true }).click();
  await mod.locator('#manage .attachments img').evaluate(img => img.decode());
  await mod.getByText('Posted by @Robin').waitFor();

  users.create({ username: 'River', password: 'fixture', session_id: 'river' });
  const writer = await open('river', 375);
  await writer.click('#new-post');
  await writer.click('#custom');
  await writer.fill('#alias', 'Robin');
  await writer.fill('#message', 'Did the tournament move to Friday?');
  await writer.click('#publish');
  await writer.getByText('That username is taken.').waitFor();
  assert.equal(await writer.inputValue('#message'), 'Did the tournament move to Friday?');
  await writer.fill('#alias', 'NightOwl');
  await shot(writer, 'custom-mobile');
  await writer.setViewportSize({ width: 1300, height: 880 });
  const captureForm = async name => {
    if (process.env.BOARD_SCREENSHOTS) await writer.locator('#write').screenshot({
      path: join(process.env.BOARD_SCREENSHOTS, name + '.png'), animations: 'disabled',
    });
  };
  await captureForm('custom');
  await writer.click('#publish');
  await writer.getByText('@NightOwl (you)').waitFor();
  await writer.reload();
  await siteFonts(writer);
  await writer.click('#new-post');
  assert.equal(await writer.locator('#anonymous').getAttribute('aria-pressed'), 'true');
  await writer.getByRole('button', { name: '@NightOwl' }).click();
  assert.equal(await writer.isVisible('#alias'), false);
  await writer.fill('#message', 'Found the schedule!');
  await writer.setInputFiles('#files', { name: 'schedule.txt', mimeType: 'text/plain', buffer: Buffer.from('Friday') });
  await captureForm('custom-saved');
  await writer.click('#publish');
  await writer.getByText('@NightOwl (you)').nth(1).waitFor();
  await visitor.reload();
  await visitor.getByText('@NightOwl', { exact: true }).nth(1).waitFor();
  assert.equal(await visitor.getByText(/River/).count(), 0);
  assert.deepEqual(errors, []);
});
