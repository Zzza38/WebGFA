// Run with node --test scripts/report-debug.test.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';

test('a debug report cannot send control codes to the terminal it is printed in', t => {
  const dir = mkdtempSync(join(tmpdir(), 'webgfa-report-print-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'reports.db');
  const db = new Database(file);
  db.exec('CREATE TABLE debug_reports(id TEXT, created_at INTEGER, report TEXT, game_report_id INTEGER)');
  const report = 'Page: /games/demo/\n\tindented\u001b[2K\r\u001b[1A\u001b]52;c;ZWNobw==\u0007\u001b]0;title\u0007\u009b2J\u202eflipped é 日本';
  db.prepare('INSERT INTO debug_reports VALUES (?, ?, ?, ?)').run('abc', Date.UTC(2020, 0, 2), report, 7);
  db.close();
  const run = (...args) => spawnSync(process.execPath, [join(import.meta.dirname, 'report-debug.mjs'), ...args],
    { env: { ...process.env, WEBGFA_DB: file }, encoding: 'utf8' }).stdout;
  assert.equal(run('7'), 'Debug report abc for game report #7 (2020-01-02T00:00:00.000Z)\n\n'
    + 'Page: /games/demo/\n\tindented[2K[1A]52;c;ZWNobw==]0;title2Jflipped é 日本\n');
  assert.equal(JSON.parse(run('7', '--id-only')).debugReport, 'abc');
});
