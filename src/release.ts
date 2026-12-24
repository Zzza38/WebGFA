import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';

export function releaseInfo() {
  const file = new URL('./revision', import.meta.url);
  const commit = existsSync(file) ? readFileSync(file, 'utf8').trim() : null;
  if (commit !== null && !/^[0-9a-f]{40}$/.test(commit)) throw new Error('Invalid build revision');
  const [{ version }] = JSON.parse(readFileSync(new URL('../static/changeLog/releases.json', import.meta.url), 'utf8'));
  return { version, commit };
}

/** Whether a signed push event is for the default branch. GitHub sends the JSON as it is or in a form field. */
function pushedDefaultBranch(body: Buffer, contentType = '') {
  try {
    const text = body.toString('utf8');
    const event = JSON.parse(contentType.startsWith('application/x-www-form-urlencoded') ? new URLSearchParams(text).get('payload') ?? '' : text);
    return event.ref === 'refs/heads/' + (event.repository?.default_branch ?? 'main');
  } catch {
    return false;
  }
}

export function registerWebhook(app: FastifyInstance, enabled: boolean, onPush: () => void) {
  // GitHub signs the original bytes. Keep the raw parser local to this route.
  app.register(async hook => {
    hook.removeAllContentTypeParsers();
    hook.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
    hook.post<{ Body: Buffer }>('/webhook/github', async (request, reply) => {
      const secret = process.env.GITHUB_WEBHOOK_SECRET;
      if (!enabled || !secret) return reply.code(404).send();
      const signature = request.headers['x-hub-signature-256'];
      if (typeof signature !== 'string' || !/^sha256=[0-9a-f]{64}$/.test(signature) || !Buffer.isBuffer(request.body))
        return reply.code(401).send();
      const expected = createHmac('sha256', secret).update(request.body).digest();
      if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'))) return reply.code(401).send();
      if (request.headers['x-github-event'] === 'push' && pushedDefaultBranch(request.body, request.headers['content-type'])) onPush();
      return reply.code(202).send('Accepted');
    });
  });
}
