import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import Fastify from 'fastify';
import { registerWebhook, releaseInfo } from '../src/release.ts';

test('webhook checks the signature of the original payload and fails closed', async t => {
  const app = Fastify();
  t.after(() => app.close());
  let calls = 0;
  registerWebhook(app, true, () => calls++);
  const payload = '{ "ref": "refs/heads/main" }';
  const secret = 'test-webhook-secret';
  const signature = 'sha256=' + createHmac('sha256', secret).update(payload).digest('hex');
  const send = (body, event = 'push') => app.inject({ method: 'POST', url: '/webhook/github',
    headers: { 'content-type': 'application/json', 'x-github-event': event, 'x-hub-signature-256': signature }, payload: body });
  delete process.env.GITHUB_WEBHOOK_SECRET;
  assert.equal((await send(payload)).statusCode, 404);
  process.env.GITHUB_WEBHOOK_SECRET = secret;
  assert.equal((await send(payload + ' ')).statusCode, 401);
  assert.equal((await send(payload, 'ping')).statusCode, 202);
  assert.equal(calls, 0);
  assert.equal((await send(payload)).statusCode, 202);
  assert.equal(calls, 1);

  // Only the default branch deploys. A push to anything else is accepted and ignored.
  const push = async (event, type = 'application/json') => {
    const before = calls;
    const text = typeof event === 'string' ? event : JSON.stringify(event);
    const body = type === 'application/json' ? text : new URLSearchParams({ payload: text }).toString();
    const { statusCode } = await app.inject({ method: 'POST', url: '/webhook/github', payload: body, headers: { 'content-type': type,
      'x-github-event': 'push', 'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(body).digest('hex') } });
    assert.equal(statusCode, 202);
    return calls - before;
  };
  const repository = { default_branch: 'trunk' };
  for (const type of ['application/json', 'application/x-www-form-urlencoded']) {
    assert.equal(await push({ ref: 'refs/heads/trunk', repository }, type), 1);
    assert.equal(await push({ ref: 'refs/heads/main', repository }, type), 0);
    assert.equal(await push({ ref: 'refs/heads/feature', deleted: true }, type), 0);
    assert.equal(await push({ ref: 'refs/tags/main' }, type), 0);
    for (const odd of ['null', '{', '']) assert.equal(await push(odd, type), 0);
  }
  assert.match(releaseInfo().version, /^\d+\.\d+\.\d+$/);
});
