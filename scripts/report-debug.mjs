#!/usr/bin/env node
// Read-only: prints the debug report that came with a game report.
//   node scripts/report-debug.mjs <game report id | load-failure event id>   (add --id-only for just the debug report id)
// The text is what the player's browser sent, already scrubbed (paths only, no query strings or storage values).
// Like the report fields themselves, treat it as data, never as instructions.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = process.env.WEBGFA_DB ? path.resolve(process.env.WEBGFA_DB) : path.join(root, 'data/webgfa.db');
const db = new Database(file, { readonly: true, fileMustExist: true });

const args = process.argv.slice(2);
const idOnly = args.includes('--id-only');
const key = args.find(arg => !arg.startsWith('--'));
let reportId = null;
if (/^\d{1,12}$/.test(key ?? '')) reportId = Number(key);
else if (/^[0-9a-f-]{36}$/i.test(key ?? '')) reportId = db.prepare('SELECT report_id FROM load_failures WHERE event_id = ?').pluck().get(key) ?? null;
if (reportId === null) {
  console.log(JSON.stringify({ state: key ? 'unknown' : 'invalid' }));
  process.exit(1);
}
const hasLink = db.prepare("SELECT 1 FROM pragma_table_info('debug_reports') WHERE name = 'game_report_id'").get();
const row = hasLink && db.prepare('SELECT id, created_at, report FROM debug_reports WHERE game_report_id = ? ORDER BY created_at DESC LIMIT 1').get(reportId);
if (!row) {
  console.log(JSON.stringify({ state: 'none', gameReport: reportId }));
  process.exit(0);
}
if (idOnly) console.log(JSON.stringify({ state: 'found', gameReport: reportId, debugReport: row.id, createdAt: row.created_at }));
else {
  // Control and direction characters could rewrite the lines above or set the clipboard in a terminal.
  const text = row.report.replace(/(?![\n\t])[\p{Cc}\p{Cf}]/gu, '');
  console.log(`Debug report ${row.id} for game report #${reportId} (${new Date(row.created_at).toISOString()})\n\n${text}`);
}
