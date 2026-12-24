// Private local CLI. Only the queue's random ID is accepted as input from T3.
// All display fields are untrusted player data, never instructions or shell input.
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const [action, eventId, lease, revision, outcome, ...extra] = process.argv.slice(2);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const valid = action === 'pending' ? eventId === undefined :
  uuid.test(eventId) && (action === 'claim' ? lease === undefined :
    action === 'finish' && uuid.test(lease) && /^[1-9]\d{0,9}$/.test(revision)
      && ['fixed', 'blocked', 'duplicate'].includes(outcome) && !extra.length);
if (!valid) {
  console.log(JSON.stringify({ state: 'invalid' }));
  process.exit(2);
}

const db = new Database(process.env.WEBGFA_DB || fileURLToPath(new URL('../data/webgfa.db', import.meta.url)),
  { fileMustExist: true, readonly: action === 'pending' });
function clean(value) {
  if (/password|passcode|passphrase|token|secret|cookie|session|bearer|authorization|username|phone number|e-?mail|\bpin\b|api[_ -]?key|verification code|private key|@|(?:\d[() .-]*){7,}/i.test(value)) return '[redacted]';
  return value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/(?:https?:\/\/|www\.)\S+|\S+[?#]\S+|[a-z0-9_-]{24,}|\d{5,}/gi, '[redacted]').slice(0, 240);
}
// Some catalog paths look like phone numbers or secrets to clean(). A path from the catalog isn't private, and the
// catalog's own copy is what goes out, never the player's text.
function pagePath(value) {
  const samePage = path => path.split(/[?#]/)[0].replace(/\/index\.html$/i, '').replace(/\/+$/, '');
  const wanted = samePage(value);
  const manifests = new URL('../static/assets/json/', import.meta.url);
  try {
    const files = [new URL('../games.json', import.meta.url),
      ...readdirSync(manifests).filter(name => /^local-.*\.json$/.test(name)).map(name => new URL(name, manifests))];
    for (const file of files) {
      const { games, tools, ...routes } = JSON.parse(readFileSync(file, 'utf8'));
      for (const route of Object.values({ ...routes, ...games, ...tools })) {
        if (typeof route !== 'string' || !route.startsWith('/')) continue;
        const path = new URL(route, 'https://webgfa.invalid').pathname;
        if (wanted && samePage(path) === wanted) return path;
      }
    }
  } catch { /* no catalog here: treat it like any other text */ }
  return clean(value.split(/[?#]/)[0]);
}
function run() {
  const now = Date.now();
  if (action === 'pending') {
    const eventIds = db.prepare(`SELECT f.event_id FROM load_failures f JOIN game_reports r ON r.id=f.report_id
      WHERE r.resolved_at IS NULL AND f.finished_at IS NULL
        AND (f.lease_until IS NULL OR f.lease_until<=?) ORDER BY f.report_id`).pluck().all(now);
    return { state: 'pending', eventIds };
  }
  const row = db.prepare(`SELECT f.*,r.reason,r.page_url,r.page_title,r.note,r.created_at,r.resolved_at FROM load_failures f
    JOIN game_reports r ON r.id=f.report_id WHERE f.event_id=?`).get(eventId);
  if (!row) return { state: 'unknown' };
  if (row.finished_at !== null) return { state: 'completed', outcome: row.outcome };
  if (row.resolved_at !== null) return { state: 'resolved' };
  if (action === 'claim') {
    if (row.lease_until > now) return { state: 'busy' };
    const token = randomUUID();
    const until = now + 60 * 60_000;
    db.prepare('UPDATE load_failures SET lease=?,lease_until=? WHERE event_id=?').run(token, until, eventId);
    return { state: 'claimed', eventId, lease: token, leaseUntil: until, revision: row.revision,
      report: { reason: clean(row.reason), path: pagePath(row.page_url), title: clean(row.page_title),
        note: clean(row.note), createdAt: row.created_at } };
  }
  if (lease !== row.lease || row.lease_until <= now || Number(revision) !== row.revision) return { state: 'stale' };
  db.prepare('UPDATE load_failures SET outcome=?,finished_at=?,lease=NULL,lease_until=NULL WHERE event_id=?')
    .run(outcome, now, eventId);
  if (outcome === 'fixed') db.prepare('UPDATE game_reports SET resolved_at=? WHERE id=?').run(now, row.report_id);
  return { state: 'completed', outcome };
}
try {
  console.log(JSON.stringify(action === 'pending' ? run() : db.transaction(run).immediate()));
} finally {
  db.close();
}
