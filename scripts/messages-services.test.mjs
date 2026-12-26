// Run with node --import tsx --test scripts/messages-services.test.mjs.
// Runs the patched Messages services on scratch databases, without building or starting the app.
// It needs the sources and dependencies that pnpm build:chat keeps in .webgfa-chat, and is skipped without them.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { tsImport } from 'tsx/esm/api';
import { adaptClient } from '../chat/adapt-client.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const revision = /revision = '(\w+)'/.exec(readFileSync(join(repo, 'chat/build.mjs'), 'utf8'))[1];
const upstream = join(repo, '.webgfa-chat/upstream');
const modules = join(repo, '.webgfa-chat/node_modules');
const missing = ![upstream, modules].every(existsSync) && 'run pnpm build:chat first';
const minute = 60_000;

const dir = mkdtempSync(join(tmpdir(), 'webgfa-messages-services-'));
let web, load, chat, identity, S;
const ids = {};
const realNow = Date.now;
let skew = 0;
test.after(() => {
  Date.now = realNow;
  web?.close();
  chat?.close();
  rmSync(dir, { recursive: true, force: true });
});

const addAccount = (name, permissions = '') => {
  web.prepare("INSERT INTO users(username, creation_date, permissions) VALUES(?,'2025-01-01T00:00:00.000Z',?)").run(name, permissions);
  web.prepare('INSERT INTO user_sessions VALUES(?,?)').run('session-' + name, name);
};
/** The directory is read at most every 15 seconds, on a signed-in request. */
const sync = (as = 'cat') => {
  skew += 20_000;
  return identity.validateWebgfaSession('session-' + as).userId;
};

test.before(async () => {
  if (missing) return;
  const source = join(dir, 'app');
  mkdirSync(source);
  execFileSync('git', ['-C', upstream, 'archive', '-o', join(dir, 'sources.tar'), revision, '--', 'tsconfig.json', 'src']);
  execFileSync('tar', ['-xf', join(dir, 'sources.tar'), '-C', source]);
  cpSync(join(repo, 'chat/overlay'), source, { recursive: true });
  adaptClient(source);
  symlinkSync(modules, join(source, 'node_modules'), 'dir');
  writeFileSync(join(source, 'package.json'), '{"type":"module"}');
  writeFileSync(join(source, 'src/load.ts'), 'export const load = (file: string) => import(file);\n');

  process.env.WEBGFA_DB_PATH = join(dir, 'webgfa.db');
  process.env.DATABASE_PATH = join(dir, 'messages.sqlite');
  Date.now = () => realNow() + skew;
  web = new Database(process.env.WEBGFA_DB_PATH);
  web.pragma('journal_mode = WAL');
  web.exec(`CREATE TABLE users(username TEXT PRIMARY KEY, creation_date TEXT, permissions TEXT, creation_id TEXT, plays INTEGER);
    CREATE TABLE user_sessions(session_id TEXT, username TEXT);
    CREATE TABLE messages(id INTEGER PRIMARY KEY, username TEXT, content TEXT, timestamp TEXT, edited INTEGER);
    INSERT INTO messages(username, content, timestamp, edited) VALUES('Longgone', 'Archived', '2025-01-01', 0);`);
  for (const name of ['ann', 'bob', 'cat', 'dan', '_sam_']) addAccount(name);

  ({ load } = await tsImport('./src/load.ts', { parentURL: new URL('file://' + source + '/entry.mjs').href, tsconfig: join(source, 'tsconfig.json') }));
  identity = await load('./server/webgfa-identity.ts');
  for (const name of ['ann', 'bob', 'cat', 'dan', '_sam_']) ids[name] = identity.validateWebgfaSession('session-' + name).userId;
  chat = new Database(process.env.DATABASE_PATH);
  const db = (await load('./server/db.ts')).getDb();
  const service = new (await load('./server/service.ts')).Service(db);
  const { ChatService } = await load('./server/chat.ts');
  const { GroupChatService } = await load('./server/group-chat.ts');
  const { GlobalChatService } = await load('./server/global-chat.ts');
  const { CommunityService } = await load('./server/community.ts');
  const { appRouter } = await load('./server/router.ts');
  const now = () => new Date(Date.now());
  S = { db, service, peer: new ChatService(service, now), groups: new GroupChatService(service, now), room: new GlobalChatService(service, now),
    community: new CommunityService(service), as: (name, extra) => appRouter.createCaller({ userId: ids[name], service, authAt: null, ...extra }) };
});
const it = (name, run) => test(name, { skip: missing }, run);

it('text over the limit is refused before the slow filter reads it', async () => {
  const group = S.groups.create(ids.ann, { name: 'Limits', memberIds: [ids.bob] });
  const long = 'n'.repeat(4000);
  const mine = S.room.send(ids.ann, randomUUID(), 'mine').message.id;
  const inGroup = S.groups.send(ids.ann, group.id, randomUUID(), 'mine').message.id;
  const inPeer = S.peer.send(ids.ann, ids.bob, randomUUID(), 'mine').message.id;
  const started = performance.now();
  for (const send of [
    () => S.room.send(ids.ann, randomUUID(), long), () => S.room.editOwn(ids.ann, mine, long),
    () => S.peer.send(ids.ann, ids.bob, randomUUID(), long), () => S.peer.editOwn(ids.ann, ids.bob, inPeer, long),
    () => S.groups.send(ids.ann, group.id, randomUUID(), long), () => S.groups.editOwn(ids.ann, group.id, inGroup, long),
  ]) for (let i = 0; i < 4; i++) assert.throws(send, { code: 'BAD_REQUEST', message: 'Messages can be up to 1,000 characters.' });
  const took = performance.now() - started;
  assert.ok(took < 1000, `24 refusals took ${took} ms`);
  assert.throws(() => S.room.send(ids.ann, randomUUID(), 'a'.repeat(1001)), { message: /up to 1,000/ });
  assert.throws(() => S.room.send(ids.ann, randomUUID(), '  \n '), { message: 'Write a message first.' });
  assert.equal(S.room.send(ids.ann, randomUUID(), 'ab'.repeat(500)).message.body.length, 1000);
  assert.equal(S.groups.send(ids.ann, group.id, randomUUID(), 'x' + ' '.repeat(3000)).message.body, 'x');
});

it('an image is converted only for a message that can be sent', async () => {
  const sharp = (await load('sharp')).default;
  const image = (await sharp({ create: { width: 40, height: 40, channels: 3, background: 'red' } }).png().toBuffer()).toString('base64');
  const broken = Buffer.from('not an image').toString('base64'); // Its own error shows that the converter ran.
  const group = S.groups.create(ids.dan, { name: 'Pictures', memberIds: [ids.bob] });
  const caller = S.as('dan');
  const ways = [
    input => caller.global.send({ accountId: ids.dan, ...input }),
    input => caller.chat.send({ accountId: ids.dan, userId: ids.bob, ...input }),
    input => caller.group.send({ accountId: ids.dan, groupId: group.id, ...input }),
  ];
  for (const send of ways) {
    await assert.rejects(send({ clientId: randomUUID(), body: 'x', image: broken }), { message: /Choose a JPEG/ });
    await assert.rejects(send({ clientId: randomUUID(), body: 'a'.repeat(1500), image: broken }), { message: /up to 1,000/ });
  }
  const sent = { clientId: randomUUID(), body: 'look', image };
  const first = await ways[0](sent);

  chat.prepare("INSERT INTO chat_pauses(user_id, until, reason, actor_id, created_at) VALUES(?, NULL, 'test', ?, '2026-01-01')").run(ids.dan, ids.dan);
  for (const send of ways) await assert.rejects(send({ clientId: randomUUID(), body: 'x', image: broken }), { code: 'FORBIDDEN' });
  chat.prepare('DELETE FROM chat_pauses').run();

  for (let i = 0; i < 19; i++) S.room.send(ids.dan, randomUUID(), 'message ' + i);
  for (const send of ways) await assert.rejects(send({ clientId: randomUUID(), body: 'x', image: broken }), { code: 'TOO_MANY_REQUESTS' });
  assert.equal((await ways[0](sent)).message.seq, first.message.seq, 'a retry of a stored message still gets it back');
  await assert.rejects(caller.chat.send({ accountId: ids.dan, userId: ids.dan, clientId: randomUUID(), body: 'x', image: broken }), { code: 'NOT_FOUND' });
  skew += 2 * minute;
});

it('conversions wait for their turn, one per account and two in all', async () => {
  const { queueConversion } = await load('./server/chat-images.ts');
  const running = [];
  let most = 0;
  const job = (account, fails) => queueConversion(account, async () => {
    assert.ok(!running.includes(account), account + ' has two at once');
    running.push(account);
    most = Math.max(most, running.length);
    await new Promise(done => setTimeout(done, 5));
    running.splice(running.indexOf(account), 1);
    if (fails) throw new Error('refused');
    return account;
  });
  const results = await Promise.allSettled([job('a'), job('a', true), job('a'), job('b'), job('c'), job('b')]);
  assert.deepEqual(results.map(result => result.value ?? result.reason.message), ['a', 'refused', 'a', 'b', 'c', 'b']);
  assert.equal(most, 2);
});

it('the chat list names the message that mentions you', () => {
  const summary = () => S.room.summary(ids.bob);
  S.room.read(ids.bob, 1e9);
  S.room.send(ids.cat, randomUUID(), 'plain');
  assert.equal(summary().mention, null);
  assert.equal(summary().mentioned, false);
  S.room.send(ids.cat, randomUUID(), 'hey @bob look', undefined, undefined, [ids.bob]);
  S.room.send(ids.ann, randomUUID(), 'i like pizza');
  assert.equal(summary().mentioned, true);
  assert.equal(summary().lastMessage.preview, 'i like pizza');
  const { createdAt, ...mention } = summary().mention;
  assert.deepEqual(mention, { senderName: 'cat', preview: 'hey @bob look' });
  const second = S.room.send(ids.ann, randomUUID(), '@bob again', undefined, undefined, [ids.bob]).message;
  assert.equal(summary().mention.preview, '@bob again');
  assert.ok(summary().mention.createdAt >= createdAt);
  S.room.delete(ids.ann, second.id);
  assert.equal(summary().mention.preview, 'hey @bob look');
  S.community.block(ids.bob, ids.cat, true);
  assert.equal(summary().mention, null);
  S.community.block(ids.bob, ids.cat, false);
  S.room.read(ids.bob, 1e9);
  assert.equal(summary().mention, null);
});

it('typing signals are marked, and nothing else is', async () => {
  const { subscribeChat, formatChatEvent } = await load('./server/chat-events.ts');
  const events = [];
  const stop = subscribeChat(ids.bob, event => events.push(JSON.parse(formatChatEvent(event).split('data: ')[1])));
  const group = S.groups.create(ids.ann, { name: 'Typing', memberIds: [ids.bob] });
  S.peer.typing(ids.ann, ids.bob, true);
  S.peer.typing(ids.ann, ids.bob, false);
  S.groups.typing(ids.ann, group.id, true);
  S.peer.send(ids.ann, ids.bob, randomUUID(), 'done');
  S.groups.send(ids.ann, group.id, randomUUID(), 'done');
  stop();
  const peer = { kind: 'peer', key: ids.ann }, room = { kind: 'group', key: group.id };
  assert.deepEqual(events, [{ ...peer, typing: true }, { ...peer, typing: true }, { ...room, typing: true }, peer, room]);
});

it('mentions keep the underscores of a username', async () => {
  const { parseMarkdown, plainText } = await load('./domain/markdown.ts');
  const { mentionParts } = await load('./domain/chat.ts');
  const texts = nodes => nodes.flatMap(node => node.children ? texts(node.children) : node.kind === 'text' ? [node.text] : []);
  for (const name of ['_sam_', '_xX_Sam_Xx_', '__sam__', '_sam', 'sam_', 'my_cool_name']) {
    const body = `@${name} hi and thanks_ all`;
    assert.equal(plainText(body), body);
    assert.ok(texts(parseMarkdown(body)[0].lines[0]).some(text => mentionParts(text, [{ name }]).some(part => part.mention)), name);
  }
  assert.equal(plainText('@_sam_ is _really_ here (_yes_)'), '@_sam_ is really here (yes)');
  assert.equal(plainText('_@sam_'), '@sam');
  S.room.send(ids.cat, randomUUID(), '@_sam_ hi', undefined, undefined, [ids._sam_]);
  assert.equal(S.room.summary(ids._sam_).mention.preview, '@_sam_ hi');
});

it('a block refreshes only the person who made it', async () => {
  const fill = (sender, count) => chat.transaction(() => {
    for (let i = 0; i < count; i++) {
      const revision = chat.prepare('UPDATE global_chat SET revision=revision+1 WHERE id=1 RETURNING revision').pluck().get();
      chat.prepare('INSERT INTO global_messages(id,sender_id,body,created_at,revision) VALUES(?,?,?,?,?)').run(randomUUID(), sender, 'old ' + i, '2026-01-01T00:00:00.000Z', revision);
    }
  })();
  const group = S.groups.create(ids.ann, { name: 'Blocks', memberIds: [ids.bob, ids.dan] });
  S.groups.send(ids.bob, group.id, randomUUID(), 'from bob');
  fill(ids.bob, 230);
  const check = () => {
    let room = S.room.thread(ids.dan).revision, club = S.groups.thread(ids.dan, group.id).revision;
    let mine = S.room.thread(ids.ann).revision, mineClub = S.groups.thread(ids.ann, group.id).revision;
    for (const blocked of [true, false]) {
      S.community.block(ids.ann, ids.bob, blocked);
      for (const page of [S.room.thread(ids.dan, { after: room }), S.groups.thread(ids.dan, group.id, { after: club })]) {
        assert.equal(page.reset, false);
        assert.equal(page.messages.length, 0);
      }
      const own = S.room.thread(ids.ann, { after: mine }), ownClub = S.groups.thread(ids.ann, group.id, { after: mineClub });
      assert.ok(own.reset && ownClub.reset);
      for (const page of [own, ownClub]) assert.equal(page.messages.some(message => message.sender.id === ids.bob), !blocked);
      [mine, mineClub] = [own.revision, ownClub.revision];
      [room, club] = [S.room.thread(ids.dan).revision, S.groups.thread(ids.dan, group.id).revision];
    }
  };
  check();
  // A database from before has triggers that touch every message. Opening it replaces them, once.
  for (const [operation, row] of [['insert', 'NEW'], ['delete', 'OLD']]) {
    chat.exec(`DROP TRIGGER blocks_chat_${operation};
      CREATE TRIGGER blocks_chat_${operation} AFTER ${operation} ON blocks BEGIN UPDATE global_messages SET revision=revision+1 WHERE sender_id=${row}.blocked_id; END;`);
  }
  const { openDatabase } = await load('./server/db.ts');
  openDatabase(process.env.DATABASE_PATH).close();
  check();
  const triggers = () => chat.prepare("SELECT rowid FROM sqlite_schema WHERE name LIKE 'blocks_chat_%'").all();
  const replaced = triggers();
  openDatabase(process.env.DATABASE_PATH).close();
  assert.deepEqual(triggers(), replaced);
});

it('the member count leaves out archived senders and deleted accounts', () => {
  const count = () => S.room.thread(ids.cat).room.members;
  assert.equal(S.db.prepare("SELECT count(*) FROM users WHERE google_sub LIKE 'archive:%'").pluck().get(), 1);
  assert.equal(count(), 5);
  addAccount('shortlived');
  sync();
  assert.equal(count(), 6);
  web.prepare("DELETE FROM users WHERE username='shortlived'").run();
  sync();
  assert.equal(count(), 5);
});

it('only a change to the accounts runs the directory sync', () => {
  sync();
  const role = name => chat.prepare('SELECT role FROM staff_roles WHERE user_id=?').pluck().get(ids[name]);
  // While another writer holds the chat database, a play count must not need it.
  web.prepare("UPDATE users SET plays=1 WHERE username='ann'").run();
  chat.exec('BEGIN IMMEDIATE');
  try { sync(); } finally { chat.exec('ROLLBACK'); }
  web.prepare("UPDATE users SET permissions='admin' WHERE username='ann'").run();
  sync();
  assert.equal(role('ann'), 'administrator');
  web.prepare("UPDATE users SET permissions='' WHERE username='ann'").run();
  sync();
  assert.equal(role('ann'), undefined);
  addAccount('newcomer');
  sync();
  assert.equal(chat.prepare("SELECT count(*) FROM users WHERE display_name='newcomer' AND school_id IS NOT NULL").pluck().get(), 1);
  web.prepare("DELETE FROM users WHERE username='newcomer'").run();
  sync();
  assert.equal(chat.prepare("SELECT count(*) FROM users WHERE display_name='newcomer' AND school_id IS NOT NULL").pluck().get(), 0);
});

it('a deleted account leaves its groups, and a rename does not', async () => {
  const { leaveGroupsOfRemoved } = await load('./server/webgfa-jobs.ts');
  addAccount('owner');
  const owner = sync('owner');
  const group = S.groups.create(owner, { name: 'Club', memberIds: [ids.bob, ids.cat] });
  const alone = S.groups.create(owner, { name: 'Alone', memberIds: [ids.bob] });
  S.groups.leave(ids.bob, alone.id);
  const run = () => leaveGroupsOfRemoved(S.db, new Date(Date.now()));
  const admins = id => chat.prepare("SELECT user_id FROM chat_group_members WHERE group_id=? AND role='admin' AND left_at IS NULL").pluck().all(id);

  // src/account-rename.ts renames in WebGFA first. A sync and a job run in between see the old account as gone.
  web.prepare("UPDATE users SET username='owner2' WHERE username='owner'").run();
  web.prepare("UPDATE user_sessions SET username='owner2' WHERE username='owner'").run();
  sync();
  run();
  const fresh = chat.prepare("SELECT id FROM users WHERE display_name='owner2'").pluck().get();
  chat.prepare('DELETE FROM users WHERE id=?').run(fresh);
  chat.prepare("UPDATE users SET google_sub=?, display_name='owner2', full_name='owner2', school_id=(SELECT school_id FROM users WHERE id=?) WHERE id=?")
    .run('webgfa:' + JSON.stringify(['owner2', '2025-01-01T00:00:00.000Z']), ids.bob, owner);
  run();
  run();
  assert.deepEqual(admins(group.id), [owner]);

  web.prepare("DELETE FROM users WHERE username='owner2'").run();
  sync();
  run();
  assert.deepEqual(admins(group.id), [owner]);
  run();
  assert.equal(admins(group.id).length, 1);
  assert.ok([ids.bob, ids.cat].includes(admins(group.id)[0]));
  assert.equal(S.groups.thread(ids.bob, group.id).group.members.length, 2);
  assert.deepEqual(admins(alone.id), [owner], 'a group with nobody else is kept');
});

it('quiet hours follow US time, in old databases too', async () => {
  const zone = () => JSON.parse(chat.prepare('SELECT schedule FROM schools').pluck().get()).timeZone;
  assert.equal(zone(), 'America/New_York');
  const { chatQuietHours } = await load('./server/notifications.ts');
  assert.equal(chatQuietHours(new Date('2026-12-10T22:30:00Z'), zone()), false);
  assert.equal(chatQuietHours(new Date('2026-12-11T04:00:00Z'), zone()), true);
  chat.prepare("UPDATE schools SET schedule=json_set(schedule,'$.timeZone','UTC')").run();
  addAccount('trigger');
  sync();
  assert.equal(zone(), 'America/New_York');
  web.prepare("DELETE FROM users WHERE username='trigger'").run();
  sync();
});

it('notifications stop for a browser that signed out and for a deleted account', async () => {
  const webpush = (await load('web-push')).default;
  const { NotificationService } = await load('./server/notifications.ts');
  const { pushSignedIn } = await load('./server/webgfa-push-sessions.ts');
  const vapid = { ...webpush.generateVAPIDKeys(), subject: 'mailto:test@example.org' };
  Object.assign(process.env, { VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey, VAPID_SUBJECT: vapid.subject });
  let pushed = [];
  const push = new NotificationService(S.db, { vapid, sendPush: async subscription => { pushed.push(subscription.endpoint.split('/').pop()); } });
  addAccount('eve');
  const eve = ids.eve = sync('eve');
  web.prepare("INSERT INTO user_sessions VALUES('session-eve-phone','eve')").run();
  const keys = { p256dh: webpush.generateVAPIDKeys().publicKey, auth: Buffer.alloc(16, 1).toString('base64url') };
  const endpoint = name => 'https://fcm.googleapis.com/fcm/send/' + name;
  const visit = (session, name) => S.as('eve', { session }).notifications.status({ accountId: eve, endpoint: endpoint(name) });
  await S.as('eve', { session: 'session-eve' }).notifications.subscribe({ accountId: eve, endpoint: endpoint('laptop'), keys });
  await S.as('eve', { session: 'session-eve-phone' }).notifications.subscribe({ accountId: eve, endpoint: endpoint('phone'), keys });
  push.subscribe(eve, { endpoint: endpoint('older'), keys }); // Saved before sessions were recorded.
  assert.doesNotMatch(JSON.stringify(chat.prepare('SELECT * FROM webgfa_push_sessions').all()), /session-eve/);

  // Each round is a new day at noon in New York with one new message from bob.
  let day = 0;
  const round = async () => {
    const noon = new Date(Date.UTC(2027, 0, ++day, 17));
    S.peer.send(ids.bob, eve, randomUUID(), 'hello');
    chat.prepare('UPDATE chat_messages SET created_at=? WHERE seq=(SELECT max(seq) FROM chat_messages)').run(new Date(noon.getTime() - 2 * minute).toISOString());
    pushed = [];
    await push.deliverChat(noon, pushSignedIn(S.db));
    return pushed.sort();
  };
  assert.deepEqual(await round(), ['laptop', 'older', 'phone']);
  web.prepare("DELETE FROM user_sessions WHERE session_id='session-eve'").run();
  assert.deepEqual(await round(), ['older', 'phone']);
  web.prepare("INSERT INTO user_sessions VALUES('session-eve-again','eve')").run();
  assert.deepEqual(await round(), ['older', 'phone']);
  assert.deepEqual(await visit('session-eve-again', 'laptop'), { subscribed: true });
  assert.deepEqual(await round(), ['laptop', 'older', 'phone']);
  // Signed out everywhere, the older one stops as well.
  web.prepare("DELETE FROM user_sessions WHERE username='eve'").run();
  assert.deepEqual(await round(), []);

  S.room.send(ids.bob, randomUUID(), 'to everyone');
  const noon = new Date(Date.UTC(2027, 1, 1, 17));
  chat.prepare('UPDATE global_messages SET created_at=? WHERE seq=(SELECT max(seq) FROM global_messages)').run(new Date(noon.getTime() - 2 * minute).toISOString());
  web.prepare("DELETE FROM users WHERE username='eve'").run();
  sync();
  pushed = [];
  await push.deliverChat(noon, () => true);
  assert.deepEqual(pushed, []);
});

it('the date helpers match Temporal', async () => {
  const format = await load('./lib/format.ts');
  const { Temporal } = await load('@js-temporal/polyfill');
  const zones = ['America/New_York', 'Asia/Kolkata', 'Pacific/Kiritimati'];
  const plain = date => Temporal.PlainDate.from(date);
  // Every day across a leap year, both daylight saving changes and two year ends.
  for (let day = plain('2027-12-30'); day.toString() < '2029-01-03'; day = day.add({ days: 1 })) {
    const date = day.toString();
    assert.equal(format.weekdayOf(date), day.dayOfWeek);
    for (const days of [-400, -1, 0, 1, 45]) {
      assert.equal(format.addDays(date, days), day.add({ days }).toString());
      assert.equal(format.daysBetween(date, day.add({ days }).toString()), days);
    }
    for (const options of [{}, { weekday: 'short' }, { weekday: 'long', year: true }]) {
      assert.equal(format.formatDate(date, options), day.toLocaleString('en-US', { ...(options.weekday && { weekday: options.weekday }), month: 'short', day: 'numeric', ...(options.year && { year: 'numeric' }) }));
    }
    for (const zone of zones) for (const hour of ['00:30', '04:59', '06:59', '23:30']) {
      const now = new Date(`${date}T${hour}:00Z`);
      assert.equal(format.todayIn(zone, now), Temporal.Instant.from(now.toISOString()).toZonedDateTimeISO(zone).toPlainDate().toString());
    }
  }
  // 11:50 PM on the day clocks change, read just after midnight.
  assert.equal(format.chatTime('2028-03-13T03:50:00Z', zones[0], new Date('2028-03-13T05:00:00Z')), 'Yesterday');
  assert.equal(format.chatTime('2028-03-12T04:30:00Z', zones[0], new Date('2028-03-14T03:59:00Z')), 'Sat');
});
