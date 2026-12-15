// node --import tsx --test scripts/quasar-island.test.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import serveStatic from '@fastify/static';
import Fastify from 'fastify';
import { chromium } from 'playwright';

const source = file => readFile(new URL('../' + file, import.meta.url), 'utf8');
const loopback = { host: '127.0.0.1', port: 0 };
const api = '/tools/quasar/api/toolbar';
const date = delta => new Date(Date.now() + delta).toISOString();

function fixture() {
  const data = {
    status: 'ready', webgfaUsername: 'Student', accountId: randomUUID(), timeZone: 'UTC',
    today: date(0).slice(0, 10), classes: [{ id: 'math', name: 'Algebra' }, { id: 'art', name: 'Art' }],
    periods: [
      { name: 'Algebra', room: '217', label: 'Period 3', kind: 'class', startAt: date(-900000), endAt: date(768000) },
      { name: 'Art', room: '105', label: 'Period 4', kind: 'class', startAt: date(1068000), endAt: date(3000000) },
    ],
    tasks: [{ id: randomUUID(), title: 'Graph equations', classId: 'math', className: 'Algebra', notes: 'Page 82',
      dueDate: date(86400000).slice(0, 10), dueTime: '13:00', completed: false, reminderAt: null, version: 1 }],
  };
  return { data, writes: [], reads: 0 };
}

async function origins(t, state) {
  const site = Fastify();
  const bucket = Fastify();
  const previous = process.env.WEBGFA_LAUNCHER_ORIGIN;
  t.after(async () => {
    await Promise.all([site.close(), bucket.close()]);
    if (previous === undefined) delete process.env.WEBGFA_LAUNCHER_ORIGIN;
    else process.env.WEBGFA_LAUNCHER_ORIGIN = previous;
  });
  const local = async file => (await source(file)).replaceAll('https://webgfa.ziona.dev', upstream)
    .replaceAll('https://hwps.schoology.com', upstream + '/departed');
  bucket.get('/index.html', async (_, reply) => reply.type('text/html').send(await local('s3/index.html')));
  bucket.get('/sw.js', async (_, reply) => reply.type('text/javascript').send(await local('s3/sw.js')));
  const launcher = (await bucket.listen(loopback)).replace('127.0.0.1', 'bucket.s3.localhost');
  process.env.WEBGFA_LAUNCHER_ORIGIN = launcher;
  const { registerLauncher } = await import('../src/launcher.ts');
  registerLauncher(site);
  await site.register(serveStatic, { root: fileURLToPath(new URL('../static/assets/', import.meta.url)), prefix: '/assets/' });
  for (const url of ['/assets/js/about-blank.js', '/assets/sw/launcher.js']) {
    site.get(url, async (_, reply) => reply.type('text/javascript').send(await local('static' + url)));
  }
  const toolbar = (await source('static/toolbar.html')).replace('</head>', `
    <meta name="webgfa-quasar" data-controller="/assets/js/quasar-toolbar.js"
      data-island="/assets/js/quasar-island.js" data-css="/assets/css/quasar-island.css"></head>`).replace('<!-- toolbar-assets -->', `
    <link rel="stylesheet" href="/assets/css/messages.css">
    <script defer data-autostart src="/assets/js/message-toasts.js"></script>`);
  site.get('/toolbar.html', (_, reply) => reply.type('text/html').send(toolbar));
  site.get('/', (_, reply) => reply.type('text/html').send(`<!doctype html><title>Game</title>
    <meta name="webgfa-user" content="${state.data.webgfaUsername}">
    <script type="module" src="/assets/js/about-blank.js"></script>
    <body style="background:#243158"><button>Play</button></body>`));
  site.get('/departed', () => 'Opener redirected');
  site.get('/api/get-user', () => ({ user: state.data.webgfaUsername }));
  site.get('/api/getTools', () => ({ base: { Quasar: '/tools/quasar' } }));
  site.get('/api/getGames', () => ({ base: {} }));
  site.get('/api/p2p/config', () => ({}));
  site.get('/api/trpc/session', () => ({ result: { data: { user: { id: 'messages-student' } } } }));
  site.get('/api/trpc/chat.inbox', () => ({ result: { data: { rows: [], unreadChats: 2, unreadAt: date(0) } } }));
  site.route({ method: ['GET', 'POST'], url: api, handler(req, reply) {
    reply.header('Cache-Control', 'private, no-store');
    const data = state.data;
    if (req.method === 'GET') {
      state.reads++;
      if (req.query.summary === '1' && data.status === 'ready') {
        const tasks = data.tasks.filter(task => task.reminderAt && !task.completed).map(({ notes, ...task }) => task);
        return { ...data, periods: [], classes: [], tasks, serverTime: date(0) };
      }
    } else {
      const input = req.body;
      state.writes.push(input);
      if (input.accountId !== data.accountId || !input.mutationId) return reply.code(409).send({});
      const task = input.action === 'add' ? { id: randomUUID(), version: 0, completed: false } : data.tasks.find(row => row.id === input.id);
      if (!task || (task.version && task.version !== input.version)) return reply.code(409).send({});
      if (!task.version) data.tasks.push(task);
      for (const field of ['title', 'notes', 'dueDate', 'dueTime', 'classId', 'completed']) {
        if (field in input) task[field] = input[field];
      }
      task.className = data.classes.find(row => row.id === task.classId)?.name;
      task.version++;
    }
    return { ...data, serverTime: date(0) };
  } });
  const upstream = await site.listen(loopback);
  return { launcher, upstream };
}

async function capture(page, name) {
  if (process.env.QUASAR_ISLAND_SCREENSHOTS) {
    await page.screenshot({ path: join(process.env.QUASAR_ISLAND_SCREENSHOTS, name + '.png') });
  }
}

test('Quasar toolbar popup', async t => {
  const state = fixture();
  const { launcher, upstream } = await origins(t, state);
  const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined,
    args: ['--no-proxy-server', '--host-resolver-rules=MAP bucket.s3.localhost 127.0.0.1, EXCLUDE 127.0.0.1, MAP * ~NOTFOUND'] });
  t.after(() => browser.close());

  async function visit(sub, mode, options = {}, prepare) {
    Object.assign(state, fixture());
    prepare?.(state.data);
    const context = await browser.newContext({ viewport: { width: 1043, height: 530 }, ...options });
    const errors = [];
    sub.after(async () => {
      await context.close();
      assert.deepEqual(errors, []);
    });
    context.on('weberror', err => errors.push(err.error().message));
    context.setDefaultTimeout(12000);
    await context.route('**/*', route => [launcher, upstream].includes(new URL(route.request().url()).origin)
      ? route.continue() : route.abort());
    await context.addInitScript(() => {
      if (location.protocol === 'http:') localStorage.setItem('webgfa-toolbar-tour-v1', '1');
      window.EventSource = undefined;
    });
    let page = await context.newPage();
    if (mode === 'direct') await page.goto(upstream + '/toolbar.html');
    else {
      const popup = context.waitForEvent('page');
      await page.goto(mode === 'launcher' ? launcher + '/index.html' : upstream, { waitUntil: 'commit' });
      page = await popup;
      assert.equal(page.url(), 'about:blank');
      if (mode === 'launcher') await page.locator('body[data-startup="page ready"]').waitFor();
    }
    const toolbar = mode === 'direct' ? page : page.frameLocator('#site-frame');
    const trigger = toolbar.locator('#page-quasar');
    const dialog = toolbar.locator('#quasar-island');
    await trigger.waitFor();
    await toolbar.locator('nav.toolbar .wgf-trigger[aria-label="Messages, 2 unread chats"]').waitFor();
    return { page, toolbar, trigger, dialog };
  }

  await t.test('hover reveals the schedule and leaves the game usable after dismissal', async sub => {
    const { page, toolbar, trigger, dialog } = await visit(sub, 'direct');
    await trigger.hover();
    await toolbar.locator('#page-quasar[aria-expanded="true"]').waitFor();
    await dialog.getByText('Graph equations', { exact: true }).waitFor();
    await page.waitForFunction(() => document.querySelector('#quasar-island')?.style.pointerEvents === 'auto');
    await dialog.hover();
    await page.waitForTimeout(500);
    const clip = await dialog.evaluate(el => el.style.clipPath);
    assert.match(clip, /^path\(/);
    await capture(page, 'desktop');
    const clock = dialog.locator('.schedule .clock .time');
    const first = await clock.innerText();
    assert.match(first, /^\d{1,2}:\d{2}$/);
    await page.waitForFunction(value => document.querySelector('.schedule .clock .time').innerText !== value, first);
    await page.mouse.move(5, 510);
    await toolbar.locator('#page-quasar[aria-expanded="false"]').waitFor();
    await page.waitForFunction(() => document.querySelector('#quasar-island')?.style.clipPath === 'inset(50%)');
    await toolbar.frameLocator('#webgfa-page').getByText('Play').click();
    assert.equal(state.writes.length, 0);
  });

  for (const mode of ['cloak', 'launcher']) await t.test(mode + ' keyboard and homework sync', async sub => {
    const { page, toolbar, trigger, dialog } = await visit(sub, mode);
    await trigger.press('Enter');
    await toolbar.locator('#quasar-close:focus').waitFor();
    await dialog.getByText('Graph equations', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await toolbar.locator('#page-quasar:focus[aria-expanded="false"]').waitFor();
    await trigger.press('Space');
    await toolbar.locator('#quasar-add').click();
    const form = toolbar.locator('#quasar-form');
    await form.locator('[name=title]').fill('Sketch a landscape');
    await form.locator('[name=classId]').selectOption('art');
    await form.locator('[name=due]').fill(date(86400000).slice(0, 10));
    await form.locator('[name=dueTime]').fill('14:15');
    await form.locator('.save').click();
    const row = title => dialog.locator('.todo').filter({ hasText: title });
    await row('Sketch a landscape').locator('.edit').click();
    await form.locator('[name=title]').fill('Sketch the park');
    await form.locator('.save').click();
    await row('Sketch the park').locator('.check').click();
    await row('Sketch the park').locator('.check[aria-pressed=true]:focus').waitFor();
    assert.deepEqual(state.writes.map(item => item.action), ['add', 'edit', 'complete']);
    assert.equal(state.writes[0].dueTime, '14:15');
    assert.equal(state.writes[0].classId, 'art');
    assert.equal(new Set(state.writes.map(item => item.mutationId)).size, 3);
    assert.equal(state.data.tasks[1].completed, true);
    await capture(page, mode);
  });

  await t.test('only recent homework reminders appear and dismissal persists across reloads', async sub => {
    const { page, trigger, dialog } = await visit(sub, 'direct', {}, data => {
      const task = data.tasks[0];
      data.tasks.push(
        { ...task, id: randomUUID(), title: 'Too old', reminderAt: date(-360000) },
        { ...task, id: randomUUID(), title: 'Completed', completed: true, reminderAt: date(-5000) },
        { ...task, id: randomUUID(), title: 'Read chapter two', reminderAt: date(-10000) },
      );
    });
    const reminder = page.locator('#quasar-reminder');
    await reminder.getByText(/Read chapter two/).waitFor();
    await capture(page, 'reminder');
    await reminder.getByRole('button').click();
    await reminder.waitFor({ state: 'hidden' });
    const response = page.waitForResponse(res => res.url().endsWith(api + '?summary=1'));
    await page.reload();
    await response;
    await trigger.press('Enter');
    await dialog.getByText('Graph equations', { exact: true }).waitFor();
    assert.equal(await reminder.isVisible(), false);
    assert.equal(state.writes.length, 0);
  });

  await t.test('a failed save keeps the draft and returns keyboard focus to Save', async sub => {
    const { page, trigger, dialog } = await visit(sub, 'direct');
    await trigger.press('Enter');
    await dialog.getByText('Graph equations', { exact: true }).waitFor();
    await dialog.locator('.edit').click();
    const form = dialog.locator('#quasar-form');
    await form.locator('[name=notes]').fill('My draft');
    await page.route('**' + api, route => route.fulfill({ status: 503, json: { error: 'Please retry' } }));
    await form.locator('.save').press('Enter');
    await dialog.getByText('Please retry').waitFor();
    await form.locator('.save:focus').waitFor();
    assert.equal(await form.locator('[name=notes]').inputValue(), 'My draft');
  });

  await t.test('signout clears the schedule, homework and unsaved private text', async sub => {
    const { page, trigger, dialog } = await visit(sub, 'direct');
    await trigger.press('Enter');
    await dialog.getByText('Graph equations', { exact: true }).waitFor();
    await dialog.locator('.edit').click();
    const notes = dialog.locator('[name=notes]');
    await notes.fill('Private draft');
    state.data = { status: 'guest' };
    await page.evaluate(() => dispatchEvent(new StorageEvent('storage', { key: 'webgfa-signed-in' })));
    await dialog.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
    assert.doesNotMatch(await dialog.textContent(), /Graph equations|Algebra|Room 217|Private draft/);
    assert.equal(await notes.inputValue(), '');
    assert.doesNotMatch(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage])), /Graph equations|Private draft/);
    assert.equal(state.writes.length, 0);
  });

  await t.test('touch opens and dismisses on a narrow phone', async sub => {
    const { page, toolbar, trigger, dialog } = await visit(sub, 'direct', {
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce',
    });
    await trigger.tap();
    await dialog.getByText('Graph equations', { exact: true }).waitFor();
    const rect = await dialog.boundingBox();
    assert.ok(rect.x >= 0 && rect.x + rect.width <= 390);
    await capture(page, 'phone');
    await toolbar.locator('#quasar-close').tap();
    await toolbar.locator('#page-quasar[aria-expanded="false"]').waitFor();
  });
});
