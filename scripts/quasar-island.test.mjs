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
// Set this to the Quasar tool build directory to exercise the real static React card.
const quasarBuild = process.env.QUASAR_ISLAND_BUILD;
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
  if (quasarBuild) await site.register(serveStatic, {
    root: join(quasarBuild, 'static'), prefix: '/tools/quasar/_next/static/', decorateReply: false,
  });
  site.get('/tools/quasar/toolbar-block', async (_, reply) => {
    reply.header('content-security-policy', "frame-ancestors 'self'").type('text/html');
    if (quasarBuild) return readFile(join(quasarBuild, 'server/app/toolbar-block.html'), 'utf8');
    return `<!doctype html><body><button title="Show seconds"></button><script>
      window.onmessage = e => {
        if (e.source !== parent || e.origin !== location.origin || e.data.type !== 'quasar:block-data') return;
        document.querySelector('button').textContent = e.data.block.periods[0].class.name;
        parent.postMessage({type:'quasar:block-height',height:299}, location.origin);
      };
      onkeydown = e => { if (e.key === 'Escape') parent.postMessage({type:'quasar:block-close'}, location.origin); };
      parent.postMessage({type:'quasar:block-ready'}, location.origin);
    </script>`;
  });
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
    const serverTime = data.serverTime || date(0);
    if (!data.native) return { ...data, serverTime };
    const localClock = new Intl.DateTimeFormat('en-GB', { timeZone: data.timeZone, hour: '2-digit', minute: '2-digit' });
    const periods = data.periods.map((p, index) => ({
      ...p, date: data.today, status: index ? 'upcoming' : 'current',
      start: localClock.format(new Date(p.startAt)), end: localClock.format(new Date(p.endAt)),
      class: { id: data.classes[index].id, name: p.name, room: p.room, teacher: p.teacher ?? (index ? 'Ms. Rivera' : 'Mr. Lee'),
        color: index ? '#2667b8' : '#9034af' },
    }));
    return { ...data, serverTime, block: { serverTime, periods, today: data.today, timeZone: data.timeZone,
      hasSetup: true, privateSchedule: false, noSchedule: false } };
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

  for (const mode of ['direct', 'cloak', 'launcher', 'phone']) await t.test(mode + ' embeds Quasar Block and handles Escape inside it', async sub => {
    const phone = mode === 'phone';
    const { page, trigger, dialog } = await visit(sub, phone ? 'direct' : mode, phone ? {
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce',
    } : {}, data => { data.native = true; });
    assert.equal(await dialog.locator('iframe').count(), 0);
    await trigger.press('Enter');
    const iframe = dialog.locator('iframe.quasar-block.loaded');
    await iframe.waitFor();
    await page.waitForTimeout(520);
    const card = iframe.contentFrame();
    await card.getByText('Algebra', { exact:true }).waitFor();
    // The card's frame is in a shadow root: a style added to the tab can't hide it, and it keeps its own look.
    assert.deepEqual(await iframe.evaluate(el => {
      const style = el.ownerDocument.createElement('style');
      style.textContent = 'iframe { display: none !important; height: 5px !important; }';
      el.ownerDocument.head.append(style);
      const { borderTopWidth, display } = getComputedStyle(el);
      return [el.getRootNode() instanceof ShadowRoot, borderTopWidth, display, el.getBoundingClientRect().height > 100];
    }), [true, '0px', 'block', true]);
    assert.equal(await dialog.locator('.block-status').isVisible(), false);
    await dialog.getByText('Graph equations', { exact:true }).waitFor();
    const clock = card.getByTitle('Show seconds');
    if (quasarBuild) {
      await card.getByText('Art', { exact:true }).waitFor();
      await card.getByText('Ms. Rivera', { exact:true }).waitFor();
      await card.getByRole('progressbar').waitFor();
      assert.ok(await card.locator('#toolbar-block').evaluate(el => el.scrollWidth <= el.clientWidth));
      await capture(page, 'block-' + mode);
    }
    await clock.click();
    if (quasarBuild) {
      await card.getByTitle('Hide seconds').waitFor();
      await page.waitForTimeout(400);
      await capture(page, 'block-hover-' + mode);
    }
    await page.keyboard.press('Escape');
    await dialog.locator('iframe').waitFor({ state: 'detached' });
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
  });

  await t.test('slow, failed and retried native card never paint a replacement schedule', async sub => {
    const { page, trigger, dialog } = await visit(sub, 'direct', {}, data => { data.native = true; });
    await page.evaluate(() => {
      window.legacyFrames = 0;
      function sample() {
        const root = document.querySelector('#quasar-island');
        if (root?.querySelector('.schedule,.clock,.nextline') || /In class|remaining|Room 217/.test(root?.textContent)) window.legacyFrames++;
        requestAnimationFrame(sample);
      }
      sample();
      new MutationObserver(sampleOnce).observe(document.body, { childList: true, subtree: true });
      function sampleOnce() {
        if (document.querySelector('#quasar-island .schedule')) window.legacyFrames++;
      }
    });
    const path = '**/tools/quasar/toolbar-block';
    await page.route(path, route => route.abort());
    await trigger.press('Enter');
    await dialog.getByText('Loading schedule…').waitFor();
    await dialog.getByText('Graph equations').waitFor();
    await page.waitForTimeout(600);
    await capture(page, 'failed-card');
    await page.keyboard.press('Escape');
    await dialog.locator('iframe').waitFor({ state: 'detached' });
    await page.unroute(path);
    let resume;
    const delayed = new Promise(resolve => { resume = resolve; });
    await page.route(path, async route => { await delayed; await route.continue(); });
    await trigger.press('Enter');
    await dialog.getByText('Loading schedule…').waitFor();
    await page.waitForTimeout(600);
    resume();
    await dialog.locator('iframe.loaded').waitFor();
    await dialog.locator('.todo .check').click();
    await dialog.locator('.todo.done').waitFor();
    assert.equal(await page.evaluate(() => window.legacyFrames), 0);
  });

  await t.test('long names fit beside a scrollable homework list at Chromebook and phone widths', async sub => {
    const { page, trigger, dialog } = await visit(sub, 'direct', { viewport: { width: 1200, height: 580 } }, data => {
      data.native = true;
      data.timeZone = 'America/New_York';
      data.serverTime = '2026-12-15T13:20:00Z';
      data.today = '2026-12-15';
      Object.assign(data.periods[0], {
        name: 'SPANISH 2R', label: 'Period 2B', room: '109', teacher: 'MARTINEZ-SERRANO, ALEXANDRA',
        startAt: '2026-12-15T13:10:00Z', endAt: '2026-12-15T13:50:00Z',
      });
      Object.assign(data.periods[1], {
        name: 'Homeroom', teacher: '', room: '', startAt: '2026-12-15T13:51:00Z', endAt: '2026-12-15T14:10:00Z',
      });
      const task = (title, dueDate, className = 'ALGEBRA 2H', completed = false) =>
        ({ ...data.tasks[0], id: randomUUID(), title, dueDate, className, completed });
      data.tasks = [
        task('Unit 7 HW #4', '2026-12-11'), task('Class Engagement/Participation', '2026-12-11', 'SPANISH 2R'),
        task('Unit 7 HW #5', data.today), task('Review the first chapter and write a short response', '2026-12-16', 'ENGLISH'),
        ...Array.from({ length: 11 }, (_, i) => task('Reading ' + (i + 1), null, 'ENGLISH')),
        task('Finished', '2026-12-01', 'ALGEBRA 2H', true),
      ];
    });
    await trigger.press('Enter');
    const frame = dialog.locator('iframe.loaded');
    await frame.waitFor();
    await page.waitForTimeout(600);
    const list = dialog.locator('.list');
    assert.equal(await dialog.locator('.count').innerText(), '15');
    assert.deepEqual((await list.locator('.label span').allTextContents()).slice(0, 3),
      ['Unit 7 HW #4', 'Class Engagement/Participation', 'Unit 7 HW #5']);
    assert.deepEqual((await list.locator('.due').allTextContents()).slice(0, 3), ['Dec 11', 'Dec 11', 'Today']);
    assert.equal(await list.locator('.done .due').innerText(), 'Done');
    for (const [width, height] of [[1200, 580], [1043, 530], [650, 530], [390, 844], [320, 640]]) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(350);
      const box = await dialog.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width && box.y + box.height <= height);
      const card = await frame.boundingBox();
      const listHeight = await list.evaluate(el => el.clientHeight);
      if (width >= 650) {
        assert.ok(card.width >= 295);
        assert.ok(Math.abs(listHeight - (card.height - 48)) <= 1);
      } else assert.equal(listHeight, 145);
      assert.ok(await list.evaluate(el => el.scrollHeight > el.clientHeight && el.scrollWidth <= el.clientWidth));
      const label = list.locator('.label span').nth(1);
      assert.ok(await label.evaluate(el => el.scrollHeight <= el.clientHeight + 1));
      if (quasarBuild) {
        const block = frame.contentFrame().locator('#toolbar-block');
        assert.ok(await block.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= innerHeight + 1));
        const teacher = frame.contentFrame().getByText('MARTINEZ-SERRANO, ALEXANDRA', { exact: true });
        await teacher.waitFor();
        if (width >= 650) assert.ok((await teacher.boundingBox()).height < 30);
        await capture(page, 'roomy-' + width);
      }
    }
  });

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
    await dialog.getByText('Schedule unavailable.').waitFor();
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

  await t.test('pending homework stays above completed work through toggles, edits and reloads', async sub => {
    const { page, trigger, dialog } = await visit(sub, 'direct', {}, data => {
      const task = (title, dueDate, dueTime = null, completed = false) =>
        ({ ...data.tasks[0], id: randomUUID(), title, dueDate, dueTime, completed });
      data.serverTime = '2026-12-15T12:00:00Z';
      data.today = '2026-12-15';
      data.tasks = [
        ...Array.from({ length: 7 }, (_, i) => task('Old ' + i, '2025-09-01', null, true)),
        task('Undated', null), task('Afternoon', '2026-09-01', '14:00'),
        task('Overdue', '2026-08-01'), task('Morning', '2026-09-01', '08:00'),
      ];
    });
    const list = dialog.locator('.list');
    const names = () => list.locator('.label span').allTextContents();
    const toggle = title => list.getByRole('button', { name: 'Toggle assignment ' + title, exact: true }).click();
    const first = async title => {
      await list.locator('.todo:first-child').getByText(title, { exact: true }).waitFor();
      assert.equal(await list.evaluate(el => el.scrollTop), 0);
    };
    await trigger.press('Enter');
    await first('Overdue');
    assert.deepEqual((await names()).slice(0, 5), ['Overdue', 'Morning', 'Afternoon', 'Undated', 'Old 0']);
    await toggle('Overdue');
    await first('Morning');
    await toggle('Overdue');
    await first('Overdue');
    await list.getByRole('button', { name: 'Edit Undated' }).click();
    await dialog.locator('[name=due]').fill('2026-07-01');
    await dialog.locator('.save').click();
    await first('Undated');
    await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await page.keyboard.press('Escape');
    await trigger.press('Enter');
    await first('Undated');
    await page.reload();
    await trigger.press('Enter');
    await first('Undated');
    assert.deepEqual((await names()).slice(0, 5), ['Undated', 'Overdue', 'Morning', 'Afternoon', 'Old 0']);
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

  await t.test('an edit refused because of a change on another device can be saved again', async sub => {
    const { page, trigger, dialog } = await visit(sub, 'direct');
    await trigger.press('Enter');
    await dialog.getByText('Graph equations', { exact: true }).waitFor();
    await dialog.locator('.edit').click();
    const form = dialog.locator('#quasar-form');
    await form.locator('[name=title]').fill('Graph six equations');
    // Another device adds a time and changes the notes and the title.
    Object.assign(state.data.tasks[0], { title: 'Graph five equations', notes: 'Page 83', dueTime: '09:30', version: 2 });
    await form.locator('.save').click();
    await dialog.getByText('Quasar returned HTTP 409.').waitFor();
    await page.waitForFunction(() => document.querySelector('#quasar-form [name=notes]').value === 'Page 83');
    assert.equal(await form.locator('[name=title]').inputValue(), 'Graph six equations');
    assert.equal(await dialog.getByText('Quasar returned HTTP 409.').isVisible(), true);
    await form.locator('.save').click();
    await form.waitFor({ state: 'hidden' });
    const { title, notes, dueTime, classId, version } = state.data.tasks[0];
    assert.deepEqual({ title, notes, dueTime, classId, version },
      { title: 'Graph six equations', notes: 'Page 83', dueTime: '09:30', classId: 'math', version: 3 });
    assert.deepEqual(state.writes.map(write => write.version), [1, 2]);

    // An assignment that is gone keeps being refused, with the text still there.
    await dialog.locator('.edit').click();
    await form.locator('[name=notes]').fill('Mine');
    state.data.tasks = [];
    for (let i = 0; i < 2; i++) {
      await form.locator('.save').click();
      await dialog.getByText('Quasar returned HTTP 409.').waitFor();
      await form.locator('.save:enabled').waitFor();
    }
    assert.equal(await form.locator('[name=notes]').inputValue(), 'Mine');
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
    await dialog.getByRole('button', { name: 'Create account or sign in', exact: true }).waitFor();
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
