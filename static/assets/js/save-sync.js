// Runs on every WebGFA page, inside game pages (the server adds a data-save-game tag that
// names the game), and in the about:blank cloak and toolbar.html wrappers.
//  - Watches which saves change and records which game wrote them.
//  - For logged-in players, uploads each changed game on its own. An upload never replaces an
//    account copy that changed elsewhere; those wait for the player in the Save Data Manager.
//  - On a device with nothing synced yet, offers to load the account's saves (or save this
//    device's saves to the account). Asked once per account per device.
import * as engine from "./save-engine.js";
import { isGameStorageKey } from "./save-units.js";

const home = new URL("/", import.meta.url);
const tag = document.querySelector("script[data-save-game]");
const myGame = tag ? decodeURIComponent(tag.dataset.saveGame) : null;
const frame = document.getElementById("webgfa-page");
const isWrapper = Boolean(frame) && (location.href === "about:blank" || location.pathname === "/toolbar.html");
const isManager = Boolean(document.getElementById("save-manager"));
const ACTIVE_KEY = "webgfa.saves.active";

function frameGame() {
    try {
        const frameTag = frame?.contentDocument?.querySelector("script[data-save-game]");
        return frameTag ? decodeURIComponent(frameTag.dataset.saveGame) : null;
    } catch {
        return null;
    }
}

// ---------- Knowing what this page wrote ----------

const written = new Set();
let flushTimer;
function noteWrite(id) {
    if (written.has(id) && flushTimer) return;
    written.add(id);
    clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
        flushTimer = undefined;
        flushWrites();
        quickScan().catch(() => {});
    }, 600);
}

// Records "this game just wrote these keys/databases" in a small separate entry, synchronously,
// so it survives the player leaving the game page before the next scan. Any page's next scan
// uses it to credit the change to the right game.
function flushWrites() {
    if (!myGame || !written.size) return;
    engine.noteRecentWrites([...written], myGame);
}

function patchWindow(win) {
    try {
        if (!win || win.__webgfaSavePatch) return;
        win.__webgfaSavePatch = true;
        const storage = win.Storage.prototype;
        const setItem = storage.setItem;
        const removeItem = storage.removeItem;
        storage.setItem = function (key, value) {
            if (this === win.localStorage && isGameStorageKey(String(key))) noteWrite("ls:" + key);
            return setItem.apply(this, arguments);
        };
        storage.removeItem = function (key) {
            if (this === win.localStorage && isGameStorageKey(String(key))) noteWrite("ls:" + key);
            return removeItem.apply(this, arguments);
        };
        const objectStore = win.IDBObjectStore.prototype;
        for (const method of ["put", "add", "delete", "clear"]) {
            const original = objectStore[method];
            objectStore[method] = function () {
                try { noteWrite("db:" + this.transaction.db.name); } catch { /* closed transaction */ }
                return original.apply(this, arguments);
            };
        }
    } catch { /* a locked-down frame: polling still notices changes */ }
}

function watchFrames(doc) {
    const visit = node => {
        if (node?.localName !== "iframe") return;
        try { patchWindow(node.contentWindow); } catch { /* cross-origin */ }
    };
    doc.addEventListener("load", event => visit(event.target), true);
    doc.querySelectorAll("iframe").forEach(visit);
}

function readActive() {
    try { return JSON.parse(localStorage.getItem(ACTIVE_KEY) ?? "{}") ?? {}; } catch { return {}; }
}

function heartbeat(leaving = false) {
    if (!myGame || (!leaving && document.visibilityState !== "visible")) return;
    const now = Date.now();
    const active = Object.fromEntries(Object.entries(readActive()).filter(([, at]) => now - at < 30_000));
    if (leaving) delete active[myGame];
    else active[myGame] = now;
    try { localStorage.setItem(ACTIVE_KEY, JSON.stringify(active)); } catch { /* full storage */ }
}

function onlyMeActive() {
    const now = Date.now();
    return Object.entries(readActive()).every(([game, at]) => game === myGame || now - at > 30_000);
}

// `recent` is the game that last noted writing this piece (maybe on a page that just closed).
function attribute(unit, recent) {
    if (!myGame) return recent;
    if (unit.kind === "ls" && written.has("ls:" + unit.name)) return myGame;
    if (unit.kind === "db" && written.has("db:" + unit.db)) return myGame;
    if (recent) return recent;
    // Changes this page didn't visibly make (another frame, direct property writes) still count
    // when no other game is open in this browser.
    return onlyMeActive() ? myGame : null;
}

// ---------- Scanning ----------

let lastQuick = "";
let scanning = false;
async function quickScan() {
    if (scanning) return;
    const data = engine.captureQuick();
    const text = JSON.stringify(data);
    if (text === lastQuick) return;
    scanning = true;
    try {
        await engine.recordChanges(data, attribute, false);
        lastQuick = text;
        scheduleSync();
    } finally {
        scanning = false;
    }
}

async function fullScan() {
    if (scanning) return;
    scanning = true;
    try {
        const changed = await engine.recordChanges(await engine.captureData(), attribute, true);
        if (changed.length) scheduleSync();
    } catch (error) {
        console.warn("Save scan failed", error);
    } finally {
        scanning = false;
    }
}

// ---------- Syncing ----------

let syncTimer;
function scheduleSync(delay = 15_000) {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => syncWithAccount().catch(error => console.warn("Save sync failed", error)), delay);
}

function inSiteFrame() {
    try { return window.frameElement?.id === "webgfa-page"; } catch { return false; }
}
// Prompts show on normal pages only: not in games, wrappers, or the manager (it has its own view).
const showsPrompts = !myGame && !isWrapper && !isManager && (window === window.top || inSiteFrame());

async function syncWithAccount({ force = false } = {}) {
    const user = await engine.currentUser();
    if (!user) return;
    const allowed = await engine.updateState(state => {
        if (!force && Date.now() - (state.lastSyncAt ?? 0) < 12_000) return false;
        state.lastSyncAt = Date.now();
        return true;
    });
    if (!allowed) return;

    if (!engine.readState().baselineAt) await fullScan();
    const { state, groups, account } = await engine.snapshotOverview(user);
    if (state.ownersDirty) await engine.pushOwners(user).catch(() => {});

    const accountGames = new Map(account.games.map(entry => [entry.game, entry]));
    const base = state.synced[user] ?? {};
    const linkedAt = state.linked[user] ?? 0;
    const uploads = [];
    const same = {};
    const offer = { accountOnly: [], localOnly: [], updates: [], conflicts: [] };

    for (const [game, data] of groups) {
        const local = engine.localInfo(state, data);
        const remote = accountGames.get(game);
        const verdict = engine.compareGame({ local, account: remote, base: base[game] });
        if (verdict === "same") same[game] = local.hash;
        else if (verdict === "upload") uploads.push({ game, data, updatedAt: local.updatedAt });
        else if (verdict === "download") offer.updates.push({ game, remote });
        else if (verdict === "conflict") offer.conflicts.push({ game, local, remote });
        else if (verdict === "local-only") {
            // The account has no copy, so uploading can't overwrite anything. Progress made since
            // tracking started goes up on its own, unless it's the same copy the account deleted on purpose.
            // Older saves that were here before tracking are offered instead.
            if (local.updatedAt > 0 && local.hash !== base[game]) uploads.push({ game, data, updatedAt: local.updatedAt });
            else if (!base[game] && !local.updatedAt) offer.localOnly.push({ game, local, data });
        }
    }
    for (const [game, remote] of accountGames) {
        if (!groups.has(game) && base[game] !== remote.hash) offer.accountOnly.push({ game, remote });
    }

    await engine.updateState(next => {
        const map = next.synced[user] ??= {};
        Object.assign(map, same);
    });
    if (uploads.length) await engine.uploadGames(uploads, user);

    if (!linkedAt && !offer.accountOnly.length && !offer.localOnly.length) {
        // Nothing to ask about: this device simply starts syncing.
        await engine.updateState(next => { next.linked[user] ??= Date.now(); });
        if (showsPrompts) showNotices(user, offer);
        return;
    }
    if (!showsPrompts) return;
    if (!linkedAt) showOffer(user, offer);
    else showNotices(user, offer);
}

// ---------- Prompts ----------

const css = `
.wgs-panel{position:fixed;z-index:2147483000;right:16px;bottom:16px;width:min(420px,calc(100vw - 32px));max-height:min(78vh,640px);
 display:flex;flex-direction:column;gap:12px;padding:18px;border:1px solid var(--line-2,#3a3f47);border-radius:var(--radius-lg,10px);
 background:var(--bg-2,#0d0f12);color:var(--ink,#f1f4f8);box-shadow:var(--shadow,0 18px 40px -18px #000b);font:14px/1.45 system-ui,sans-serif}
.wgs-panel h2{margin:0;font:700 18px/1.25 var(--font-display,system-ui,sans-serif)}
.wgs-panel p{margin:0;color:var(--ink-2,#c3c8cf)}
.wgs-list{display:grid;gap:6px;overflow:auto;min-height:0;margin:0;padding:0;list-style:none}
.wgs-list label{display:flex;align-items:center;gap:10px;padding:6px 8px;border-radius:6px;background:var(--bg-3,#16191d);cursor:pointer}
.wgs-list img,.wgs-list .wgs-ph{width:36px;height:36px;flex:none;border-radius:6px;object-fit:cover;background:var(--bg-4,#22262b)}
.wgs-list span{display:grid;min-width:0}
.wgs-list b{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:650}
.wgs-list small{color:var(--ink-3,#8b9199)}
.wgs-actions{display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end}
.wgs-actions button{padding:8px 14px;border-radius:var(--radius,6px);border:1px solid var(--line-2,#3a3f47);background:transparent;color:inherit;font:inherit;font-weight:650;cursor:pointer}
.wgs-actions button.wgs-main{background:var(--accent,#007bff);border-color:var(--accent,#007bff);color:var(--on-accent,#fff)}
.wgs-actions button:disabled{opacity:.5;cursor:default}
.wgs-section{display:grid;gap:8px;min-height:0}
.wgs-status{font-weight:650;color:var(--ink,#fff)!important}
`;

function ensureStyles() {
    if (document.getElementById("wgs-styles")) return;
    const style = document.createElement("style");
    style.id = "wgs-styles";
    style.textContent = css;
    document.head.append(style);
}

function button(label, main, onClick) {
    const element = document.createElement("button");
    element.type = "button";
    element.textContent = label;
    if (main) element.className = "wgs-main";
    element.addEventListener("click", onClick);
    return element;
}

async function gameList(items, detail) {
    const art = await engine.loadArtwork().catch(() => new Map());
    const list = document.createElement("ul");
    list.className = "wgs-list";
    for (const item of items) {
        const row = document.createElement("li");
        const label = document.createElement("label");
        const box = document.createElement("input");
        box.type = "checkbox";
        box.checked = true;
        box.value = item.game;
        const src = art.get(item.game);
        let icon;
        if (src) {
            icon = document.createElement("img");
            icon.alt = "";
            icon.loading = "lazy";
            icon.referrerPolicy = "no-referrer";
            icon.src = src;
            icon.onerror = () => icon.replaceWith(Object.assign(document.createElement("i"), { className: "wgs-ph" }));
        } else {
            icon = Object.assign(document.createElement("i"), { className: "wgs-ph" });
        }
        const text = document.createElement("span");
        const name = document.createElement("b");
        name.textContent = engine.gameLabel(item.game);
        const small = document.createElement("small");
        small.textContent = detail(item);
        text.append(name, small);
        label.append(box, icon, text);
        row.append(label);
        list.append(row);
    }
    return list;
}

function checked(list) {
    return [...list.querySelectorAll("input:checked")].map(input => input.value);
}

function where(source) {
    return source?.site ? ` on ${source.site}` : "";
}

let panel;
function openPanel() {
    ensureStyles();
    panel?.remove();
    panel = document.createElement("section");
    panel.className = "wgs-panel";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "Game saves");
    document.body.append(panel);
    return panel;
}

async function showOffer(user, offer) {
    const box = openPanel();
    const status = document.createElement("p");
    status.className = "wgs-status";
    status.setAttribute("role", "status");
    const sections = [];

    const count = n => n === 1 ? "1 game" : `${n} games`;
    if (offer.accountOnly.length) {
        const section = document.createElement("div");
        section.className = "wgs-section";
        const title = document.createElement("h2");
        title.textContent = `Your account has saves for ${count(offer.accountOnly.length)}. Load them onto this device?`;
        const list = await gameList(offer.accountOnly, item => `Saved ${engine.timeAgo(item.remote.updatedAt)}${where(item.remote.source)}`);
        section.append(title, list);
        sections.push({ section, list, kind: "load" });
    }
    if (offer.localOnly.length) {
        const section = document.createElement("div");
        section.className = "wgs-section";
        const title = document.createElement("h2");
        title.textContent = `This device has saves for ${count(offer.localOnly.length)} your account doesn't have. Save them to your account?`;
        const list = await gameList(offer.localOnly, item => item.local.updatedAt ? `Changed ${engine.timeAgo(item.local.updatedAt)}` : "Already on this device");
        section.append(title, list);
        sections.push({ section, list, kind: "save" });
    }

    const actions = document.createElement("div");
    actions.className = "wgs-actions";
    const finish = async () => {
        await engine.updateState(state => { state.linked[user] = Date.now(); });
    };
    const run = async all => {
        actions.querySelectorAll("button").forEach(element => { element.disabled = true; });
        try {
            for (const { list, kind } of sections) {
                const games = all ? [...list.querySelectorAll("input")].map(input => input.value) : checked(list);
                if (!games.length) continue;
                if (kind === "load") {
                    status.textContent = `Loading ${count(games.length)}…`;
                    const copies = await engine.downloadAccount(games);
                    for (const [game, copy] of Object.entries(copies)) {
                        await engine.applyGame(game, copy.data, { from: "account", source: copy.source, updatedAt: copy.updatedAt, label: "loading your account copy" }, user);
                    }
                } else {
                    status.textContent = `Saving ${count(games.length)} to your account…`;
                    const entries = offer.localOnly.filter(item => games.includes(item.game))
                        .map(item => ({ game: item.game, data: item.data, updatedAt: item.local.updatedAt }));
                    await engine.uploadGames(entries, user);
                }
            }
            await finish();
            status.textContent = "Done. Reopen a game to see its save.";
            actions.replaceChildren(button("Close", true, () => box.remove()));
        } catch (error) {
            status.textContent = error.message || "Something went wrong. Try the Save Data Manager.";
            actions.querySelectorAll("button").forEach(element => { element.disabled = false; });
        }
    };
    const loadLabel = sections.length === 2 ? "Do both for all" : sections[0].kind === "load" ? "Load all" : "Save all";
    actions.append(
        button("Not now", false, async () => { await finish(); box.remove(); }),
        button("Only checked", false, () => run(false)),
        button(loadLabel, true, () => run(true)),
    );
    const hint = document.createElement("p");
    hint.innerHTML = `You can change this any time in the <a href="${new URL("/tools/fileSave/", home).href}" style="color:inherit">Save Data Manager</a>.`;
    box.append(...sections.map(entry => entry.section), status, actions, hint);
}

async function showNotices(user, offer) {
    const state = engine.readState();
    const fresh = [
        ...offer.updates.map(item => ({ ...item, key: `upd:${user}:${item.game}:${item.remote.hash}` })),
        ...offer.accountOnly.map(item => ({ ...item, isNew: true, key: `new:${user}:${item.game}:${item.remote.hash}` })),
        ...offer.conflicts.map(item => ({ ...item, conflict: true, key: `dif:${user}:${item.game}:${item.local.hash}:${item.remote.hash}` })),
    ].filter(item => !state.answered[item.key]);
    if (!fresh.length) return;
    const answer = () => engine.updateState(next => {
        for (const item of fresh) next.answered[item.key] = Date.now();
    });

    const box = openPanel();
    const updates = fresh.filter(item => !item.conflict);
    const conflicts = fresh.filter(item => item.conflict);
    const status = document.createElement("p");
    status.className = "wgs-status";
    status.setAttribute("role", "status");
    const actions = document.createElement("div");
    actions.className = "wgs-actions";
    let list;
    if (updates.length) {
        const title = document.createElement("h2");
        const allNew = updates.every(item => item.isNew);
        title.textContent = allNew
            ? (updates.length === 1
                ? `Your account has a save for ${engine.gameLabel(updates[0].game)} that isn't on this device. Load it?`
                : `Your account has saves for ${updates.length} games that aren't on this device. Load them?`)
            : updates.length === 1
                ? `Your account has a newer save for ${engine.gameLabel(updates[0].game)}.`
                : `Your account has newer saves for ${updates.length} games.`;
        list = await gameList(updates, item => `Saved ${engine.timeAgo(item.remote.updatedAt)}${where(item.remote.source)}`);
        box.append(title, list);
    }
    if (conflicts.length) {
        const text = document.createElement("p");
        text.textContent = conflicts.length === 1
            ? `${engine.gameLabel(conflicts[0].game)} has a different save here than in your account. Pick which one to keep in the Save Data Manager.`
            : `${conflicts.length} games have different saves here than in your account. Pick which ones to keep in the Save Data Manager.`;
        box.append(text);
    }
    actions.append(button("Not now", false, async () => { await answer(); box.remove(); }));
    if (conflicts.length) {
        actions.append(button("Open Save Data Manager", !updates.length, async () => {
            await answer();
            location.href = new URL("/tools/fileSave/", home).href;
        }));
    }
    if (updates.length) {
        actions.append(button(updates.every(item => item.isNew) ? "Load them" : "Load newer saves", true, async () => {
            actions.querySelectorAll("button").forEach(element => { element.disabled = true; });
            try {
                const games = checked(list);
                status.textContent = "Loading…";
                const copies = await engine.downloadAccount(games);
                for (const [game, copy] of Object.entries(copies)) {
                    await engine.applyGame(game, copy.data, { from: "account", source: copy.source, updatedAt: copy.updatedAt, label: "loading your account copy" }, user);
                }
                await answer();
                status.textContent = "Loaded. Reopen the game to see the newer save.";
                actions.replaceChildren(button("Close", true, () => box.remove()));
            } catch (error) {
                status.textContent = error.message || "Couldn't load those saves.";
                actions.querySelectorAll("button").forEach(element => { element.disabled = false; });
            }
        }));
    }
    box.append(status, actions);
}

// ---------- Start ----------

function start() {
    if (window.__webgfaSaveSync) return;
    window.__webgfaSaveSync = true;

    if (myGame) {
        patchWindow(window);
        watchFrames(document);
        heartbeat();
        setInterval(heartbeat, 10_000);
        setInterval(() => quickScan().catch(() => {}), 4_000);
        setInterval(() => fullScan(), 30_000);
        setTimeout(() => fullScan(), 8_000);
        setTimeout(() => quickScan().catch(() => {}), 1_500);
        document.addEventListener("visibilitychange", () => {
            if (document.visibilityState !== "hidden") return;
            flushWrites();
            quickScan().catch(() => {});
        });
        window.addEventListener("pagehide", () => {
            flushWrites();
            heartbeat(true);
        });
    } else {
        setInterval(() => fullScan(), isWrapper ? 45_000 : 60_000);
        setTimeout(() => fullScan().then(() => scheduleSync(isWrapper ? 20_000 : 0)), isWrapper ? 10_000 : 800);
    }

    // localStorage changes made by other tabs and frames on this site address. The event says
    // which page made the change, which tells us the game.
    window.addEventListener("storage", async event => {
        if (event.storageArea !== localStorage || !event.key || !isGameStorageKey(event.key)) return;
        let game = null;
        try {
            const wrapped = isWrapper && frame?.contentDocument?.location.href === event.url ? frameGame() : null;
            game = wrapped ?? await engine.gameForUrl(event.url);
        } catch { /* unknown page */ }
        if (game) {
            const id = "ls:" + event.key;
            await engine.updateState(state => {
                const known = state.owners[id];
                if (known?.how === "manual" || known?.game === game) return;
                state.owners[id] = { game, how: "seen", at: Date.now() };
                state.ownersDirty = true;
            });
        }
        scheduleSync(20_000);
    });
}

start();
