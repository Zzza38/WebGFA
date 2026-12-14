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
  assert.match(releaseInfo().version, /^\d+\.\d+\.\d+$/);
});
