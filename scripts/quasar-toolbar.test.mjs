// node --test scripts/quasar-toolbar.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { createQuasarController } from '../static/assets/js/quasar-toolbar.js';

function setup(t) {
    const frame = new EventTarget();
    const storage = new Map();
    const requests = [];
    const data = {
        status: 'ready', accountId: 'first', webgfaUsername: 'student', tasks: [],
        serverTime: new Date().toISOString(),
    };
    const reply = (value = data, status = 200) => Response.json(value, { status });
    const globals = {
        window: new EventTarget(),
        document: Object.assign(new EventTarget(), { hidden: false }),
        localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
        fetch: async (url, options) => {
            requests.push({ url, ...options });
            return reply();
        },
    };
    const previous = Object.getOwnPropertyDescriptors(globalThis);
    for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => {
        for (const key of Object.keys(globals)) {
            if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
            else delete globalThis[key];
        }
    });
    function tab() {
        const controller = createQuasarController({ frame });
        const snapshots = [];
        controller.subscribe(value => snapshots.push(value));
        t.after(controller.destroy);
        return { controller, snapshots, latest: () => snapshots.at(-1) };
    }
    function hide(value) {
        document.hidden = value;
        document.dispatchEvent(new Event('visibilitychange'));
    }
    return { frame, data, requests, reply, tab, hide, storage };
}

test('only a confirmed account can see private data or save after a switch', async t => {
    const { frame, data, requests, reply, tab } = setup(t);
    const { controller, latest } = tab();
    await settle();
    assert.equal(requests[0].url, '/tools/quasar/api/toolbar?summary=1');
    const pending = Promise.withResolvers();
    globalThis.fetch = () => pending.promise;
    controller.setOpen(true);
    assert.equal(latest().status, 'loading');
    globalThis.fetch = async () => reply({ status: 'guest' });
    frame.contentDocument = { querySelector: () => ({ content: 'guest' }) };
    frame.dispatchEvent(new Event('load'));
    assert.equal(latest().accountId, undefined);
    await settle();
    pending.resolve(reply(data));
    await settle();
    assert.equal(latest().status, 'guest');
    await assert.rejects(controller.save({ title: 'Private' }));
});

test('a lost response and tab switch retain the same mutation id, but an account switch drops it', async t => {
    const { data, tab, hide, reply } = setup(t);
    const { controller, latest } = tab();
    controller.setOpen(true);
    await settle();
    const writes = [];
    const first = Promise.withResolvers();
    globalThis.fetch = async (url, options) => {
        if (options.body) {
            writes.push(JSON.parse(options.body));
            if (writes.length === 1) return first.promise;
            if (writes.length === 2) return reply({ error: 'Changed on another device' }, 409);
        }
        return reply();
    };
    const fields = { title: 'Read', dueDate: null, classId: null };
    const save = controller.save(fields);
    hide(true);
    assert.equal(latest().status, 'loading');
    assert.equal(latest().tasks, undefined);
    hide(false);
    first.reject(new TypeError('connection lost'));
    await assert.rejects(save, /confirm the save/);
    await settle();
    assert.equal(latest().status, 'ready');
    await assert.rejects(controller.save(fields), /Changed on another device/);
    await settle();
    assert.equal(writes[0].mutationId, writes[1].mutationId);
    data.accountId = 'second';
    await controller.refresh();
    await controller.save(fields);
    assert.notEqual(writes[0].mutationId, writes[2].mutationId);
    assert.equal(writes[2].accountId, 'second');
});

test('homework reminders honor server time and completion, defer while hidden and dedupe across tabs', async t => {
    const { data, tab, storage, hide } = setup(t);
    data.serverTime = '2032-05-04T10:00:00Z';
    data.tasks = [
        { id: 'a', title: 'No reminder', reminderAt: null },
        { id: 'b', title: 'Done', reminderAt: data.serverTime, completed: true },
        { id: 'c', title: 'Old', reminderAt: '2032-05-04T09:00:00Z' },
        { id: 'd', title: 'Private title', reminderAt: data.serverTime },
    ];
    hide(true);
    const first = tab();
    await settle();
    assert.equal(first.latest().reminder, null);
    hide(false);
    await settle();
    assert.equal(first.latest().reminder.id, 'd');
    assert.doesNotMatch(JSON.stringify([...storage.entries()]), /Private title/);
    const second = tab();
    await settle();
    assert.equal(second.latest().reminder, null);
    first.controller.dismissReminder();
    await first.controller.refresh();
    assert.equal(first.latest().reminder, null);
    data.accountId = 'new-account';
    await second.controller.refresh();
    await settle();
    assert.equal(second.latest().reminder.id, 'd');
    data.tasks = [];
    await second.controller.refresh();
    assert.equal(second.latest().reminder, null);
});

test('guest and setup prompts stay distinct from a denied or offline request', async t => {
    const { tab, reply } = setup(t);
    const { controller, latest } = tab();
    await settle();
    for (const status of ['guest', 'setup']) {
        globalThis.fetch = async () => reply({ status }, 403);
        await controller.refresh();
        assert.equal(latest().status, status);
        assert.equal(latest().tasks, undefined);
    }
    globalThis.fetch = async () => new Response('', { status: 403 });
    await controller.refresh();
    assert.match(latest().message, /denied/);
    globalThis.fetch = async () => { throw Error(); };
    await controller.refresh();
    assert.match(latest().message, /reach Quasar/);
});
