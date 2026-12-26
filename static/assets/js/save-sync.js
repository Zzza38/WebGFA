// Runs on every WebGFA page, inside game pages (the server adds a data-save-game tag that
// names the game), and in the about:blank cloak and toolbar.html wrappers.
//  - Watches localStorage and cookies on every tick (and IndexedDB on every commit + adaptive
//    fallback) to record the exact millisecond each save actually changed.
//  - For logged-in players, checks the account on page load and uploads local changes at most
//    once a minute, comparing actual change timestamps so an older copy never clobbers a newer one.
//  - On a device with nothing synced yet, offers to load the account's saves (or save this
//    device's saves to the account). Asked once per account per device.
import * as engine from "./save-engine.js";
import { cleanData, isGameCookie, isGameDatabase, isGameStorageKey, parseUnitId } from "./save-units.js";

const home = new URL("/", import.meta.url);
const tag = document.querySelector("script[data-save-game]");
const myGame = tag ? decodeURIComponent(tag.dataset.saveGame) : null;
// The wrappers add their page frame a moment after load, so look it up each time instead of once.
// The toolbar keeps it in a shadow root; the about:blank wrapper and older saved toolbars have it in the document.
const pageFrame = () => document.getElementById("webgfa-page-host")?.shadowRoot?.getElementById("webgfa-page") ?? document.getElementById("webgfa-page");
// Games also have pages of their own that the server doesn't name: settings, versions, inner frames.
const isGamePage = Boolean(myGame) || location.pathname.startsWith("/games/");
// Who has this game open.
let player = null;
let playerId = document.querySelector('meta[name="webgfa-user"]')?.dataset.id;
// Follows the account if its name changes or gets reused while the page is open.
function trackPlayer({ names }) {
    if (player) player = names[playerId] ?? player;
}

const isWrapper = location.href === "about:blank" || location.pathname === "/toolbar.html";
const isManager = Boolean(document.getElementById("save-manager"));
const ACTIVE_KEY = "webgfa.saves.active";
const STATE_KEY = "webgfa.saves";
const UPLOAD_INTERVAL_MS = engine.UPLOAD_INTERVAL_MS;
const HIDDEN_TICK_MS = 250;
// Each flush reads and hashes every game's localStorage. Change times are kept per key, so it can wait.
const QUICK_COALESCE_MS = 1000;
const WRITES_PERSIST_MS = 50;
const DB_COALESCE_MS = 50;
const DB_MAX_COALESCE_MS = 250;

function frameGame() {
    try {
        const frameTag = pageFrame()?.contentDocument?.querySelector("script[data-save-game]");
        return frameTag ? decodeURIComponent(frameTag.dataset.saveGame) : null;
    } catch {
        return null;
    }
}

// ---------- Knowing what this page wrote ----------

const written = new Set();
// localStorage keys this page or its frames set themselves. `written` can also hold what another tab changed.
const setHere = new Set();
const pendingWriteNotes = new Map();
// What each key held before this page changed it, until checkPlayed() has compared them.
const heldBefore = new Map();
let playedTimer = 0;
let leaving = false;
// What this page changed that nobody was noted for yet: its game, or the pieces when it doesn't know its game.
const playedHere = new Set();
let playedAt = 0;
let lastWritesPersistAt = 0;
let writesPersistTimer = 0;

function notePlayed() {
    if (!playedHere.size || !player) return;
    engine.notePlayer(playedHere, player, playedAt);
    playedHere.clear();
}

// Many games write a key and remove it again to see if storage works, which is no progress. Neither are analytics.
const isAnalytics = id => id.startsWith("ls:GA::");

function checkPlayed() {
    clearTimeout(playedTimer);
    playedTimer = 0;
    try {
        for (const [id, value] of heldBefore) {
            const now = id.startsWith("ls:") ? localStorage.getItem(id.slice(3)) : ckSnapshot.get(id.slice(3)) ?? null;
            if (!isAnalytics(id) && value !== now) playedHere.add(myGame ?? id);
        }
    } catch { /* blocked storage */ }
    heldBefore.clear();
    notePlayed();
}

// Changes this page couldn't see being made: those from while it loaded, and databases a worker writes. The first full scan
// can also find what the last player's worker wrote. Counting that can ask a needless question, which beats losing a save.
let loading = true;
function noteUnseen({ detail: { changed = [] } }) {
    for (const { unit, id = unit.id, game, at, user } of changed) {
        if ((!myGame || game === myGame) && !user && at >= performance.timeOrigin && !isAnalytics(id)
            && (loading || parseUnitId(id)?.kind === "db")) {
            playedHere.add(myGame ?? id);
            playedAt = at;
        }
    }
    notePlayed();
}

// Another tab can be the first to record what this page saved while it loaded. Then this page never hears of it.
function noteRecorded() {
    const { units, owners, gameEvents } = engine.readState();
    const mine = entry => entry?.from === "here" && entry.at >= performance.timeOrigin;
    for (const [id, unit] of Object.entries(units)) {
        const game = owners[id]?.game;
        if (!mine(unit) || isAnalytics(id) || (game !== undefined && myGame !== null && game !== myGame)) continue;
        playedHere.add(game === myGame ? myGame : id);
        playedAt = Math.max(playedAt, unit.at);
    }
    if (myGame && mine(gameEvents[myGame])) {
        playedHere.add(myGame);
        playedAt = Math.max(playedAt, gameEvents[myGame].at);
    }
    notePlayed();
}

// Records "this page just wrote these keys/databases at this exact millisecond" in a small
// separate localStorage entry synchronously so it survives immediate unload/navigation.
function flushWrites() {
    if (!pendingWriteNotes.size) return;
    if (writesPersistTimer) { clearTimeout(writesPersistTimer); writesPersistTimer = 0; }
    engine.noteRecentWrites(pendingWriteNotes, myGame, player);
    pendingWriteNotes.clear();
    lastWritesPersistAt = Date.now();
}

function noteWrite(id, at = Date.now()) {
    if (myGame) written.add(id);
    pendingWriteNotes.set(id, at);
    const now = Date.now();
    if (now - lastWritesPersistAt >= WRITES_PERSIST_MS) {
        flushWrites();
    } else if (!writesPersistTimer) {
        writesPersistTimer = setTimeout(() => {
            writesPersistTimer = 0;
            flushWrites();
        }, WRITES_PERSIST_MS);
    }
}

// ---------- Per-tick localStorage & cookie watcher ----------

const lsSnapshot = new Map();
const ckSnapshot = new Map();
const cookieScratch = new Map();
let lastRawCookie = null;
let lastWriteSeq = 0;

const pendingQuickTimes = new Map();
// Games behind pending changes that other pages made, from the storage event that announced them.
const pendingQuickGames = new Map();
let quickFlushTimer = 0;
let quickFlushQueued = false;
let quickFlushing = false;
let quickFlushAgain = false;
let lastQuickFlushAt = 0;

function parseGameCookies(raw, target) {
    target.clear();
    if (!raw) return target;
    let start = 0;
    while (start < raw.length) {
        let end = raw.indexOf(";", start);
        if (end === -1) end = raw.length;
        while (start < end && raw.charCodeAt(start) <= 32) start++;
        const eq = raw.indexOf("=", start);
        if (eq > start && eq < end) {
            const key = raw.slice(start, eq);
            const value = raw.slice(eq + 1, end);
            if (isGameCookie(key, value)) target.set(key, value);
        }
        start = end + 1;
    }
    return target;
}

function refreshQuickSnapshot() {
    heldBefore.clear();
    lsSnapshot.clear();
    try {
        for (let i = 0, len = localStorage.length; i < len; i++) {
            const key = localStorage.key(i);
            if (isGameStorageKey(key)) lsSnapshot.set(key, localStorage.getItem(key));
        }
    } catch { /* blocked storage */ }
    try {
        lastRawCookie = document.cookie;
        parseGameCookies(lastRawCookie, ckSnapshot);
    } catch {
        lastRawCookie = "";
        ckSnapshot.clear();
    }
    lastWriteSeq = engine.readState().writeSeq ?? 0;
}

// `before` is what the key held, null for nothing. Left out when another tab may have made the change.
function recordQuickDelta(id, at, before) {
    if (isGamePage && before !== undefined) {
        if (!heldBefore.has(id)) heldBefore.set(id, before);
        playedAt = at;
        // A game can save after the pagehide below, when no timer runs anymore. In a hidden tab they run late.
        if (leaving) checkPlayed();
        // Once the game's own script is done, so a storage test has removed its key again.
        else if (document.hidden) queueMicrotask(checkPlayed);
        else playedTimer ||= setTimeout(checkPlayed, WRITES_PERSIST_MS);
    }
    pendingQuickTimes.set(id, at);
    pendingQuickGames.delete(id);
    noteWrite(id, at);
    scheduleQuickFlush();
}

function scheduleQuickFlush(immediate = false) {
    if (immediate) {
        if (quickFlushTimer) { clearTimeout(quickFlushTimer); quickFlushTimer = 0; }
        if (!quickFlushQueued) {
            quickFlushQueued = true;
            queueMicrotask(runQuickFlush);
        }
        return;
    }
    const elapsed = Date.now() - lastQuickFlushAt;
    if (elapsed >= QUICK_COALESCE_MS) {
        if (quickFlushTimer) { clearTimeout(quickFlushTimer); quickFlushTimer = 0; }
        if (!quickFlushQueued) {
            quickFlushQueued = true;
            queueMicrotask(runQuickFlush);
        }
    } else if (!quickFlushTimer && !quickFlushQueued) {
        quickFlushTimer = setTimeout(() => {
            quickFlushTimer = 0;
            runQuickFlush();
        }, QUICK_COALESCE_MS - elapsed);
    }
}

async function runQuickFlush() {
    quickFlushQueued = false;
    if (engine.isWriteSuppressed()) return;
    if (quickFlushing) {
        quickFlushAgain = true;
        return;
    }
    quickFlushing = true;
    lastQuickFlushAt = Date.now();
    try {
        const unitTimes = new Map(pendingQuickTimes);
        const games = new Map(pendingQuickGames);
        pendingQuickTimes.clear();
        pendingQuickGames.clear();
        const capturedSeq = engine.readState().writeSeq ?? 0;
        const data = engine.captureQuick();
        let detectedAt = 0;
        for (const at of unitTimes.values()) if (at > detectedAt) detectedAt = at;
        const changed = await engine.recordChanges(data, (unit, recent) => games.get(unit.id) ?? attribute(unit, recent), {
            scope: "quick",
            unitTimes: unitTimes.size ? unitTimes : null,
            detectedAt: detectedAt || Date.now(),
            capturedSeq,
        });
        if (changed.length) scheduleUploadCycle();
    } catch (error) {
        console.warn("Quick save scan failed", error);
    } finally {
        quickFlushing = false;
        if ((quickFlushAgain || pendingQuickTimes.size) && !engine.isWriteSuppressed()) {
            quickFlushAgain = false;
            scheduleQuickFlush();
        }
    }
}

function hasExternalWriteSeqChange() {
    if ((engine.readState().writeSeq ?? 0) !== lastWriteSeq) {
        refreshQuickSnapshot();
        return true;
    }
    return false;
}

// Zero-allocation fast path when nothing changed. Runs twice a second while visible, or every
// 250ms while hidden, catching direct property assignments, deletes, and cookies.
// `mine` is false when the change may be another tab's.
function checkQuickTick(mine = true) {
    if (engine.isWriteSuppressed()) return;
    let now = 0;
    let seqChecked = false;

    try {
        let gameCount = 0;
        for (let i = 0, len = localStorage.length; i < len; i++) {
            const key = localStorage.key(i);
            if (!isGameStorageKey(key)) continue;
            gameCount++;
            const val = localStorage.getItem(key);
            const prev = lsSnapshot.get(key);
            if (prev === undefined || prev !== val) {
                if (!seqChecked) { seqChecked = true; if (hasExternalWriteSeqChange()) return; }
                if (!now) now = Date.now();
                lsSnapshot.set(key, val);
                recordQuickDelta("ls:" + key, now, mine ? prev ?? null : undefined);
            }
        }
        if (gameCount < lsSnapshot.size) {
            for (const key of lsSnapshot.keys()) {
                if (localStorage.getItem(key) === null) {
                    if (!seqChecked) { seqChecked = true; if (hasExternalWriteSeqChange()) return; }
                    if (!now) now = Date.now();
                    const prev = lsSnapshot.get(key);
                    lsSnapshot.delete(key);
                    recordQuickDelta("ls:" + key, now, mine ? prev : undefined);
                }
            }
        }
    } catch { /* blocked storage */ }

    try {
        const rawCookie = document.cookie;
        if (rawCookie !== lastRawCookie) {
            if (!seqChecked) { seqChecked = true; if (hasExternalWriteSeqChange()) return; }
            lastRawCookie = rawCookie;
            parseGameCookies(rawCookie, cookieScratch);
            for (const [key, val] of cookieScratch) {
                if (ckSnapshot.get(key) !== val) {
                    if (!now) now = Date.now();
                    const prev = ckSnapshot.get(key) ?? null;
                    ckSnapshot.set(key, val);
                    recordQuickDelta("ck:" + key, now, mine ? prev : undefined);
                }
            }
            if (cookieScratch.size < ckSnapshot.size) {
                for (const key of ckSnapshot.keys()) {
                    if (!cookieScratch.has(key)) {
                        if (!now) now = Date.now();
                        const prev = ckSnapshot.get(key);
                        ckSnapshot.delete(key);
                        recordQuickDelta("ck:" + key, now, mine ? prev : undefined);
                    }
                }
            }
        }
    } catch { /* blocked cookies */ }
}

// Reading every localStorage value is the expensive part, and saves are coalesced anyway.
const QUICK_TICK_MS = 500;
let tickTimer = 0;
function scheduleNextTick() {
    clearInterval(tickTimer);
    // Nobody plays a hidden page, and its timer can see another tab's change before the event about it arrives.
    const visible = document.visibilityState === "visible";
    tickTimer = setInterval(() => checkQuickTick(visible), visible ? QUICK_TICK_MS : HIDDEN_TICK_MS);
}

// ---------- Targeted IndexedDB commit capture ----------

const hookedTransactions = new WeakSet();
const dirtyDbs = new Map();
const activeDbCaptures = new Set();
const pendingDbAfter = new Map();

function onDatabaseCommitted(dbName, committedAt, deleted = false) {
    if (!dbName || !isGameDatabase(dbName) || engine.isWriteSuppressed()) return;
    noteWrite("db:" + dbName, committedAt);
    if (activeDbCaptures.has(dbName)) {
        pendingDbAfter.set(dbName, { at: committedAt, deleted });
        return;
    }
    const existing = dirtyDbs.get(dbName);
    const now = Date.now();
    if (existing) {
        existing.at = Math.max(existing.at, committedAt);
        existing.deleted = deleted;
        if (now - existing.firstAt < DB_MAX_COALESCE_MS) {
            clearTimeout(existing.timer);
            existing.timer = setTimeout(() => flushDatabase(dbName), DB_COALESCE_MS);
        }
        return;
    }
    dirtyDbs.set(dbName, {
        at: committedAt,
        firstAt: now,
        deleted,
        timer: setTimeout(() => flushDatabase(dbName), DB_COALESCE_MS),
    });
}

async function flushDatabase(dbName) {
    const entry = dirtyDbs.get(dbName);
    if (!entry) return;
    dirtyDbs.delete(dbName);
    if (engine.isWriteSuppressed()) return;
    if (activeDbCaptures.has(dbName)) {
        pendingDbAfter.set(dbName, { at: entry.at, deleted: entry.deleted });
        return;
    }
    activeDbCaptures.add(dbName);
    try {
        const capturedSeq = engine.readState().writeSeq ?? 0;
        // Null means the database is gone. One that can't be read throws, unless this page just deleted it.
        const captured = await engine.captureGameDatabase(dbName).catch(error => {
            if (!entry.deleted) throw error;
            return null;
        });
        if (engine.isWriteSuppressed()) return;
        const changed = await engine.recordChanges(
            cleanData({ localStorage: {}, cookies: {}, databases: captured ? [captured] : [] }),
            attribute,
            { scope: { db: dbName }, detectedAt: entry.at, capturedSeq },
        );
        if (changed.length) scheduleUploadCycle();
    } catch (error) {
        console.warn(`IndexedDB scan failed for "${dbName}"`, error);
    } finally {
        activeDbCaptures.delete(dbName);
        const queued = pendingDbAfter.get(dbName);
        if (queued && !engine.isWriteSuppressed()) {
            pendingDbAfter.delete(dbName);
            onDatabaseCommitted(dbName, queued.at, queued.deleted);
        }
    }
}

function onSuppressedEnd() {
    if (quickFlushTimer) { clearTimeout(quickFlushTimer); quickFlushTimer = 0; }
    pendingQuickTimes.clear();
    pendingQuickGames.clear();
    pendingWriteNotes.clear();
    playedHere.clear();
    if (writesPersistTimer) { clearTimeout(writesPersistTimer); writesPersistTimer = 0; }
    for (const entry of dirtyDbs.values()) clearTimeout(entry.timer);
    dirtyDbs.clear();
    pendingDbAfter.clear();
    refreshQuickSnapshot();
    scheduleUploadCycle();
}

// ---------- Synchronous prototype hooks ----------

function patchWindow(win) {
    try {
        if (!win || win.__webgfaSavePatch) return;
        win.__webgfaSavePatch = true;

        const storage = win.Storage?.prototype;
        if (storage) {
            const setItem = storage.setItem;
            const getItem = storage.getItem;
            const removeItem = storage.removeItem;
            const clearFn = storage.clear;
            const keyFn = storage.key;

            storage.setItem = function (key, value) {
                let k;
                let prev;
                let track = false;
                try {
                    if (this === win.localStorage && !engine.isWriteSuppressed()) {
                        k = String(key);
                        if (isGameStorageKey(k)) {
                            prev = getItem.call(this, k);
                            track = true;
                            setHere.add(k);
                        }
                    }
                } catch { /* blocked or invalid key */ }
                const result = setItem.apply(this, arguments);
                if (track) {
                    let next;
                    try { next = getItem.call(this, k); } catch { next = String(value); }
                    if (prev !== next) {
                        const now = Date.now();
                        lsSnapshot.set(k, next);
                        recordQuickDelta("ls:" + k, now, prev);
                    }
                }
                return result;
            };

            storage.removeItem = function (key) {
                let k;
                let prev = null;
                try {
                    if (this === win.localStorage && !engine.isWriteSuppressed()) {
                        k = String(key);
                        if (isGameStorageKey(k)) prev = getItem.call(this, k);
                    }
                } catch { /* blocked or invalid key */ }
                const result = removeItem.apply(this, arguments);
                if (prev !== null) {
                    const now = Date.now();
                    // A value set as a property wasn't seen, so a storage test that removes one changed nothing.
                    prev = lsSnapshot.get(k) ?? null;
                    lsSnapshot.delete(k);
                    recordQuickDelta("ls:" + k, now, prev);
                }
                return result;
            };

            storage.clear = function () {
                let removed = null;
                try {
                    if (this === win.localStorage && !engine.isWriteSuppressed()) {
                        removed = [];
                        // Every game shares this storage, so a game that resets itself only loses its own keys.
                        const owners = myGame ? engine.readState().owners : {};
                        const mine = k => !myGame || setHere.has(k)
                            || (owners["ls:" + k]?.game ?? (written.has("ls:" + k) ? myGame : null)) === myGame;
                        for (let i = 0, len = this.length; i < len; i++) {
                            const k = keyFn.call(this, i);
                            if (isGameStorageKey(k) && mine(k)) removed.push(k);
                        }
                    }
                } catch { /* blocked */ }
                if (myGame && removed) for (const k of removed) removeItem.call(this, k);
                const result = myGame && removed ? undefined : clearFn.apply(this, arguments);
                if (removed?.length) {
                    const now = Date.now();
                    for (const k of removed) {
                        const prev = lsSnapshot.get(k) ?? null;
                        lsSnapshot.delete(k);
                        recordQuickDelta("ls:" + k, now, prev);
                    }
                }
                return result;
            };
        }

        const objectStore = win.IDBObjectStore?.prototype;
        if (objectStore) {
            for (const method of ["put", "add", "delete", "clear"]) {
                const original = objectStore[method];
                if (typeof original !== "function") continue;
                objectStore[method] = function () {
                    const result = original.apply(this, arguments);
                    if (!engine.isWriteSuppressed()) {
                        try {
                            const tx = this.transaction;
                            const dbName = tx?.db?.name;
                            if (dbName && isGameDatabase(dbName) && !hookedTransactions.has(tx)) {
                                hookedTransactions.add(tx);
                                tx.addEventListener("complete", () => {
                                    if (engine.isWriteSuppressed()) return;
                                    onDatabaseCommitted(dbName, Date.now());
                                }, { once: true });
                            }
                        } catch { /* closed transaction */ }
                    }
                    return result;
                };
            }
        }

        const idbFactory = win.IDBFactory?.prototype;
        if (idbFactory && typeof idbFactory.deleteDatabase === "function") {
            const originalDeleteDb = idbFactory.deleteDatabase;
            idbFactory.deleteDatabase = function (name) {
                const req = originalDeleteDb.apply(this, arguments);
                try {
                    const dbName = String(name);
                    if (!engine.isWriteSuppressed() && isGameDatabase(dbName) && req && typeof req.addEventListener === "function") {
                        req.addEventListener("success", () => {
                            if (engine.isWriteSuppressed()) return;
                            onDatabaseCommitted(dbName, Date.now(), true);
                        }, { once: true });
                    }
                } catch { /* ignore */ }
                return req;
            };
        }
    } catch { /* a locked-down frame: polling still notices changes */ }
}

// Open shadow roots under a node, nested ones included.
function openRoots(node, found = []) {
    try {
        const walker = (node.ownerDocument ?? node).createTreeWalker(node, 1); // 1 = elements only
        for (let element = walker.nextNode(); element; element = walker.nextNode()) {
            let root;
            try { root = element.shadowRoot; } catch { continue; }
            if (root?.nodeType !== 11) continue;
            found.push(root);
            openRoots(root, found);
        }
    } catch { /* not a readable tree */ }
    return found;
}

const watchedDocs = new WeakSet();
function watchFrames(doc) {
    if (!doc || watchedDocs.has(doc)) return;
    watchedDocs.add(doc);
    const visit = node => {
        if (node?.localName !== "iframe") return;
        try {
            const childDoc = node.contentDocument;
            if (childDoc?.querySelector?.("script[data-save-game]")) return;
            patchWindow(node.contentWindow);
            if (childDoc) watchFrames(childDoc);
        } catch { /* cross-origin */ }
    };
    // panic-key.js also finds frames kept in shadow roots, which the document can't see. A page without it,
    // or with an older cached copy, follows the frames in the document and in the roots it has by now.
    const watch = window.WebGFA?.frames?.watch;
    if (typeof watch === "function") return void watch(doc, visit);
    for (const root of [doc, ...openRoots(doc)]) {
        root.addEventListener("load", event => visit(event.target), true);
        root.querySelectorAll("iframe").forEach(visit);
    }
}

function readActive() {
    try { return JSON.parse(localStorage.getItem(ACTIVE_KEY) ?? "{}") ?? {}; } catch { return {}; }
}

function hasActiveGame() {
    const now = Date.now();
    return Object.values(readActive()).some(at => now - at < 30_000);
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
    if (unit.kind === "ck" && written.has("ck:" + unit.name)) return myGame;
    if (unit.kind === "db" && written.has("db:" + unit.db)) return myGame;
    if (recent) return recent;
    // Changes this page didn't visibly make (another frame, direct property writes) still count
    // when no other game is open in this browser.
    return onlyMeActive() ? myGame : null;
}

// ---------- Adaptive IndexedDB fallback scanning ----------

let fullScanning = false;
let fullScanTimer = 0;
let lastFullScanMs = 0;

async function fullScan() {
    if (fullScanning || engine.isWriteSuppressed()) return false;
    fullScanning = true;
    const t0 = performance.now();
    try {
        const capturedSeq = engine.readState().writeSeq ?? 0;
        const { data, unreadable } = await engine.captureAll();
        lastFullScanMs = performance.now() - t0;
        if (engine.isWriteSuppressed()) return false;
        const changed = await engine.recordChanges(data, attribute, {
            scope: "full",
            detectedAt: Date.now(),
            capturedSeq,
            unreadable,
        });
        if (changed.length) scheduleUploadCycle();
        return changed.length > 0;
    } catch (error) {
        console.warn("Save scan failed", error);
        return false;
    } finally {
        fullScanning = false;
    }
}

function nextFullScanDelay() {
    if (myGame) {
        if (document.visibilityState !== "visible") return Math.min(30_000, Math.max(5_000, Math.round(lastFullScanMs * 15)));
        // A full scan reads every game's storage on this site and blocks the game while it does. Hooked writes
        // already catch normal saves, and uploads happen once a minute, so while playing scan rarely.
        return Math.min(60_000, Math.max(20_000, Math.round(lastFullScanMs * 40)));
    }
    return 60_000;
}

// The page inside the toolbar scans the same storage already.
function frameScans() {
    try { return isWrapper && Boolean(pageFrame()?.contentWindow?.__webgfaSaveSync); } catch { return false; }
}

function scheduleAdaptiveFullScan(delay = nextFullScanDelay()) {
    if (fullScanTimer) clearTimeout(fullScanTimer);
    fullScanTimer = setTimeout(async () => {
        fullScanTimer = 0;
        const state = engine.readState();
        // Skip heavy full IndexedDB scans on wrapper/normal pages while an active game tab/frame
        // is already watching, so multi-MB databases aren't scanned twice.
        if (!myGame && state.baselineAt && (hasActiveGame() || frameScans())) {
            scheduleAdaptiveFullScan(15_000);
            return;
        }
        await fullScan();
        scheduleAdaptiveFullScan();
    }, delay);
}

// ---------- Syncing & once-a-minute uploads ----------

let uploadTimer = 0;
let uploadScheduledFor = 0;
let syncing = false;
let pendingUploadRetry = false;
let syncCaptures = 0;

// Schedules a single non-resetting timer for the current uploadDueAt. Calling this on every
// new change never pushes the timer back, so continuous saves still upload once per minute.
function scheduleUploadCycle() {
    const state = engine.readState();
    const due = state.uploadDueAt || 0;
    if (!due) return;
    const now = Date.now();
    const earliest = Math.max(due, (state.lastUploadAt || 0) + UPLOAD_INTERVAL_MS);
    const target = Math.max(now, earliest);
    if (uploadTimer && uploadScheduledFor <= target) return;
    clearTimeout(uploadTimer);
    uploadScheduledFor = target;
    const delay = Math.max(0, target - now);
    uploadTimer = setTimeout(() => {
        uploadTimer = 0;
        uploadScheduledFor = 0;
        syncWithAccount({ allowUpload: true }).catch(error => console.warn("Save upload failed", error));
    }, delay);
}

// `before` lists the pieces that were here when the page opened.
async function initUploadSchedule(before) {
    // What a player starts right after signing in counts as theirs, also when the game saves before this script runs.
    const user = await engine.currentUser();
    const { signedIn, names } = engine.readState();
    if (user && (signedIn?.user !== user || (playerId && names[playerId] !== user))) await engine.noteUser(user, { id: playerId, before });
    const state = engine.readState();
    if (isGamePage) {
        player = user ?? engine.lastPlayer();
        // Without a signed-in page to tell, it is the account that has the name now.
        playerId ??= Object.keys(state.names).find(id => state.names[id] === player);
        trackPlayer(state);
    }
    notePlayed();
    if (state.uploadDueAt) {
        scheduleUploadCycle();
        return;
    }
    const last = state.lastUploadAt ?? 0;
    let latestLocal = 0;
    for (const entry of Object.values(state.units ?? {})) {
        if (entry && entry.from !== "account" && entry.at > last && entry.at > latestLocal) latestLocal = entry.at;
    }
    for (const entry of Object.values(state.gameEvents ?? {})) {
        if (entry && entry.from !== "account" && entry.at > last && entry.at > latestLocal) latestLocal = entry.at;
    }
    if (latestLocal > 0) {
        await engine.updateState(next => {
            if (!next.uploadDueAt) engine.armUploadDue(next, latestLocal);
        });
        scheduleUploadCycle();
    }
}

function uploadWatchdog() {
    const state = engine.readState();
    if (state.uploadDueAt) {
        const now = Date.now();
        const earliest = Math.max(state.uploadDueAt, (state.lastUploadAt || 0) + UPLOAD_INTERVAL_MS);
        if (now >= earliest) {
            syncWithAccount({ allowUpload: true }).catch(error => console.warn("Save upload failed", error));
        } else {
            scheduleUploadCycle();
        }
    } else if (state.ownersDirty) {
        syncWithAccount({ allowUpload: false }).catch(error => console.warn("Save sync failed", error));
    }
}

// Every open page wakes up for the same upload. Taking turns lets the others see it was done instead of repeating the
// work. Resolves to a function that ends the turn. A page that is stuck holds the others up for 15 seconds at most.
function takeTurn() {
    if (!navigator.locks?.request) return () => {};
    return new Promise(resolve => {
        navigator.locks.request("webgfa-saves-sync", { signal: AbortSignal.timeout?.(15_000) },
            () => new Promise(done => resolve(done))).catch(() => resolve(() => {}));
    });
}

// Nothing is due once another page found nothing left to upload.
function uploadIsDue() {
    const { lastUploadAt, uploadDueAt } = engine.readState();
    return uploadDueAt > 0 && Date.now() >= Math.max(uploadDueAt, (lastUploadAt || 0) + UPLOAD_INTERVAL_MS);
}

// Ends the wait for this upload. Progress saved after `startedAt` may have missed it, so that gets its own.
function settleUpload(state, startedAt) {
    state.uploadDueAt = 0;
    const late = entry => entry?.from !== "account" && entry?.at >= startedAt && entry.at <= Date.now();
    if ([...Object.values(state.units), ...Object.values(state.gameEvents)].some(late)) engine.armUploadDue(state);
}

function inSiteFrame() {
    try { return window.frameElement?.id === "webgfa-page"; } catch { return false; }
}
// Prompts show on normal pages only: not in games, wrappers, or the manager (it has its own view).
const showsPrompts = !myGame && !isWrapper && !isManager && (window === window.top || inSiteFrame());

async function syncWithAccount({ allowUpload = false, force = false } = {}) {
    if (syncing) {
        if (allowUpload || force) pendingUploadRetry = true;
        return;
    }
    const user = await engine.currentUser();
    if (!user || engine.isReplaced(user)) return;

    if (allowUpload && !force && !uploadIsDue()) return scheduleUploadCycle();

    if (!allowUpload && !force) {
        const allowed = await engine.updateState(state => {
            const now = Date.now();
            if (now - (state.lastCheckAt ?? 0) < 12_000) return false;
            state.lastCheckAt = now;
            return true;
        });
        if (!allowed) return;
    }

    syncing = true;
    let endTurn = null;
    try {
        if (allowUpload && !force) {
            endTurn = await takeTurn();
            if (!uploadIsDue()) return scheduleUploadCycle();
        }
        const startedAt = Date.now();
        const { state, groups, account, readAt, incomplete } = await engine.snapshotOverview(user, { attribute });
        trackPlayer(state);
        syncCaptures++;
        if (state.ownersDirty) await engine.pushOwners(user).catch(() => {});

        const accountGames = new Map(account.games.map(entry => [entry.game, entry]));
        const base = state.synced[user] ?? {};
        const linkedAt = state.linked[user] ?? 0;
        const uploads = [];
        const same = {};
        const offer = { accountOnly: [], localOnly: [], updates: [], conflicts: [], readAt };

        for (const [game, data] of groups) {
            // Part of this game's save couldn't be read. Leave it until a scan sees all of it.
            if (incomplete.has(game)) continue;
            const local = engine.localInfo(state, data, game);
            const remote = accountGames.get(game);
            const verdict = engine.compareGame({ local, account: remote, base: base[game] });
            const ask = verdict !== "same" && engine.mayBeAnothers(state, user, game, data, remote);
            if (verdict === "same") same[game] = local.hash;
            else if (verdict === "upload" && ask) offer.conflicts.push({ game, local, remote });
            else if (verdict === "upload") uploads.push({ game, data, updatedAt: local.updatedAt, baseHash: base[game] ?? "" });
            else if (verdict === "download") offer.updates.push({ game, remote });
            else if (verdict === "conflict") offer.conflicts.push({ game, local, remote });
            else if (verdict === "local-only") {
                // The account has no copy, so uploading can't overwrite anything. Progress made since
                // tracking started goes up on its own, unless it's the same copy the account deleted on purpose.
                // Older saves that were here before tracking are offered instead.
                // So are saves that may be another player's.
                if (ask) offer.localOnly.push({ game, local, data, key: `own:${user}:${game}:${local.hash}` });
                else if (local.updatedAt > 0 && local.hash !== base[game]) uploads.push({ game, data, updatedAt: local.updatedAt, baseHash: base[game] ?? "" });
                else if (!base[game] && !local.updatedAt) offer.localOnly.push({ game, local, data });
            }
        }
        for (const [game, remote] of accountGames) {
            if (!groups.has(game) && !incomplete.has(game) && base[game] !== remote.hash) offer.accountOnly.push({ game, remote });
        }

        if (uploads.length) {
            if (allowUpload || force) {
                const claimed = await engine.updateState(next => {
                    engine.markSynced(next, user, same, readAt);
                    const now = Date.now();
                    if (!force) {
                        if (now - (next.lastUploadAt ?? 0) < UPLOAD_INTERVAL_MS) return false;
                        if (next.uploadDueAt && now < next.uploadDueAt) return false;
                    }
                    next.lastUploadAt = now;
                    settleUpload(next, startedAt);
                    return true;
                });
                if (claimed) {
                    scheduleUploadCycle();
                    let results;
                    try {
                        results = await engine.uploadGames(uploads, user, readAt);
                    } catch (error) {
                        await engine.updateState(next => { engine.armUploadDue(next, Date.now()); });
                        scheduleUploadCycle();
                        throw error;
                    }
                    for (const entry of uploads) {
                        const result = results[entry.game];
                        if (!result) continue;
                        if (result.status === "stale" && result.account) {
                            offer.updates.push({ game: entry.game, remote: result.account });
                        } else if (result.status === "conflict" && result.account) {
                            const local = engine.localInfo(state, entry.data, entry.game);
                            offer.conflicts.push({ game: entry.game, local, remote: result.account });
                        }
                    }
                } else {
                    scheduleUploadCycle();
                }
            } else {
                await engine.updateState(next => {
                    engine.markSynced(next, user, same, readAt);
                    engine.armUploadDue(next, Date.now());
                });
                scheduleUploadCycle();
            }
        } else {
            await engine.updateState(next => {
                engine.markSynced(next, user, same, readAt);
                if (allowUpload && next.uploadDueAt && next.uploadDueAt <= Date.now()) {
                    settleUpload(next, startedAt);
                }
            });
            scheduleUploadCycle();
        }

        if (!linkedAt && !offer.accountOnly.length && !offer.localOnly.length) {
            // Nothing to ask about: this device simply starts syncing.
            await engine.updateState(next => { next.linked[user] ??= Date.now(); });
            if (showsPrompts) showNotices(user, offer);
            return;
        }
        if (!showsPrompts) return;
        const asked = offer.localOnly.filter(item => item.key && !state.answered[item.key]);
        if (!linkedAt) showOffer(user, offer);
        else if (asked.length) showOffer(user, { ...offer, accountOnly: [], localOnly: asked });
        else showNotices(user, offer);
    } finally {
        endTurn?.();
        syncing = false;
        if (pendingUploadRetry) {
            pendingUploadRetry = false;
            scheduleUploadCycle();
            const st = engine.readState();
            const now = Date.now();
            if (st.uploadDueAt && now >= Math.max(st.uploadDueAt, (st.lastUploadAt || 0) + UPLOAD_INTERVAL_MS)) {
                syncWithAccount({ allowUpload: true }).catch(error => console.warn("Save upload failed", error));
            }
        }
    }
}

// ---------- Prompts ----------

const css = `
.wgs-panel{position:fixed;z-index:2147483000;right:16px;bottom:16px;box-sizing:border-box;width:min(420px,calc(100vw - 32px));max-height:min(78vh,640px);
 display:flex;flex-direction:column;gap:12px;padding:18px;border:1px solid var(--line-2,#3a3f47);border-radius:var(--radius-lg,10px);
 background:var(--bg-2,#0d0f12);color:var(--ink,#f1f4f8);box-shadow:var(--shadow,0 18px 40px -18px #000b);
 font:400 14px/1.45 "Bricolage Grotesque","Trebuchet MS",system-ui,sans-serif}
.wgs-panel *{box-sizing:border-box}
.wgs-panel h2{margin:0;font:700 18px/1.25 "Bricolage Grotesque","Trebuchet MS",system-ui,sans-serif;letter-spacing:-.01em}
.wgs-panel p{margin:0;color:var(--ink-2,#c3c8cf)}
.wgs-list{display:grid;gap:6px;overflow:auto;min-height:0;margin:0;padding:0;list-style:none}
.wgs-list label{display:flex;align-items:center;gap:10px;padding:6px 8px;border-radius:6px;background:var(--bg-3,#16191d);cursor:pointer}
.wgs-list input{appearance:none;-webkit-appearance:none;flex:none;display:inline-grid;place-content:center;width:18px;height:18px;margin:0;
 border:1px solid var(--line-2,#3a3f47);border-radius:4px;background:var(--bg,#000);cursor:pointer;transition:background-color .12s,border-color .12s}
.wgs-list input:hover{border-color:var(--accent,#007bff)}
.wgs-list input:checked{border-color:var(--accent,#007bff);background:var(--accent,#007bff)}
.wgs-list input:checked::after{content:"";width:9px;height:5px;border-left:2px solid var(--on-accent,#fff);border-bottom:2px solid var(--on-accent,#fff);transform:translateY(-1px) rotate(-45deg)}
.wgs-list input:focus-visible{outline:2px solid var(--accent,#007bff);outline-offset:2px}
.wgs-list img,.wgs-list .wgs-ph{width:36px;height:36px;flex:none;border-radius:6px;object-fit:cover;background:var(--bg-4,#22262b)}
.wgs-list span{display:grid;min-width:0}
.wgs-list b{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:650}
.wgs-list small{color:var(--ink-3,#8b9199);font-size:12.5px}
.wgs-actions{display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end}
.wgs-actions button{min-height:34px;padding:6px 12px;border-radius:var(--radius,6px);border:1px solid var(--line-2,#3a3f47);background:transparent;color:inherit;
 font:650 13px/1.1 "Bricolage Grotesque","Trebuchet MS",system-ui,sans-serif;cursor:pointer;transition:background-color .15s,border-color .15s}
.wgs-actions button:hover:not(:disabled){border-color:var(--ink-3,#8b9199);background:var(--bg-3,#16191d)}
.wgs-actions button.wgs-main{background:var(--accent,#007bff);border-color:var(--accent,#007bff);color:var(--on-accent,#fff)}
.wgs-actions button.wgs-main:hover:not(:disabled){background:color-mix(in oklab,var(--accent,#007bff),white 12%)}
.wgs-actions button:focus-visible{outline:2px solid var(--accent,#007bff);outline-offset:2px}
.wgs-actions button:disabled{opacity:.45;cursor:not-allowed}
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

const newKey = (user, game, remote) => `new:${user}:${game}:${remote.hash}`;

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
    // Remembers the answer for every game in the offer, except those that failed to load.
    const finish = async (failed = []) => {
        await engine.updateState(state => {
            state.linked[user] = Date.now();
            for (const { game, remote } of offer.accountOnly) if (!failed.includes(game)) state.answered[newKey(user, game, remote)] = Date.now();
            for (const { key } of offer.localOnly) if (key) state.answered[key] = Date.now();
        });
    };
    const run = async all => {
        const tooBig = [], kept = [];
        let loaded;
        actions.querySelectorAll("button").forEach(element => { element.disabled = true; });
        try {
            for (const { list, kind } of sections) {
                const games = all ? [...list.querySelectorAll("input")].map(input => input.value) : checked(list);
                if (!games.length) continue;
                if (kind === "load") {
                    status.textContent = `Loading ${count(games.length)}…`;
                    loaded = await engine.loadCopies(games, user);
                } else {
                    status.textContent = `Saving ${count(games.length)} to your account…`;
                    const entries = offer.localOnly.filter(item => games.includes(item.game))
                        // The account had no copy when this was offered. If it has one by now, it stays.
                        .map(item => ({ game: item.game, data: item.data, updatedAt: item.local.updatedAt, baseHash: "" }));
                    const results = await engine.uploadGames(entries, user, offer.readAt);
                    tooBig.push(...Object.keys(results).filter(game => results[game].status === "too-large"));
                    kept.push(...Object.keys(results).filter(game => ["stale", "conflict", "full"].includes(results[game].status)));
                }
            }
            await finish(loaded?.failed);
            const names = list => list.map(engine.gameLabel).join(", ");
            status.textContent = [
                tooBig.length && `${names(tooBig)} ${tooBig.length === 1 ? "is" : "are"} over 10 MB, too big to upload. Export from the Save Data Manager instead.`,
                kept.length && `${names(kept)} couldn't be saved to your account. Check ${kept.length === 1 ? "it" : "them"} in the Save Data Manager.`,
                loaded?.text,
            ].filter(Boolean).join(" ") || "Done. Reopen a game to see its save.";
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
        ...offer.accountOnly.map(item => ({ ...item, isNew: true, key: newKey(user, item.game, item.remote) })),
        ...offer.conflicts.map(item => ({ ...item, conflict: true, key: `dif:${user}:${item.game}:${item.local.hash}:${item.remote.hash}` })),
    ].filter(item => !state.answered[item.key]);
    if (!fresh.length) return;
    const answer = (failed = []) => engine.updateState(next => {
        for (const item of fresh) if (!failed.includes(item.game)) next.answered[item.key] = Date.now();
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
                const { count, failed, text } = await engine.loadCopies(games, user);
                await answer(failed);
                status.textContent = [text, count && "Loaded. Reopen the game to see the newer save."].filter(Boolean).join(" ");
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
    (window.WebGFA ??= {}).saveDebugStatus = () => {
        const state = engine.readState();
        return {
            status: syncing ? "syncing" : state.uploadDueAt ? "upload scheduled" : "idle",
            lastUploadAt: state.lastUploadAt,
            lastCheckAt: state.lastCheckAt,
            uploadDueAt: state.uploadDueAt,
        };
    };

    // Before anything the page wrote while it loaded is recorded.
    const before = engine.knownPieces();
    patchWindow(window);
    if (myGame) watchFrames(document);
    refreshQuickSnapshot();
    scheduleNextTick();
    window.addEventListener("webgfa:saves-suppressed-end", onSuppressedEnd);

    document.addEventListener("visibilitychange", () => {
        checkQuickTick();
        scheduleNextTick();
        if (document.visibilityState === "hidden") {
            // Catch anything the rarer in-game scans missed while the player looks away.
            if (myGame) scheduleAdaptiveFullScan(1_000);
            flushWrites();
            if (pendingQuickTimes.size) scheduleQuickFlush(true);
        }
    });
    window.addEventListener("pagehide", () => {
        checkQuickTick();
        flushWrites();
        checkPlayed();
        leaving = true;
        if (myGame) heartbeat(true);
    });
    window.addEventListener("pageshow", () => { leaving = false; });

    if (isGamePage) {
        // Catch any quick writes that occurred before this module loaded.
        window.addEventListener("webgfa:saves-changed", noteUnseen);
        runQuickFlush().finally(() => { noteRecorded(); loading = false; });
        // Databases take longer to be seen, here and in other tabs.
        if (!myGame) setTimeout(noteRecorded, 3000);
    }
    if (myGame) {
        heartbeat();
        setInterval(heartbeat, 10_000);
        const initialDelay = engine.readState().baselineAt ? 2_000 : 50;
        setTimeout(() => fullScan().then(() => {
            noteRecorded();
            scheduleAdaptiveFullScan();
        }), initialDelay);
    } else if (isWrapper) {
        if (!engine.readState().baselineAt) {
            setTimeout(() => fullScan().then(() => scheduleAdaptiveFullScan()), 500);
        } else {
            scheduleAdaptiveFullScan(15_000);
        }
    } else if (isManager) {
        scheduleAdaptiveFullScan(15_000);
    } else {
        setTimeout(async () => {
            scheduleAdaptiveFullScan();
            // The account check reads and records everything itself, so scan only when it didn't get that far.
            if (showsPrompts) await syncWithAccount({ allowUpload: false }).catch(error => console.warn("Save sync failed", error));
            if (!syncCaptures) await fullScan();
            scheduleUploadCycle();
        }, 400);
    }

    initUploadSchedule(before).catch(() => {});
    setInterval(uploadWatchdog, UPLOAD_INTERVAL_MS);

    // localStorage changes made by other tabs and frames on this site address. The event says
    // which page made the change, which tells us the game.
    window.addEventListener("storage", async event => {
        if (event.storageArea !== localStorage) return;
        if (event.key === STATE_KEY) {
            const state = engine.readState();
            trackPlayer(state);
            const seq = state.writeSeq ?? 0;
            if (seq !== lastWriteSeq) refreshQuickSnapshot();
            scheduleUploadCycle();
            return;
        }
        if (!event.key || !isGameStorageKey(event.key)) return;
        const eventAt = Date.now();
        let state = engine.readState();
        const capturedSeq = state.writeSeq ?? 0;
        let game = null;
        try {
            const wrapped = isWrapper && pageFrame()?.contentDocument?.location.href === event.url ? frameGame() : null;
            game = wrapped ?? await engine.gameForUrl(event.url);
        } catch { /* unknown page */ }
        const id = "ls:" + event.key;
        const ownerChanges = known => game && known?.how !== "manual" && known?.game !== game;
        if (ownerChanges(state.owners[id])) {
            await engine.updateState(next => {
                if (!ownerChanges(next.owners[id])) return;
                next.owners[id] = { game, how: "seen", at: eventAt };
                next.ownersDirty = true;
            });
        }
        state = engine.readState();
        const nowSeq = state.writeSeq ?? 0;
        if (nowSeq !== capturedSeq || nowSeq !== lastWriteSeq) {
            refreshQuickSnapshot();
            scheduleUploadCycle();
            return;
        }
        if (event.newValue === null) lsSnapshot.delete(event.key);
        else lsSnapshot.set(event.key, event.newValue);
        pendingQuickTimes.set(id, eventAt);
        if (game) pendingQuickGames.set(id, game);
        else pendingQuickGames.delete(id);
        scheduleQuickFlush();
    });
}

start();
