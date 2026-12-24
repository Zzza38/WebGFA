// Run with node --import tsx --test scripts/debug-redact.test.mjs.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('no 2 MB debug report can hold up the server, and secrets in one are still removed', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'debug-redact-'));
  process.env.WEBGFA_DB = join(dir, 'test.db');
  const { redact } = await import('../src/debug-reports.ts');
  const { db } = await import('../src/database.ts');
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const size = 2_000_000;
  for (const piece of ['\n', '\u2028', ' \n', '-----BEGIN PRIVATE KEY-----a ', 'eyJ-', 'eyJ.', 'cookie ', 'cookie\n', 'key ', '?a', '&a=', 'Bearer ', '0000-']) {
    const started = performance.now();
    redact(piece.repeat(size / piece.length) + 'x', 'the-session');
    const took = performance.now() - started;
    assert.ok(took < 2500, `${JSON.stringify(piece)} took ${Math.round(took)} ms`);
  }
  const text = redact('first\n\n  Cookie: uid=1\nlast\n-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\nafter\n-----BEGIN PRIVATE KEY-----\ncut off', 'the-session');
  assert.equal(text, 'first\n\n[redacted header]\nlast\n[redacted key]\nafter\n[redacted key]');
});
