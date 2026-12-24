// node --test scripts/account-pages.test.mjs (set CHROME to use an existing Chromium install)
// The login, account, rename and settings pages, served from static/ with made-up API answers.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { chromium } from 'playwright';

const base = 'https://site.test';
const root = resolve(import.meta.dirname, '../static');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
let browser;
before(async () => { browser = await chromium.launch({ executablePath: process.env.CHROME || undefined }); });
after(() => browser?.close());

// api(path, body, method) returns { status, text | json }, 'abort' or undefined (404). `user` is what the server puts in the page.
// `routes` answers an address itself, before anything else does.
async function open(t, path, api, { user, storage = {}, head = '', routes = {} } = {}) {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  t.after(() => context.close());
  const posts = [], errors = [];
  await context.addInitScript(values => {
    window.config = { email: { enabled: true }, defaultColors: { main: '#007bff', mainText: '#ffffff', buttonText: '#ffffff', bg: '#000000' } };
    for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value);
  }, storage);
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    const own = routes[(url.origin === base ? '' : url.origin) + url.pathname];
    if (own) return own(route);
    if (url.origin !== base) return route.abort();
    if (url.pathname.startsWith('/api/')) {
      const body = request.postData() ? request.postDataJSON() : null;
      if (request.method() === 'POST') posts.push([url.pathname, body]);
      const answer = await api(url.pathname, body, request.method());
      if (answer === 'abort') return route.abort();
      if (!answer) return route.fulfill({ status: 404, body: '' });
      return route.fulfill(answer.json ? { json: answer.json } : { status: answer.status, contentType: 'text/plain', body: answer.text });
    }
    const file = join(root, url.pathname.endsWith('/') ? url.pathname + 'index.html' : url.pathname);
    if (!existsSync(file)) return route.fulfill({ status: 404, body: '' });
    let body = readFileSync(file);
    if (file.endsWith('.html')) body = body.toString().replace('<head>', '<head>' + (user ? `<meta name="webgfa-user" content="${user}">` : '') + head);
    return route.fulfill({ contentType: types[extname(file)] ?? 'application/octet-stream', body });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  // An address that never answers would hold up the load.
  await page.goto(base + path, { waitUntil: Object.keys(routes).some(path => path.endsWith('/main.js')) ? 'commit' : 'load' });
  return { page, errors, sent: path => posts.filter(([name]) => name === path).map(([, body]) => body) };
}

/** Copies the text from a field of its own, then pastes it with the keyboard. */
async function paste(page, id, text) {
  await page.evaluate(text => {
    const from = document.body.appendChild(document.createElement('textarea'));
    from.id = 'copy-from';
    from.value = text;
    from.select();
  }, text);
  await page.keyboard.press('ControlOrMeta+C');
  await page.evaluate(() => document.getElementById('copy-from').remove());
  await page.locator(id).focus();
  await page.keyboard.press('ControlOrMeta+V');
}

test('a pasted code keeps its last digit when it has spaces, and keys typed in a full field change nothing', async t => {
  let confirm;
  const { page, sent } = await open(t, '/account/', path => ({
    '/api/get-email': { json: { email: 'old@example.com' } },
    '/api/request-email-change': { json: {} },
    '/api/request-password-reset': { status: 200, text: 'Sent.' },
    '/api/confirm-email-change': confirm,
  })[path]);
  confirm = { status: 400, text: 'Wrong code.' };
  await page.fill('#newEmail', 'new@example.com');
  await page.click('#emailChangeForm button');
  await page.locator('#emailCode').waitFor();
  await paste(page, '#emailCode', ' 123 456 ');
  await page.waitForFunction(() => document.getElementById('emailAlert').textContent === 'Wrong code.');
  assert.deepEqual(sent('/api/confirm-email-change'), [{ code: '123456' }]);
  /** Types a digit at the end, after the third digit and at the start of a full field, and pastes one there. */
  const crowd = async id => {
    const field = page.locator(id);
    for (const at of [6, 3, 0]) {
      await field.evaluate((input, at) => input.setSelectionRange(at, at), at);
      await field.pressSequentially('7');
      assert.equal(await field.inputValue(), '123456', `${id}, a key at ${at}`);
    }
    await paste(page, id, '7');
    assert.equal(await field.inputValue(), '123456', `${id}, a paste`);
  };
  await crowd('#emailCode');
  await page.waitForTimeout(200);
  assert.equal(sent('/api/confirm-email-change').length, 1, 'extra digits do not use up another try');
  await page.fill('#emailCode', '');
  await page.locator('#emailCode').pressSequentially('654321');
  await page.waitForTimeout(200);
  assert.deepEqual(sent('/api/confirm-email-change').at(-1), { code: '654321' });

  await page.fill('#usernameReset', 'alex');
  await page.click('#resetPassword');
  await page.locator('#resetCode').waitFor();
  await paste(page, '#resetCode', '123 456');
  assert.equal(await page.inputValue('#resetCode'), '123456');
  await crowd('#resetCode');
});

test('the rename page stays and says so when logging out failed', async t => {
  let answer;
  const { page } = await open(t, '/account/rename/', path => path === '/api/logout' ? answer : undefined);
  for (const [next, expected] of [['abort', /^Couldn't reach the site\./], [{ status: 503, text: '<h1>down</h1>' }, /^The site is unavailable\./],
    [{ status: 429, text: 'slow down' }, /^Couldn't log you out\./]]) {
    answer = next;
    await page.evaluate(() => { document.getElementById('alertText').textContent = ''; });
    await page.click('#logout');
    await page.waitForFunction(() => document.getElementById('alertText')?.textContent);
    assert.match(await page.locator('#alertText').innerText(), expected);
    assert.equal(page.url(), base + '/account/rename/');
  }
  answer = { status: 200, text: '' };
  await page.click('#logout');
  await page.waitForURL(base + '/login/');
});

test('a cloak whose upload failed is marked for the toolbar to send later', async t => {
  let answer = () => 'abort';
  const { page, sent } = await open(t, '/settings/', (path, body, method) => path === '/api/cloak' && method === 'POST' ? answer(body) : undefined, { user: 'Alex' });
  const pick = async name => {
    await page.click('.cloak-select .wg-select__trigger');
    await page.locator('#cloak-options [role="option"]').filter({ hasText: name }).first().click();
  };
  const saved = () => page.evaluate(() => ['nameAB', 'webgfa-cloak-at', 'webgfa-cloak-pending'].map(key => localStorage.getItem(key)));
  await pick('Clever');
  await page.waitForTimeout(200);
  assert.equal((await saved())[2], 'Alex');
  answer = () => ({ json: { cloak: { updatedAt: 3000 } } });
  await pick('Clever');
  await page.waitForFunction(() => localStorage.getItem('webgfa-cloak-at') === '3000');
  assert.deepEqual(await saved(), ['Clever | Portal', '3000', null]);

  // The answer for the first pick comes after the second one, whose own upload fails.
  let release;
  const held = new Promise(done => { release = done; });
  answer = async body => body.title === 'Edpuzzle' ? 'abort' : (await held, { json: { cloak: { updatedAt: 4000 } } });
  await pick('Clever');
  await pick('Edpuzzle');
  await page.waitForTimeout(100);
  release();
  await page.waitForTimeout(300);
  const [title, at, pending] = await saved();
  assert.deepEqual([title, pending], ['Edpuzzle', 'Alex']);
  assert.ok(Number(at) > 4000, 'still newer than what the account has, so the toolbar sends it');
  assert.equal(sent('/api/cloak').length, 4);
});

test("a guest's cloak is not marked as an account's", async t => {
  const { page } = await open(t, '/settings/', () => 'abort', { user: 'guest', storage: { 'webgfa-cloak-pending': 'Alex' } });
  await page.click('.cloak-select .wg-select__trigger');
  await page.locator('#cloak-options [role="option"]').filter({ hasText: 'Clever' }).first().click();
  assert.equal(await page.evaluate(() => localStorage.getItem('webgfa-cloak-pending')), null);
});

test('a login sent before its script loads keeps the password out of the address', async t => {
  const visits = [];
  const { page } = await open(t, '/login/?next=/tools/messages/', () => undefined, { routes: {
    '/login/main.js': () => {}, // never answers
    '/login': route => { visits.push([route.request().method(), route.request().url(), route.request().postData()]); return route.fulfill({ contentType: 'text/html', body: 'in' }); },
  } });
  await page.fill('#username', 'ann');
  await page.fill('#password', 'secret1');
  await page.press('#password', 'Enter');
  await page.getByText('in', { exact: true }).waitFor();
  assert.deepEqual(visits, [['POST', base + '/login', 'page=1&username=ann&password=secret1']]);
  // The server sends a failed one back to the form.
  const { page: failed } = await open(t, '/login/#failed', () => undefined);
  await failed.getByText("That login didn't work.").waitFor();
  assert.equal(failed.url(), base + '/login/');
});

test('the key for app sign-ins is made once however the username is capitalized', async t => {
  const answered = name => route => route.fulfill({ status: 200, headers: { 'X-WebGFA-Username': name }, body: 'Login successful' });
  for (const [name, keys] of [['player5', ['Player5']], ['Newname', ['Player5', 'Newname']]]) {
    const { page } = await open(t, '/login/', path => path === '/api/get-user' ? { json: { user: name } } : undefined, { routes: {
      '/login': answered(name),
      '/': route => route.fulfill({ contentType: 'text/html', body: 'Home' }),
      '/assets/js/app-logins.js': route => route.fulfill({ contentType: 'text/javascript', body: `
        const note = (key, value) => localStorage.setItem(key, JSON.stringify([...JSON.parse(localStorage.getItem(key) ?? '[]'), value]));
        self.WebGFAAppLogins = { deriveKey: async name => (note('derived', name), 'key of ' + name), saveKey: async (name, key) => note('kept', [name, key]) };` }),
    } });
    await page.fill('#username', 'Player5');
    await page.fill('#password', 'secret1');
    await page.click('#loginForm button');
    await page.waitForURL(base + '/');
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('derived'))), keys);
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('kept'))), [[name, 'key of ' + keys.at(-1)]]);
  }
});

for (const [path, endpoint, button, done, used] of [
  ['/account/create/?username=a&creationID=b', '/api/create-account', '#createAccount', 'Your account has been created!', /^This link was already used/],
  ['/account/reset/?username=a&resetID=b', '/api/reset-password', '#resetPassword', 'Your account password has been changed!', /proper access/],
]) {
  test(`${path.split('?')[0]} uses its link once and keeps it when the script is late`, async t => {
    let answer = { status: 403, text: 'creationID is wrong.' };
    const { page, sent, errors } = await open(t, path, async name => {
      if (name !== endpoint) return;
      await new Promise(done => setTimeout(done, 150));
      return answer;
    });
    const alert = text => page.waitForFunction(text => document.getElementById('alertText').textContent === text, text);
    const type = async password => { await page.fill('#password', password); await page.fill('#passwordRepeat', password); };
    for (const password of ['', 'five5', 'x'.repeat(101)]) {
      await type(password);
      await page.click(button);
      await alert('Passwords need 6 to 100 characters.');
    }
    assert.equal(sent(endpoint).length, 0);
    await type('secret');
    // A failure leaves the button on.
    for (const next of [answer, 'abort', { status: 503, text: '' }]) {
      answer = next;
      await page.click(button);
      await page.waitForFunction(id => !document.querySelector(id).disabled && !/6 to 100/.test(document.getElementById('alertText').textContent), button);
      if (next.status === 403) assert.match(await page.locator('#alertText').innerText(), used);
    }
    const before = sent(endpoint).length;
    answer = { status: 200, text: 'ok' };
    await page.dblclick(button);
    await alert(done);
    await page.waitForTimeout(300);
    assert.equal(sent(endpoint).length - before, 1);
    assert.equal(await page.locator('#alertText').innerText(), done);
    assert.deepEqual(errors, []);

    const { page: early } = await open(t, path, () => undefined, { routes: { [path.split('?')[0] + 'main.js']: () => {} } });
    await early.fill('#password', 'secret');
    await early.press('#password', 'Enter');
    await early.waitForTimeout(200);
    assert.equal(early.url(), base + path);
  });
}

const panicHead = '<script src="/assets/js/panic-key.js"></script>';

test('recording a panic key ends with Turn off or a click in the address box, and refuses keys that never work', async t => {
  const { page } = await open(t, '/settings/', () => undefined, { head: panicHead });
  const key = () => page.evaluate(() => JSON.parse(localStorage.getItem('panicKey'))?.code ?? null);
  const status = page.locator('#panic-status');
  await page.click('#panic-set');
  await page.keyboard.press('F2');
  assert.equal(await key(), 'F2');
  await page.click('#panic-set');
  await page.click('#panic-off');
  assert.equal(await status.innerText(), 'Panic key turned off.');
  await page.keyboard.press('b');
  assert.equal(await key(), null);

  await page.click('#panic-set');
  await page.click('#panic-url');
  await page.fill('#panic-url', '');
  await page.keyboard.type('docs.google.com');
  assert.equal(await page.inputValue('#panic-url'), 'docs.google.com');
  assert.equal(await key(), null);
  await page.click('#panic-url-form [type=submit]');
  assert.equal(await page.evaluate(() => localStorage.getItem('panicUrl')), 'https://docs.google.com/', 'https:// is added');
  await page.fill('#panic-url', 'javascript:alert(1)');
  await page.click('#panic-url-form [type=submit]');
  assert.match(await status.innerText(), /^Enter a full web address/);

  await page.click('#panic-set');
  await page.keyboard.press('Control+Alt+Shift+D');
  assert.equal(await status.innerText(), "That key can't be used. Try another one.");
  await page.evaluate(() => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'q', code: '', bubbles: true, cancelable: true })));
  assert.equal(await status.innerText(), "That key can't be used. Try another one.");
  assert.equal(await key(), null);
  assert.equal(await page.locator('#webgfa-debug-overlay').count(), 0);
  await page.keyboard.press('Control+Alt+D');
  assert.equal(await key(), 'KeyD', 'still listening, and close combos work');
});

// Saves and clears like the real picker: showing a color saves it too, and showing or clearing to none saves null.
const pickr = route => route.fulfill({ contentType: 'text/javascript', body: `window.pickers = {}; window.Pickr = { create(options) {
  const saved = [], picker = { options: { ...options, el: document.querySelector(options.el) }, on: (name, run) => saved.push(run),
    setColor(value) { picker.shown = value; for (const run of saved) run(value && { toHEXA: () => ({ toString: () => value.toUpperCase() }) }); } };
  return window.pickers[options.el] = picker;
} };` });
const colors = page => page.evaluate(() => ['main', 'mainText', 'buttonText', 'bg'].map(key => localStorage.getItem(`cus-${key}Color`)));

test('Clear puts one color back, and the color menu shows what the site shows', async t => {
  const routes = { 'https://cdn.jsdelivr.net/npm/@simonwep/pickr@1.10.3/dist/pickr.min.js': pickr };
  const picked = { 'cus-mainColor': '#221100', 'cus-mainTextColor': '#00FF00', 'cus-buttonTextColor': '#112233', 'cus-bgColor': '#332211' };
  const { page } = await open(t, '/settings/', () => undefined, { routes, storage: picked });
  await page.click('#cus-toggleMenu');
  await page.click('#cus-toggleMenu');
  assert.deepEqual(await colors(page), Object.values(picked));
  await page.evaluate(() => pickers['#cus-mainColor'].setColor(null));
  assert.deepEqual(await colors(page), ['#007BFF', '#00FF00', '#112233', '#332211']);
  assert.equal(await page.evaluate(() => pickers['#cus-mainColor'].shown), '#007bff');

  // The site's own script decides whether matching buttons and background count. The menu must agree with it.
  const { page: matching } = await open(t, '/settings/', () => undefined, { routes, storage: { ...picked, 'cus-bgColor': '#221100' } });
  await matching.click('#cus-toggleMenu');
  const onSite = await matching.evaluate(() => {
    WebGFA.applyCustomization();
    const defaults = Object.values(config.defaultColors);
    return ['--accent', '--ink', '--on-accent', '--bg'].map((name, i) => (document.documentElement.style.getPropertyValue(name) || defaults[i]).toLowerCase());
  });
  assert.deepEqual((await colors(matching)).map(color => color.toLowerCase()), onSite);

  // The old glitch still resets, and a visit alone saves nothing.
  const same = Object.fromEntries(Object.keys(picked).map((key, i) => [key, i ? '#00aa00' : '#00AA00']));
  const { page: glitched } = await open(t, '/settings/', () => undefined, { routes, storage: same });
  await glitched.click('#cus-toggleMenu');
  assert.deepEqual((await colors(glitched)).map(color => color.toLowerCase()), ['#007bff', '#ffffff', '#ffffff', '#000000']);
  const { page: fresh } = await open(t, '/settings/', () => undefined, { routes });
  await fresh.waitForFunction(() => window.pickers?.['#cus-bgColor']?.shown === null);
  assert.deepEqual(await colors(fresh), [null, null, null, null]);
});

test('this browser remembers whose cloak it has', async t => {
  const pick = async options => {
    const { page } = await open(t, '/settings/', () => 'abort', options);
    await page.click('.cloak-select .wg-select__trigger');
    await page.locator('#cloak-options [role="option"]').filter({ hasText: 'Clever' }).first().click();
    return page.evaluate(() => [localStorage.getItem('webgfa-cloak-owner'), localStorage.getItem('webgfa-cloak-pending')]);
  };
  const storage = { 'webgfa-cloak-owner': 'Amy' };
  assert.deepEqual(await pick({ user: 'Ben', storage }), ['Ben', 'Ben']);
  assert.deepEqual(await pick({ user: 'guest', storage }), [null, null], 'a guest pick belongs to nobody');
});
