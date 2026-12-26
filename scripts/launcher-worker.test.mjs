import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const read = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8');
const bucket = 'https://bucket.example';
const bootstrap = read('s3/sw.js');
const hosted = read('static/assets/sw/launcher.js');

// Exercise the real fetch handlers with a failed upstream and a working public CDN.
function worker(fallback, query = '') {
  let handler;
  const attempts = [];
  const scope = {
    URL, Headers, Response, Request,
    location: new URL('/sw.js' + query, bucket),
    addEventListener(type, fn) { if (type === 'fetch') handler = fn; },
    importScripts(url) {
      if (fallback || !url.endsWith('/assets/sw/launcher.js')) throw new Error('unavailable');
      runInNewContext(hosted, scope);
    },
    async fetch(url, options) {
      attempts.push(options.credentials);
      if (options.credentials === 'include') throw new TypeError('Network error');
      return new Response('public');
    },
  };
  scope.self = scope;
  runInNewContext(bootstrap, scope);
  assert.equal(typeof handler, 'function');
  return async (path, init, navigation = false) => {
    attempts.length = 0;
    const request = new Request(new URL(path, bucket), init);
    // A tab asks for a "document"; pass 'iframe' for a page loading inside the launcher's frame.
    if (navigation) {
      Object.defineProperty(request, 'mode', { value: 'navigate' });
      Object.defineProperty(request, 'destination', { value: navigation === true ? 'document' : navigation });
    }
    let result;
    handler({ request, respondWith(promise) { result = promise; } });
    return { response: await result, attempts: [...attempts] };
  };
}

test('Soundboard leaves root worker registration to the site', () => {
  for (const name of ['index', 'og']) {
    assert.doesNotMatch(read('static/tools/soundboard/' + name + '.html'), /serviceWorker\s*\.register\s*\(/);
  }
});

test('hosted worker sends the bare bucket address to the launcher page', async () => {
  const dispatch = worker(false);
  for (const path of ['/', '/?entry=bucket']) {
    const { response, attempts } = await dispatch(path, {}, true);
    assert.equal(response.status, 302, path);
    assert.equal(response.headers.get('location'), bucket + '/index.html', path);
    assert.deepEqual(attempts, [], path);
  }
  // The home page inside the launcher's frame, and plain fetches of /, still go to the site.
  const framed = await dispatch('/', {}, 'iframe');
  assert.equal(framed.response.status, 502);
  assert.deepEqual(framed.attempts, ['include']);
  assert.deepEqual((await dispatch('/')).attempts, ['include']);
});

for (const fallback of [false, true]) {
  const name = fallback ? 'bucket fallback' : 'hosted worker';
  test(name + ' lets a bare registration reload the launcher', async () => {
    const dispatch = worker(fallback);
    assert.equal((await dispatch('/index.html?reload=1', {}, true)).response, undefined);
    assert.equal((await dispatch('/sw.js')).response, undefined);
    const { response } = await dispatch('/toolbar.html?omitted=private', {}, true);
    assert.equal(response.status, 502);
    assert.match(response.headers.get('server-timing'), /Toolbar fetch: TypeError before HTTP response/);
    assert.doesNotMatch(response.headers.get('server-timing'), /omitted|private/);
    const alternate = worker(fallback, '?launcher=%2Fcustom.html');
    assert.equal((await alternate('/custom.html', {}, true)).response, undefined);
  });

  test(name + ' never retries account requests as a guest', async () => {
    const dispatch = worker(fallback);
    for (const path of ['/api/profile', '/tools/quasar/api/webgfa', '/games/krillion/play/api/list.json',
      '/games/roblox/profile.json', '/games/demo/api/profile.json', '/games/demo/index.html']) {
      const { attempts, response } = await dispatch(path);
      assert.deepEqual(attempts, ['include'], path);
      assert.equal(response.type, 'error', path);
    }
    const page = await dispatch('/account/', {}, true);
    assert.equal(page.response.status, 502);
    assert.equal(page.response.headers.get('x-webgfa-upstream-unreachable'), '1');
    assert.deepEqual(page.attempts, ['include']);
  });

  test(name + ' allows one anonymous retry only for public game files', async () => {
    const dispatch = worker(fallback);
    const path = '/games/downloaded/123/level.wasm?v=1';
    for (const method of ['GET', 'HEAD']) {
      const asset = await dispatch(path, { method });
      assert.deepEqual(asset.attempts, ['include', 'omit']);
      assert.equal(asset.response.ok, true);
    }
    assert.deepEqual((await dispatch(path, {}, true)).attempts, ['include']);
    assert.deepEqual((await dispatch(path, { method: 'POST' })).attempts, ['include']);
    assert.deepEqual((await dispatch(path, { headers: { authorization: 'Bearer test' } })).attempts, ['include']);
    assert.deepEqual((await dispatch(path, { credentials: 'omit' })).attempts, ['omit']);
  });
}

test('an update whose script does not load never replaces the worker that is there', async () => {
  for (const broken of ['launcher.js', 'offline.js']) {
    for (const active of [{}, null]) {
      const installs = [];
      let skipped = false;
      const scope = {
        URL, Headers, Response, Request, location: new URL('/sw.js', bucket), registration: { active },
        addEventListener(type, fn) { if (type === 'install') installs.push(fn); },
        skipWaiting() { skipped = true; },
        importScripts(url) {
          if (url.endsWith(broken)) throw new Error('unavailable');
          runInNewContext(hosted, scope);
        },
      };
      scope.self = scope;
      runInNewContext(bootstrap, scope);
      const waits = [];
      for (const install of installs) install({ waitUntil(promise) { waits.push(promise); } });
      const failed = (await Promise.allSettled(waits)).some(({ status }) => status === 'rejected');
      assert.equal(failed, Boolean(active), broken);
      // A new browser still gets a worker without the missing part.
      if (!active) assert.equal(skipped, true, broken);
    }
  }
});
