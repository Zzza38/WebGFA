import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../static/scramjet/sw.js', import.meta.url), 'utf8');
const mall = 'https://play.geforcenow.com/mall/';
function worker(launcher = false) {
  const base = launcher ? 'https://bucket.test' : 'https://site.test';
  const location = new URL(launcher ? '/sw.js?scramjet=1&site=https://site.test' : '/scramjet/sw.js', base);
  const scope = {
    URL, Headers, Response, Request, location, fetch, addEventListener() {}, importScripts() {},
    console: { warn() {} },
    $scramjetLoadWorker: () => ({
      ScramjetServiceWorker: class {
        config = {};
        client = { fetch };
        cookieStore = { setCookies() {} };
        dispatch() {}
        loadConfig() {}
        route() { return true; }
        fetch({ request }) { return new Response(request.url); }
      },
    }),
  };
  scope.self = scope;
  const api = runInNewContext(source + '\nensureTransport = () => true; ({handleRequest, withPagePatch})', scope);
  const wrap = href => base + '/scramjet/go/' + encodeURIComponent(href);
  const get = async (url, referrer, destination) =>
    (await api.handleRequest({ request: { url, referrer, method: 'GET', destination } })).text();
  return { get, wrap, ...api };
}

for (const launcher of [false, true]) {
  test('GeForce NOW worker keeps the folder for its hashed imports, launcher=' + launcher, async () => {
    const { wrap, get } = worker(launcher);
    const script = '65.4475ab7e39af9e2b.js';
    const chunk = 'common.86f087f34c589da8.js';
    const url = wrap(wrap(script)) + '?dest=worker';
    assert.equal(await get(wrap(chunk), url, 'script'), wrap(chunk));
    assert.equal(await get(url, wrap(mall), 'worker'), wrap(mall + script) + '?dest=worker');
    assert.equal(await get(wrap(chunk), url, 'script'), wrap(mall + chunk));
    assert.equal(await get(wrap(chunk), url, 'image'), wrap(chunk));
    assert.equal(await get(wrap(chunk), wrap('https://example.org/'), 'script'), wrap(chunk));
    assert.equal(await get(wrap('other.js'), url, 'script'), wrap('other.js'));
    assert.equal(await get(wrap('../' + chunk), url, 'script'), wrap('../' + chunk));
  });
}

test('only small generated scripts in the GeForce NOW viewer get a short release delay', async () => {
  const { withPagePatch, wrap } = worker();
  async function html(url) {
    const page = new Response('<script src="data:application/javascript;base64,"></script>',
      { headers: { 'content-type': 'text/html' } });
    return (await withPagePatch({ destination: 'iframe', url: wrap(url) }, page)).text();
  }
  assert.doesNotMatch(await html('https://example.org/mall/'), /holdGfnScripts/);
  const script = (await html(mall)).split('<script>').at(-1).split('</script>')[0];
  const timers = [], revoked = [];
  const URL = { createObjectURL: value => value.id, revokeObjectURL: id => revoked.push(id) };
  runInNewContext(script, { URL, document: {}, setTimeout: (fn, ms) => timers.push({ fn, ms }) });
  for (const blob of [
    { id: 'worker', type: 'text/javascript', size: 9550 },
    { id: 'image', type: 'image/png', size: 24 },
    { id: 'large', type: 'application/javascript', size: 1000000 },
  ]) URL.revokeObjectURL(URL.createObjectURL(blob));
  assert.deepEqual(revoked, ['image', 'large']);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 3000);
  timers[0].fn();
  assert.deepEqual(revoked, ['image', 'large', 'worker']);
});
