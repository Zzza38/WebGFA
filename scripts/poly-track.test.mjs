// Exercise the real loader with local responses, including the synchronous worker fallback.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from 'playwright';

test('PolyTrack physics startup errors reach the retry screen', async t => {
  const html = await readFile(new URL('./game-loaders/poly-track.html', import.meta.url), 'utf8');
  const browser = await chromium.launch({ executablePath: process.env.CHROME });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const url = 'https://test.invalid/games/downloaded/123/';
  let response = 'server error';
  let requests = 0;
  await page.route('**/*', route => {
    const file = route.request().url();
    const js = body => route.fulfill({ contentType: 'text/javascript', body });
    if (file === url) return route.fulfill({ contentType: 'text/html', body: html });
    if (file.endsWith('/main.bundle.js')) return js(`
      const worker = new Worker("simulation_worker.bundle.js");
      worker.onmessage = event => document.querySelector("#ui").textContent = event.data;
      worker.postMessage("running");
    `);
    if (file.endsWith('/simulation_worker.bundle.js')) {
      requests++;
      if (response === 'server error') return route.fulfill({ status: 503 });
      if (response === 'network error') return route.abort();
      if (response === 'empty') return js('');
      if (response === 'retry' && requests === 1) return route.fulfill({ status: 503 });
      return js('onmessage = e => postMessage(e.data + " replacethisplease");');
    }
    return js('');
  });
  const alert = page.getByRole('alert');
  await page.goto(url);
  await alert.getByText(/physics worker.*HTTP 503/).waitFor();
  assert.equal(requests, 2);
  if (process.env.POLYTRACK_SCREENSHOT) await page.screenshot({ path: process.env.POLYTRACK_SCREENSHOT });
  for (const failure of ['network error', 'empty']) {
    response = failure;
    await Promise.all([page.waitForEvent('load'), alert.getByText('Try again').click()]);
    await alert.getByText(/physics worker/).waitFor();
  }
  response = 'retry';
  requests = 0;
  await alert.getByText('Try again').click();
  await page.locator('#ui').getByText(/running https:\/\/test.invalid\/games\/bundle-files\//).waitFor();
  assert.equal(requests, 2);
  assert.equal(await alert.count(), 0);
});
